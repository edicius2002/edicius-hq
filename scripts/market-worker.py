"""Run the Pi market worker, symbol catalog and optional live feed."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
import os
import signal
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "services" / "api"))

from app.services.collector_cloud import configured_collector_cloud  # noqa: E402
from app.services.market_worker import MarketWorker  # noqa: E402
from app.services.process_lock import (  # noqa: E402
    ProcessLockUnavailable,
    exclusive_process_lock,
)
from app.services.symbol_catalog import maintain_symbol_catalog  # noqa: E402

LOGGER = logging.getLogger(__name__)


async def run_worker(
    cloud: Any, worker: MarketWorker, stopped: asyncio.Event, *, once: bool = False
) -> int:
    live_feed: asyncio.Task[None] | None = None
    catalog: asyncio.Task[None] | None = None
    run_id = None
    try:
        run_id = cloud.begin_run("market")
        if once:
            healthy = await worker.reconcile_once()
            if not healthy:
                cloud.fail_run(run_id, "provider-failed")
                return 1
            cloud.heartbeat_run(run_id, worker.run_records)
        else:
            catalog = asyncio.create_task(maintain_symbol_catalog(cloud))
            if key := os.getenv("MARKET_LIVE_KEY"):
                from app.services.neon_market_live import run_market_live

                live_feed = asyncio.create_task(
                    run_market_live(os.environ["DATABASE_URL"], cloud.owner_id, key)
                )
            await worker.run(
                stopped,
                lambda records: cloud.heartbeat_run(run_id, records),
            )
        cloud.finish_run(run_id, worker.run_records)
        return 0
    except BaseException:
        if run_id is not None:
            try:
                cloud.fail_run(run_id, "worker-failed")
            except Exception:  # noqa: BLE001 - preserve the worker failure
                LOGGER.error("market worker could not mark its run failed")
        raise
    finally:
        if catalog is not None:
            catalog.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await catalog
        if live_feed is not None:
            live_feed.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await live_feed
        cloud.close()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="run one bounded reconciliation")
    return parser.parse_args()


async def main_async() -> int:
    args = parse_args()
    cloud = configured_collector_cloud()
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(signum, stopped.set)
        except NotImplementedError:
            signal.signal(signum, lambda *_args: loop.call_soon_threadsafe(stopped.set))
    return await run_worker(cloud, MarketWorker(cloud), stopped, once=args.once)


def main() -> int:
    try:
        with exclusive_process_lock("market"):
            return asyncio.run(main_async())
    except ProcessLockUnavailable:
        LOGGER.error("market collector is already running")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
