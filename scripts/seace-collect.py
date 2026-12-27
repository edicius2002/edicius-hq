"""Run a scheduled SEACE pass or one queued owner-requested refresh on bodas."""

import argparse
import asyncio
import fcntl
import math
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "services" / "api"))
sys.path.insert(0, str(ROOT / "services" / "seace"))

from incremental import IncompleteProcesses, refresh_region, region_name  # noqa: E402
from publish import publish_updates  # noqa: E402

from app.services.collector_cloud import new_collector_cloud  # noqa: E402

PERU_TIME = timezone(timedelta(hours=-5))
# The normal hourly timer can resume after a single denial. Repeated denials
# progressively reduce traffic. A longer provider deadline always wins.
PROCESS_DELAYS = (1800, 3600, 7200, 14400, 21600)
SCOPES = {
    "all": ("notices", "processes", "contracts"),
    "notices": ("notices",),
    "core": ("processes", "contracts"),
    "processes": ("processes",),
    "contracts": ("contracts",),
}


def run_pass(cloud, region, year, scope="all"):
    region = region_name(region)
    if isinstance(year, bool) or not isinstance(year, int):
        raise TypeError("invalid SEACE year")
    run_id = cloud.begin_run("seace")
    written = 0
    try:

        def publisher(kind, updates, fetched_at, total, added, *, advance=True):
            nonlocal written
            written += publish_updates(
                cloud,
                region,
                year,
                kind,
                updates,
                fetched_at,
                total,
                added,
                advance=advance,
            )

        counts = asyncio.run(refresh_region(region, year, publisher=publisher, kinds=SCOPES[scope]))
        cloud.finish_run(
            run_id,
            {
                "seen": sum(v["total"] for v in counts.values()),
                "written": written,
                "failed": 0,
            },
        )
        return counts
    except Exception:
        cloud.fail_run(run_id, "seace_refresh_failed")
        raise


def process_rejection(error):
    """Extract the longest provider delay through the MCP client's anyio groups."""
    if isinstance(error, BaseExceptionGroup):
        return max(
            (process_rejection(child) for child in error.exceptions),
            key=lambda result: (result[1], result[0] == 403, result[0]),
        )
    status = getattr(error, "status", None)
    if (isinstance(error, IncompleteProcesses) and error.denied) or (
        isinstance(error, RuntimeError)
        and str(error)
        in {
            "HTTP 403 en busqueda procesos",
            "HTTP 403 en peticion parcial",
            "buscador no disponible (HTTP 403)",
        }
    ):
        status = 403
    retry_after = getattr(error, "retry_after", None) or 0
    if status in (403, 429, 503) or (status and retry_after > 0):
        return status, retry_after
    return 0, 0


def save_number(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(str(value), encoding="ascii")
    tmp.replace(path)


def defer_processes(hold, streak, status, retry_after):
    # Keep the existing integer deadline readable by older installations.
    try:
        previous = int(streak.read_text(encoding="ascii")) if streak.exists() else 0
    except ValueError:
        # A corrupt counter must not lose the provider deadline or block contracts.
        print("SEACE source=processes invalid_cooldown_step reset=1", flush=True)
        previous = 0
    step = min(max(previous, 0), len(PROCESS_DELAYS) - 1)
    delay = max(PROCESS_DELAYS[step], retry_after)
    save_number(hold, math.ceil(time.time() + delay))
    save_number(streak, step + 1)
    print(
        f"SEACE source=processes cooldown={delay}s status_http={status} step={step + 1}",
        flush=True,
    )


def run_sources(cloud, region, year, scope, cooldown_path, *, scheduled=False):
    # A denied process search must not prevent the independent contracts API
    # from publishing. Each pass records its own run and advances only its
    # own checkpoint. Preserve the nonzero service exit for partial failures.
    failures = []
    counts = {}
    process_hold = cooldown_path.with_name("prod2-cooldown-until")
    process_streak = cooldown_path.with_name("prod2-cooldown-step")
    for kind in SCOPES[scope]:
        try:
            if kind == "processes" and process_hold.exists():
                remaining = int(process_hold.read_text(encoding="ascii")) - time.time()
                if remaining > 0:
                    print(
                        f"SEACE source=processes deferred=cooldown retry_in={remaining:.0f}s",
                        flush=True,
                    )
                    # A scheduled deferral is not another failed HTTP attempt.
                    # A manual refresh still cannot claim all sources completed.
                    if not scheduled:
                        failures.append(RuntimeError("Process search waiting after rejection"))
                    continue
            if kind == "notices" and cooldown_path.exists():
                remaining = float(cooldown_path.read_text(encoding="ascii")) - time.time()
                if remaining > 0:
                    print(
                        f"SEACE source=notices deferred=cooldown retry_in={remaining:.0f}s",
                        flush=True,
                    )
                    if scope == "notices":
                        return {}
                    raise RuntimeError("Notice provider cooldown active")
            print(f"SEACE source={kind} status=started", flush=True)
            counts.update(run_pass(cloud, region, year, scope=kind))
            if kind == "processes":
                process_hold.unlink(missing_ok=True)
                process_streak.unlink(missing_ok=True)
            print(f"SEACE source={kind} status=finished", flush=True)
        except Exception as error:  # noqa: BLE001 - re-raised together after both sources
            status, retry_after = process_rejection(error) if kind == "processes" else (0, 0)
            if status:
                # Same lock and state directory for manual and scheduled refreshes.
                try:
                    defer_processes(process_hold, process_streak, status, retry_after)
                except OSError as storage_error:
                    failures.append(storage_error)
            print(f"SEACE source={kind} status=failed", flush=True)
            error.add_note(f"SEACE source: {kind}")
            failures.append(error)
    if failures:
        raise ExceptionGroup("SEACE source failures", failures)
    return counts


def acquire(lock, mode, scope):
    # Only wait for local contention. Never retry a provider error here.
    deadline = time.monotonic() + (90 if mode == "scheduled" else 0)
    waiting = False
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if waiting:
                print(f"SEACE mode={mode} scope={scope} status=resumed", flush=True)
            return True
        except BlockingIOError:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                print(f"SEACE mode={mode} scope={scope} deferred=lock_busy", flush=True)
                return False
            if not waiting:
                print(f"SEACE mode={mode} scope={scope} waiting=lock_busy", flush=True)
                waiting = True
            time.sleep(min(2, remaining))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("scheduled", "requests"), required=True)
    parser.add_argument("--scope", choices=tuple(SCOPES), default="all")
    parser.add_argument("--region", default="Arequipa")
    parser.add_argument("--year", type=int, default=datetime.now(PERU_TIME).year)
    args = parser.parse_args()
    if args.mode == "requests" and args.scope != "all":
        parser.error("queued owner refreshes always update all SEACE sources")
    state_dir = Path(os.environ.get("SEACE_STATE_DIR", "/var/lib/edicius-hq/seace"))
    state_dir.mkdir(parents=True, exist_ok=True)
    lock_path = state_dir / "seace.lock"
    with lock_path.open("a+") as lock:
        if not acquire(lock, args.mode, args.scope):
            return 75 if args.mode == "scheduled" else 0  # requests remain queued
        cooldown_path = state_dir / "prod6-cooldown-until"
        if args.mode == "scheduled" and args.scope == "notices" and cooldown_path.exists():
            remaining = float(cooldown_path.read_text(encoding="ascii")) - time.time()
            if remaining > 0:
                print(
                    f"SEACE prod6 cooldown active; retry after {remaining:.0f}s",
                    flush=True,
                )
                return 0
        cloud = new_collector_cloud()
        try:
            if args.mode == "scheduled":
                run_sources(
                    cloud, args.region, args.year, args.scope, cooldown_path, scheduled=True
                )
            else:
                request = cloud.claim_seace_refresh_request()
                if request is None:
                    return 0
                try:
                    region = request.payload.get("region")
                    year = request.payload.get("year")
                    if not isinstance(region, str):
                        raise TypeError("invalid SEACE request region")
                    counts = run_sources(cloud, region, year, "all", cooldown_path)
                    cloud.complete_request(
                        request.id, {"region": region, "year": year, "counts": counts}
                    )
                except Exception:
                    cloud.fail_request(request.id, "seace_refresh_failed")
                    raise
        finally:
            cloud.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
