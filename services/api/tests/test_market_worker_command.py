from __future__ import annotations

import asyncio
import importlib.util
import sys
import uuid
from pathlib import Path
from types import ModuleType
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


def test_once_reconciles_without_starting_long_running_loop():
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
