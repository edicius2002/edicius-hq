import asyncio
import importlib.util
import sys
import uuid
from pathlib import Path
from types import ModuleType
from unittest.mock import AsyncMock, Mock

from app.services.collector_cloud import CollectorCloudUnavailable

REPO_ROOT = Path(__file__).resolve().parents[3]
SCRIPT_PATH = REPO_ROOT / "scripts" / "tweets-watch.py"


def load_script() -> ModuleType:
    name = f"tweets_watch_script_{uuid.uuid4().hex}"
    spec = importlib.util.spec_from_file_location(name, SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def test_worker_replays_before_opening_the_browser_and_closes_on_stop():
    events: list[str] = []
    stopped = asyncio.Event()
    replica = Mock()
    replica.replay.return_value = 0
    watcher = Mock()
    watcher.stop = AsyncMock()
    observer = None

    def set_observer(callback, *, on_failure):
        nonlocal observer
        observer = callback

    watcher.set_run_observer.side_effect = set_observer

    def watch(_handle):
        events.append("watch")
        assert observer is not None
        observer(type("Refresh", (), {"new": 0})())
        stopped.set()

    watcher.watch.side_effect = watch
    cloud = Mock()
    cloud.begin_run.return_value = uuid.UUID("22222222-2222-2222-2222-222222222222")

    assert (
        asyncio.run(load_script().run_worker("thsottiaux", cloud, watcher, replica, stopped)) == 0
    )

    replica.replay.assert_called_once_with("thsottiaux")
    assert events == ["watch"]
    watcher.stop.assert_awaited_once_with()
    cloud.heartbeat_run.assert_called_once_with(
        cloud.begin_run.return_value, {"seen": 0, "written": 0, "failed": 0}
    )
    cloud.finish_run.assert_called_once_with(
        cloud.begin_run.return_value, {"seen": 0, "written": 0, "failed": 0}
    )


def test_worker_marks_a_fatal_watcher_failure_and_exits_nonzero():
    stopped = asyncio.Event()
    replica = Mock()
    watcher = Mock()
    watcher.stop = AsyncMock()
    watcher.watch.side_effect = lambda _handle: stopped.set()
    watcher.current.return_value = type("Refresh", (), {"state": "failed"})()
    cloud = Mock()
    cloud.begin_run.return_value = uuid.UUID("22222222-2222-2222-2222-222222222222")

    assert (
        asyncio.run(load_script().run_worker("thsottiaux", cloud, watcher, replica, stopped)) == 1
    )

    watcher.stop.assert_awaited_once_with()
    cloud.fail_run.assert_called_once_with(cloud.begin_run.return_value, "session-failed")


def test_worker_keeps_watching_when_the_initial_outbox_replay_is_offline():
    stopped = asyncio.Event()
    replica = Mock()
    replica.replay.side_effect = CollectorCloudUnavailable("offline")
    watcher = Mock()
    watcher.stop = AsyncMock()
    watcher.watch.side_effect = lambda _handle: stopped.set()
    watcher.current.return_value = None
    cloud = Mock()
    cloud.begin_run.return_value = uuid.UUID("22222222-2222-2222-2222-222222222222")

    assert (
        asyncio.run(load_script().run_worker("thsottiaux", cloud, watcher, replica, stopped)) == 0
    )

    watcher.watch.assert_called_once_with("thsottiaux")


def test_once_captures_replays_and_exits_without_starting_watch_loop():
    cloud = Mock()
    replica = Mock(replay=Mock(return_value=0))
    watcher = Mock(run_once=AsyncMock())
    watcher.stop = AsyncMock()
    watcher.current.return_value = type("Refresh", (), {"state": "finished", "new": 0})()

    assert (
        asyncio.run(
            load_script().run_worker(
                "thsottiaux",
                cloud,
                watcher,
                replica,
                asyncio.Event(),
                once=True,
                stream_token="unused-token",
            )
        )
        == 0
    )

    watcher.run_once.assert_awaited_once_with("thsottiaux")
    watcher.watch.assert_not_called()
    watcher.stop.assert_awaited_once_with()


def test_live_post_arrives_while_archive_is_pending_and_is_stored_once(tmp_path, monkeypatch):
    from app.services.tweet_replica import TweetReplica
    from app.services.tweet_watcher import TweetWatcher

    async def scenario():
        stopped = asyncio.Event()
        archive_started = asyncio.Event()
        live_written = asyncio.Event()
        stream_closed = asyncio.Event()
        row = {"id": "2131473806346813510", "date": "2026-12-11T19:38:50.958Z", "text": "live"}
        remote = Mock(owner_id=uuid.uuid4())
        replica = TweetReplica(tmp_path / "thsottiaux.jsonl", remote)

        async def capture(_handle):
            archive_started.set()
            await live_written.wait()
            return [row]

        async def stream(token, receive):
            assert token == "test-token"
            try:
                await archive_started.wait()
                await receive(row)
                assert replica.known_ids() == {row["id"]}
                live_written.set()
                await asyncio.Event().wait()
            finally:
                stream_closed.set()

        def heartbeat(_run_id, records):
            assert records["written"] == 1
            if live_written.is_set():
                stopped.set()

        remote.heartbeat_run.side_effect = heartbeat
        watcher = TweetWatcher(data_dir=tmp_path, replica=replica, cycle=capture)
        script = load_script()
        monkeypatch.setattr(script, "watch_stream", stream)
        worker = script.run_worker(
            "thsottiaux", remote, watcher, replica, stopped, stream_token="test-token"
        )
        assert await asyncio.wait_for(worker, timeout=3) == 0
        assert stream_closed.is_set()
        assert remote.upsert_tweets.call_count == 1
        assert len(replica.archive_path.read_text().splitlines()) == 1

    asyncio.run(scenario())


def test_failed_capture_is_visible_during_backoff_and_recovers_in_a_new_run(tmp_path):
    from app.services.tweet_watcher import TabCaptureError, TimelineHTTPError, TweetWatcher

    async def scenario():
        stopped = asyncio.Event()
        attempts = 0

        async def cycle(_handle):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise TabCaptureError(
                    "replies", TimelineHTTPError(403, "timeline"), [{"id": "partial-post"}]
                )
            return [{"id": "recovered-post"}]

        watcher = TweetWatcher(data_dir=tmp_path, cycle=cycle)
        first, second = uuid.uuid4(), uuid.uuid4()
        cloud = Mock()
        cloud.begin_run.side_effect = [first, second]
        cloud.fail_run.side_effect = lambda *_, **__: watcher._wake.set()
        cloud.heartbeat_run.side_effect = lambda *_: stopped.set()
        worker = load_script().run_worker(
            "sample", cloud, watcher, Mock(replay=Mock(return_value=0)), stopped
        )
        assert await asyncio.wait_for(worker, timeout=2) == 0
        cloud.fail_run.assert_called_once_with(
            first,
            "x-http-403",
            records={"seen": 1, "written": 1, "failed": 1},
            failure_details={
                "checks": [{"tab": "replies", "source": "timeline", "code": "x-http-403"}]
            },
        )
        assert watcher.recent_ids("sample") == {"partial-post", "recovered-post"}
        cloud.heartbeat_run.assert_called_once_with(second, {"seen": 1, "written": 1, "failed": 0})
        cloud.finish_run.assert_called_once_with(second, {"seen": 1, "written": 1, "failed": 0})

    asyncio.run(scenario())
