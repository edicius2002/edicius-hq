"""Run the Pi worker that polls for manual Airfare requests."""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import logging
import signal
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "services" / "api"))

from app.config import collector_data_backend  # noqa: E402
from app.services.airfare_request_worker import AirfareRequestWorker  # noqa: E402
from app.services.neon_collector_cloud import NeonAirfareRequestCloud  # noqa: E402


async def run_worker(
    cloud: Any, worker: AirfareRequestWorker, stopped: asyncio.Event, *, once: bool = False
) -> int:
    run_id = None
    try:
        run_id = cloud.begin_run("airfare-requests")
        if once:
            healthy = await worker.reconcile_once()
            if not healthy:
                cloud.fail_run(run_id, "worker-failed")
                return 1
            cloud.heartbeat_run(run_id, worker.run_records)
        else:
            await worker.run(stopped, lambda records: cloud.heartbeat_run(run_id, records))
        cloud.finish_run(run_id, worker.run_records)
        return 0
    except BaseException:
        if run_id is not None:
            with contextlib.suppress(Exception):
                cloud.fail_run(run_id, "worker-failed")
        raise
    finally:
        cloud.close()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="run one bounded reconciliation")
    return parser.parse_args()


async def main_async() -> int:
    args = parse_args()
    collector_data_backend()
    cloud = NeonAirfareRequestCloud.from_environment()
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(signum, stopped.set)
        except NotImplementedError:
            signal.signal(signum, lambda *_args: loop.call_soon_threadsafe(stopped.set))
    return await run_worker(cloud, AirfareRequestWorker(cloud), stopped, once=args.once)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    raise SystemExit(asyncio.run(main_async()))
