"""Run a scheduled SEACE pass or one queued owner-requested refresh on bodas."""

import argparse
import asyncio
import fcntl
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "services" / "api"))
sys.path.insert(0, str(ROOT / "services" / "seace"))

from incremental import refresh_region, region_name  # noqa: E402
from publish import publish_updates  # noqa: E402

from app.services.collector_cloud import new_collector_cloud  # noqa: E402

PERU_TIME = timezone(timedelta(hours=-5))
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

        def publisher(kind, updates, fetched_at, total, added):
            nonlocal written
            written += publish_updates(cloud, region, year, kind, updates, fetched_at, total, added)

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


def process_denied(error):
    # The MCP client wraps the HTTP failure in nested anyio task groups.
    if isinstance(error, BaseExceptionGroup):
        return any(process_denied(child) for child in error.exceptions)
    return isinstance(error, RuntimeError) and str(error) in {
        "HTTP 403 en busqueda procesos",
        "HTTP 403 en peticion parcial",
        "buscador no disponible (HTTP 403)",
    }


def run_sources(cloud, region, year, scope, cooldown_path):
    # A denied process search must not prevent the independent contracts API
    # from publishing. Each pass records its own run and advances only its
    # own checkpoint. Preserve the nonzero service exit for partial failures.
    failures = []
    counts = {}
    process_hold = cooldown_path.with_name("prod2-cooldown-until")
    for kind in SCOPES[scope]:
        try:
            if kind == "processes" and process_hold.exists():
                remaining = int(process_hold.read_text(encoding="ascii")) - time.time()
                if remaining > 0:
                    print(
                        f"SEACE source=processes deferred=forbidden retry_in={remaining:.0f}s",
                        flush=True,
                    )
                    # Leave the last failed run visible. No fictitious new attempt.
                    failures.append(RuntimeError("Process search waiting after access denial"))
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
            print(f"SEACE source={kind} status=finished", flush=True)
        except Exception as error:  # noqa: BLE001 - re-raised together after both sources
            if kind == "processes" and process_denied(error):
                # Same lock and state directory for manual and scheduled refreshes.
                try:
                    tmp = process_hold.with_suffix(".tmp")
                    tmp.write_text(str(int(time.time()) + 21601), encoding="ascii")
                    tmp.replace(process_hold)
                    print("SEACE source=processes cooldown=6h reason=forbidden", flush=True)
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
                print(f"SEACE prod6 cooldown active; retry after {remaining:.0f}s", flush=True)
                return 0
        cloud = new_collector_cloud()
        try:
            if args.mode == "scheduled":
                run_sources(cloud, args.region, args.year, args.scope, cooldown_path)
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
