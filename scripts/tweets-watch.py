"""Collect X posts and replay the local JSONL outbox."""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import signal
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "services" / "api"))

from app.config import tweets_dir  # noqa: E402
from app.services.collector_cloud import (  # noqa: E402
    CollectorCloud,
    CollectorCloudRejected,
    CollectorCloudUnavailable,
    configured_collector_cloud,
)
from app.services.process_lock import (  # noqa: E402
    ProcessLockUnavailable,
    exclusive_process_lock,
)
from app.services.tweet_replica import TweetReplica  # noqa: E402
from app.services.tweet_watcher import Failure, TweetWatcher  # noqa: E402
from app.services.x_filtered_stream import watch_stream  # noqa: E402
from app.services.x_public_archive import HANDLE, PublicArchive  # noqa: E402

LOGGER = logging.getLogger(__name__)


async def run_worker(
    handle: str,
    cloud: CollectorCloud,
    watcher: TweetWatcher,
    replica: TweetReplica,
    stopped: asyncio.Event,
    *,
    once: bool = False,
    stream_token: str = "",
) -> int:
    """Replay pending writes before starting the configured capture sources."""
    replayed = 0
    try:
        replayed = await asyncio.to_thread(replica.replay, handle)
    except Exception:  # noqa: BLE001 - the retained outbox is retried by later captures
        LOGGER.error("X worker could not replay its local outbox")
    try:
        run_id = cloud.begin_run("x-posts")
    except Exception:  # noqa: BLE001 - health loss must not stop local capture
        LOGGER.error("X worker could not initialize its cloud run")
        run_id = None
    try:
        records = {"seen": replayed, "written": replayed, "failed": 0}

        def report_failure(failure: Failure, written: int) -> None:
            nonlocal run_id
            LOGGER.warning(
                "X collection failed (%s), tab=%s source=%s new=%d",
                failure.code,
                failure.tab,
                failure.source,
                written,
            )
            records["seen"] += written
            records["written"] += written
            records["failed"] += 1
            details = (
                {"checks": [{"tab": failure.tab, "source": failure.source, "code": failure.code}]}
                if failure.tab and failure.source
                else None
            )
            try:
                if run_id is None:
                    run_id = cloud.begin_run("x-posts")
                cloud.fail_run(run_id, failure.code, records=dict(records), failure_details=details)
            except Exception:  # noqa: BLE001 - cloud health must not interrupt local retries
                LOGGER.error("X worker could not mark its run failed")
                return
            run_id = None
            records.update(seen=0, written=0, failed=0)

        def heartbeat(written: int) -> None:
            nonlocal run_id
            if run_id is None:
                run_id = cloud.begin_run("x-posts")
            records["seen"] += written
            records["written"] += written
            cloud.heartbeat_run(run_id, records)

        async def record_live(row: dict[str, Any]) -> None:
            try:
                written = await watcher.record(handle, [row])
                if written:
                    heartbeat(written)
            except (CollectorCloudUnavailable, CollectorCloudRejected):
                # The row is already in the local outbox. Keep receiving the stream.
                report_failure(Failure("Live replica unavailable", True, "cloud-failed"), 0)

        watcher.set_run_observer(lambda refresh: heartbeat(refresh.new), on_failure=report_failure)
        if once:
            await watcher.run_once(handle)
        else:
            watcher.watch(handle)
            async with asyncio.TaskGroup() as group:
                stop_wait = group.create_task(stopped.wait())
                wait_for: set[asyncio.Future] = {stop_wait}
                watch_task = getattr(watcher, "_loop_task", None)
                if isinstance(watch_task, asyncio.Future):
                    wait_for.add(watch_task)
                live_task = None
                if stream_token:
                    live_task = group.create_task(watch_stream(stream_token, record_live))
                    wait_for.add(live_task)
                await asyncio.wait(wait_for, return_when=asyncio.FIRST_COMPLETED)
                stop_wait.cancel()
                if live_task is not None:
                    live_task.cancel()
        failed = watcher.current(handle)
        if failed is not None and failed.state == "failed":
            if run_id is not None:
                cloud.fail_run(run_id, "session-failed")
            return 1
        if run_id is not None:
            cloud.finish_run(run_id, records)
        return 0
    except Exception:  # noqa: BLE001 - fatal worker errors must produce a nonzero service exit
        try:
            if run_id is not None:
                cloud.fail_run(run_id, "session-failed")
        except Exception:  # noqa: BLE001 - preserve the original fatal outcome
            LOGGER.error("X worker could not mark its run failed")
        return 1
    finally:
        await watcher.stop()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Watch one X handle with its local outbox")
    parser.add_argument("--handle", required=True, help="X handle without needing a browser login")
    parser.add_argument("--once", action="store_true", help="capture and replay exactly one pass")
    return parser.parse_args()


async def main_async() -> int:
    args = parse_args()
    handle = args.handle.lstrip("@")
    cloud = configured_collector_cloud()
    archive = tweets_dir() / f"{handle}.jsonl"
    replica = TweetReplica(archive, cloud)
    stream_token = ""
    if handle.lower() == HANDLE:
        stream_token = os.environ.get("X_BEARER_TOKEN", "").strip()
        if not stream_token and not args.once:
            LOGGER.warning("Tibo archive only: X_BEARER_TOKEN is unset")
        source = PublicArchive(replica.known_ids)
        watcher = TweetWatcher(
            data_dir=tweets_dir(), replica=replica, cycle=source.capture, interval_seconds=120
        )
    else:
        watcher = TweetWatcher(data_dir=tweets_dir(), replica=replica)
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(signum, stopped.set)
        except NotImplementedError:
            signal.signal(signum, lambda *_args: loop.call_soon_threadsafe(stopped.set))
    return await run_worker(
        handle, cloud, watcher, replica, stopped, once=args.once, stream_token=stream_token
    )


def main() -> int:
    try:
        with exclusive_process_lock("tweets"):
            return asyncio.run(main_async())
    except ProcessLockUnavailable:
        LOGGER.error("X collector is already running")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
