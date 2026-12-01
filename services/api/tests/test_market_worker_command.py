from __future__ import annotations

import asyncio
import importlib.util
import sys
import uuid
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT_PATH = REPO_ROOT / "scripts" / "market-worker.py"


def load_script() -> ModuleType:
    name = f"market_worker_script_{uuid.uuid4().hex}"
    spec = importlib.util.spec_from_file_location(name, SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    # These lifecycle tests run the real supervisor with no outbound catalog traffic.
    module.maintain_symbol_catalog = AsyncMock()
    return module


def test_market_service_starts_and_cancels_daily_catalog_with_the_worker():
    module = load_script()
    started, ended = asyncio.Event(), asyncio.Event()
    cloud = Mock()

    async def catalog(collector):
        assert collector is cloud
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            ended.set()

    async def reconcile(*_args):
        await asyncio.wait_for(started.wait(), timeout=1)

    module.maintain_symbol_catalog = catalog
    worker = Mock(run=AsyncMock(side_effect=reconcile))
    assert asyncio.run(module.run_worker(cloud, worker, asyncio.Event())) == 0
    assert ended.is_set()


def test_run_worker_closes_cloud_after_the_stop_signal():
    """A stopped service must release both the HTTP cloud and provider sessions."""
    cloud = Mock()
    cloud.owner_id = uuid.UUID("11111111-1111-1111-1111-111111111111")

    async def run(_stopped, cycle_completed):
        cycle_completed({"seen": 3, "written": 2, "failed": 1})

    worker = Mock(run=AsyncMock(side_effect=run))
    worker.run_records = {"seen": 3, "written": 2, "failed": 1}
    stopped = asyncio.Event()
    stopped.set()

    assert asyncio.run(load_script().run_worker(cloud, worker, stopped)) == 0

    worker.run.assert_awaited_once()
    assert worker.run.await_args.args[0] is stopped
    cloud.begin_run.assert_called_once_with("market")
    cloud.heartbeat_run.assert_called_once_with(
        cloud.begin_run.return_value, {"seen": 3, "written": 2, "failed": 1}
    )
    cloud.finish_run.assert_called_once_with(
        cloud.begin_run.return_value, {"seen": 3, "written": 2, "failed": 1}
    )
    cloud.close.assert_called_once_with()


def test_neon_worker_runs_live_feed_alongside_durable_reconciliation(monkeypatch):
    from app.services import neon_market_live

    monkeypatch.setenv("COLLECTOR_DATA_BACKEND", "neon")
    monkeypatch.setenv("DATABASE_URL", "test-database")
    monkeypatch.setenv("MARKET_LIVE_KEY", "test-key")
    started = asyncio.Event()
    ended = asyncio.Event()
    cloud = Mock(owner_id=uuid.uuid4())

    async def live(url, owner, key):
        assert (url, owner, key) == ("test-database", cloud.owner_id, "test-key")
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            ended.set()

    async def reconcile(_stopped, _completed):
        await asyncio.wait_for(started.wait(), timeout=1)

    monkeypatch.setattr(neon_market_live, "run_market_live", live)
    worker = Mock(run=AsyncMock(side_effect=reconcile))
    assert asyncio.run(load_script().run_worker(cloud, worker, asyncio.Event())) == 0
    assert ended.is_set()
    cloud.close.assert_called_once()


def test_run_worker_marks_an_unexpected_worker_failure_before_closing_cloud():
    cloud = Mock()
    worker = Mock(run=AsyncMock(side_effect=RuntimeError("private provider detail")))

    with pytest.raises(RuntimeError, match="private provider detail"):
        asyncio.run(load_script().run_worker(cloud, worker, asyncio.Event()))

    cloud.fail_run.assert_called_once_with(cloud.begin_run.return_value, "worker-failed")
    cloud.close.assert_called_once_with()


def test_once_reconciles_without_starting_realtime_or_long_running_loop():
    cloud = Mock()
    worker = Mock(reconcile_once=AsyncMock())
    worker.run_records = {"seen": 2, "written": 2, "failed": 0}

    assert asyncio.run(load_script().run_worker(cloud, worker, asyncio.Event(), once=True)) == 0

    worker.reconcile_once.assert_awaited_once_with()
    worker.run.assert_not_called()
    cloud.heartbeat_run.assert_called_once_with(cloud.begin_run.return_value, worker.run_records)
    cloud.finish_run.assert_called_once_with(cloud.begin_run.return_value, worker.run_records)


def test_once_does_not_heartbeat_an_unhealthy_reconciliation():
    cloud = Mock()
    worker = Mock(reconcile_once=AsyncMock(return_value=False))
    worker.run_records = {"seen": 1, "written": 0, "failed": 1}

    assert asyncio.run(load_script().run_worker(cloud, worker, asyncio.Event(), once=True)) == 1

    cloud.heartbeat_run.assert_not_called()
    cloud.finish_run.assert_not_called()
    cloud.fail_run.assert_called_once_with(cloud.begin_run.return_value, "provider-failed")


def test_neon_worker_reconciles_without_opening_supabase_realtime(monkeypatch):
    module = load_script()
    monkeypatch.setenv("COLLECTOR_DATA_BACKEND", "neon")
    monkeypatch.setattr(
        module,
        "maintain_request_subscription",
        AsyncMock(side_effect=AssertionError("realtime opened")),
    )
    cloud = Mock()
    worker = Mock(run=AsyncMock())
    worker.run_records = {"seen": 0, "written": 0, "failed": 0}

    assert asyncio.run(module.subscribe_requests(worker)) is None
    assert asyncio.run(module.run_worker(cloud, worker, asyncio.Event())) == 0
    worker.run.assert_awaited_once()
    module.maintain_request_subscription.assert_not_awaited()


def test_realtime_subscription_retries_after_initial_failure_and_disconnect():
    """A transient Realtime outage must return to push wakeups instead of polling forever."""
    module = load_script()
    worker = Mock()
    stopped = asyncio.Event()
    first = Mock(wait_closed=AsyncMock(), close=AsyncMock())
    second = Mock(wait_closed=AsyncMock(), close=AsyncMock())
    first.wait_closed.side_effect = RuntimeError("dropped")
    attempts = [RuntimeError("offline"), first, second]
    delays: list[float] = []

    async def connect(_worker):
        outcome = attempts.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    async def sleep(seconds: float):
        delays.append(seconds)

    async def stop_after_reconnect(*_args, **_kwargs):
        stopped.set()

    second.wait_closed.side_effect = stop_after_reconnect

    asyncio.run(module.maintain_request_subscription(worker, stopped, connect=connect, sleep=sleep))

    assert delays == [1, 1]
    first.close.assert_awaited_once_with()
    second.close.assert_awaited_once_with()


def test_realtime_monitor_recreates_client_when_joined_channel_becomes_errored():
    """Join callbacks are one-shot; a later SDK error must drive reconnection."""
    module = load_script()
    stopped = asyncio.Event()
    worker = Mock()
    first_channel = Mock(is_closed=False, is_errored=False, is_joined=True)
    first_focus_channel = Mock(is_closed=False, is_errored=False, is_joined=True)
    second_channel = Mock(is_closed=False, is_errored=False, is_joined=True)
    second_focus_channel = Mock(is_closed=False, is_errored=False, is_joined=True)
    first_client = Mock(realtime=Mock(is_connected=True), remove_all_channels=AsyncMock())
    second_client = Mock(realtime=Mock(is_connected=True), remove_all_channels=AsyncMock())
    first = module.RequestSubscription(first_client, first_channel, first_focus_channel)
    second = module.RequestSubscription(second_client, second_channel, second_focus_channel)
    attempts = [first, second]
    sleeps: list[float] = []

    async def connect(_worker):
        return attempts.pop(0)

    async def sleep(seconds: float):
        sleeps.append(seconds)
        if len(sleeps) == 1:
            first_channel.is_errored = True
        elif len(sleeps) == 3:
            stopped.set()

    asyncio.run(
        module.maintain_request_subscription(
            worker, stopped, connect=connect, sleep=sleep, poll_seconds=1
        )
    )

    assert sleeps == [1, 1, 1]
    first_client.remove_all_channels.assert_awaited_once_with()
    second_client.remove_all_channels.assert_awaited_once_with()


def test_subscription_close_awaits_the_sdk_channel_cleanup():
    """Dropping this await leaks a coroutine and fails shutdown after reconnect exhaustion."""
    module = load_script()
    client = Mock(remove_all_channels=AsyncMock())

    asyncio.run(module.RequestSubscription(client, Mock(), Mock()).close())

    client.remove_all_channels.assert_awaited_once_with()


def subscription_fixture(monkeypatch, module, state):
    """Model the SDK returning from subscribe before its join acknowledgement."""
    import supabase
    from realtime import RealtimeSubscribeStates

    class PendingChannel:
        is_joined = False

        def __init__(self):
            self.broadcast_callbacks = {}

        def on_postgres_changes(self, *_args):
            return self

        def on_broadcast(self, event, callback):
            self.broadcast_callbacks[event] = callback
            return self

        async def subscribe(self, callback=None):
            def acknowledge():
                self.is_joined = state == RealtimeSubscribeStates.SUBSCRIBED
                if callback is not None:
                    callback(state, None)

            if state is not None:
                asyncio.get_running_loop().call_soon(acknowledge)
            return self

    channel = PendingChannel()
    client = Mock(channel=Mock(return_value=channel), remove_all_channels=AsyncMock())
    monkeypatch.setattr(supabase, "create_async_client", AsyncMock(return_value=client))
    monkeypatch.setattr(
        module,
        "collector_config",
        lambda: SimpleNamespace(url="https://example.supabase.co", secret_key="test-only"),
    )
    return channel, client


def focus_subscription_fixture(monkeypatch, module, state):
    """Provide separate request/focus channels and expose registered callbacks."""
    import supabase
    from realtime import RealtimeSubscribeStates

    class PendingChannel:
        def __init__(self):
            self.is_joined = False
            self.broadcast_callbacks = {}

        def on_postgres_changes(self, *_args):
            return self

        def on_broadcast(self, event, callback):
            self.broadcast_callbacks[event] = callback
            return self

        async def subscribe(self, callback=None):
            def acknowledge():
                self.is_joined = state == RealtimeSubscribeStates.SUBSCRIBED
                if callback is not None:
                    callback(state, None)

            if state is not None:
                asyncio.get_running_loop().call_soon(acknowledge)
            return self

    request_channel = PendingChannel()
    focus_channel = PendingChannel()
    client = Mock(
        channel=Mock(side_effect=[request_channel, focus_channel]),
        remove_all_channels=AsyncMock(),
    )
    monkeypatch.setattr(supabase, "create_async_client", AsyncMock(return_value=client))
    monkeypatch.setattr(
        module,
        "collector_config",
        lambda: SimpleNamespace(url="https://example.supabase.co", secret_key="test-only"),
    )
    return request_channel, focus_channel, client


def test_subscribe_waits_for_the_asynchronous_join_before_returning(monkeypatch):
    from realtime import RealtimeSubscribeStates

    module = load_script()
    channel, client = subscription_fixture(monkeypatch, module, RealtimeSubscribeStates.SUBSCRIBED)

    async def scenario():
        subscription = await module.subscribe_requests(Mock(owner_id=uuid.uuid4()))
        assert subscription is not None
        assert channel.is_joined, "The health monitor must never receive a still-joining channel"
        await subscription.close()

    asyncio.run(scenario())
    client.remove_all_channels.assert_awaited_once()


@pytest.mark.parametrize("state", ["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"])
def test_subscribe_cleans_up_unsuccessful_join_before_retry(monkeypatch, state):
    from realtime import RealtimeSubscribeStates

    module = load_script()
    _channel, client = subscription_fixture(monkeypatch, module, RealtimeSubscribeStates(state))
    assert asyncio.run(module.subscribe_requests(Mock(owner_id=uuid.uuid4()))) is None
    client.remove_all_channels.assert_awaited_once()


def test_subscribe_cleans_up_when_cancelled_while_waiting_for_join(monkeypatch):
    module = load_script()
    _channel, client = subscription_fixture(monkeypatch, module, None)

    async def scenario():
        task = asyncio.create_task(module.subscribe_requests(Mock(owner_id=uuid.uuid4())))
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(scenario())
    client.remove_all_channels.assert_awaited_once()


def test_subscribe_times_out_and_cleans_up_a_join_without_acknowledgement(monkeypatch):
    module = load_script()
    _channel, client = subscription_fixture(monkeypatch, module, None)
    monkeypatch.setattr(module, "REQUEST_JOIN_TIMEOUT_SECONDS", 0.01, raising=False)
    assert asyncio.run(module.subscribe_requests(Mock(owner_id=uuid.uuid4()))) is None
    client.remove_all_channels.assert_awaited_once()


def test_subscribe_registers_focus_broadcast_and_forwards_nested_payload(monkeypatch):
    from realtime import RealtimeSubscribeStates

    module = load_script()
    request_channel, focus_channel, client = focus_subscription_fixture(
        monkeypatch, module, RealtimeSubscribeStates.SUBSCRIBED
    )
    owner_id = uuid.UUID("11111111-1111-1111-1111-111111111111")
    worker = Mock(owner_id=owner_id)
    focus = {"clientId": "chart-1", "symbol": "AAPL", "timeframe": "1m"}

    async def scenario():
        subscription = await module.subscribe_requests(worker)
        assert subscription is not None
        assert client.channel.call_args_list[0].args == ("market-worker-requests",)
        assert client.channel.call_args_list[1].args == (
            f"market-focus:{owner_id}",
            {"config": {"private": True}},
        )
        assert "focus" in focus_channel.broadcast_callbacks
        assert "interest" in focus_channel.broadcast_callbacks
        focus_channel.broadcast_callbacks["focus"]({"payload": focus})
        worker.accept_focus.assert_called_once_with(focus)
        interest = {"clientId": "tab-a", "active": True, "symbols": ["AAPL"]}
        focus_channel.broadcast_callbacks["interest"]({"payload": interest})
        worker.accept_quote_interest.assert_called_once_with(interest)
        await subscription.close()

    asyncio.run(scenario())
    assert request_channel.is_joined
    assert focus_channel.is_joined


@pytest.mark.parametrize("envelope", [None, {}, [], {"event": "focus"}])
def test_focus_callback_passes_inert_payload_for_malformed_envelope(monkeypatch, envelope):
    from realtime import RealtimeSubscribeStates

    module = load_script()
    _request_channel, focus_channel, _client = focus_subscription_fixture(
        monkeypatch, module, RealtimeSubscribeStates.SUBSCRIBED
    )
    worker = Mock(owner_id=uuid.uuid4())

    async def scenario():
        subscription = await module.subscribe_requests(worker)
        assert subscription is not None
        focus_channel.broadcast_callbacks["focus"](envelope)
        await subscription.close()

    asyncio.run(scenario())
    worker.accept_focus.assert_called_once_with(None)
