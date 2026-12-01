"""Gate the Pi's scheduled Airfare passes for the 48-hour near-departure pilot."""

import json
import os
import subprocess
import sys
import time
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from tempfile import TemporaryDirectory


DURATION_SECONDS = 48 * 60 * 60


def review_window(pilot_start: int, start: int, next_stage: int) -> tuple[bool, str]:
    import psycopg
    from psycopg.rows import dict_row

    sql = Path(__file__).with_name("airfare-cadence-gate.sql").read_text(encoding="utf-8")
    times = [pilot_start, start, start + DURATION_SECONDS, pilot_start - DURATION_SECONDS]
    args = [os.environ["EDICIUS_OWNER_ID"], *(datetime.fromtimestamp(t, UTC) for t in times)]
    with psycopg.connect(os.environ["DATABASE_URL"], connect_timeout=5, row_factory=dict_row) as db:
        db.execute("SET TRANSACTION READ ONLY")
        db.execute("SET LOCAL statement_timeout = '12s'")
        rows = db.execute(sql, args).fetchall()
    return assess(rows, next_stage)


def assess(rows, next_stage: int) -> tuple[bool, str]:
    bands = {r["cadence"]: r for r in rows}
    for cadence in (10,) if next_stage == 2 else (10, 30):
        r = bands.get(cadence)
        if not r or not r["window_complete"] or not r["stable_watch"] or not r["coverage"]:
            return False, f"incomplete coverage or changed watch in {cadence}m band"
        if r["timely"] * 100 < 95 * r["gaps"] or r["slots"] * 100 < 95 * r["expected"]:
            return (
                False,
                f"{cadence}m band: timely {r['timely']}/{r['gaps']}, slots {r['slots']}/{r['expected']}",
            )
    r = bands[10]
    if not r["requests"] or r["unclaimed"] or r["baseline_wait"] is None or r["max_wait"] is None:
        return False, "missing manual baseline, missing pilot requests or unclaimed work"
    if r["max_wait"] > r["baseline_wait"]:
        return False, f"manual wait {r['max_wait']}s exceeds baseline {r['baseline_wait']}s"
    return True, f"cadence and coverage met; manual wait {r['max_wait']}s vs {r['baseline_wait']}s"


def profile(state: Path, now: int, pilot_start: int, review: Callable) -> int:
    if now < pilot_start:
        return 0
    if now < pilot_start + DURATION_SECONDS:
        return 1
    path = state / "airfare-cadence-review.json"
    previous = json.loads(path.read_text()) if path.exists() else {}
    if previous.get("pilot_start") != pilot_start:
        previous = {}
    stage = previous.get("stage", 0)
    if previous.get("final") or now < previous.get("next_review", 0):
        return stage
    next_stage = previous.get("candidate", 2)
    start = previous.get("window_start", pilot_start)
    try:
        approved, reason = review(pilot_start, start, next_stage)
    except Exception as exc:
        # Offline collection still runs. Retry the same fixed window.
        record = dict(previous, stage=max(0, next_stage - 2), next_review=now + 900)
        reason = f"review unavailable ({type(exc).__name__})"
    else:
        stage = next_stage if approved else next_stage - 2
        record = dict(
            stage=stage,
            final=not approved or stage == 3,
            candidate=3,
            window_start=now,
            next_review=now + DURATION_SECONDS,
        )
    record.update(pilot_start=pilot_start, reason=reason)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(record), encoding="utf-8")
    temp.replace(path)
    print(f"Airfare cadence stage {record['stage']}: {reason}", flush=True)
    return record["stage"]


def tick(state: Path, now: int, run: Callable[[int], int], review: Callable = review_window) -> int:
    # systemd serializes this oneshot. The start marker survives reboots and
    # release updates, so neither can extend the trial.
    start = state / "airfare-near-pilot-start"
    if not start.exists():
        start.touch(exist_ok=False)
        os.utime(start, (now, now))
        print(f"Airfare near pilot started at {now}, ends at {now + DURATION_SECONDS}", flush=True)
    stage = profile(state, now, int(start.stat().st_mtime), review)
    interval = (10 if stage else 15) * 60
    slot = now // interval * interval
    attempted = state / "airfare-scheduler-slot"
    if attempted.exists() and int(attempted.stat().st_mtime) >= slot:
        return 0

    # Claim before hitting the network, including when the provider fails.
    # Only lock contention is free to retry on the following minute.
    previous = attempted.stat().st_mtime if attempted.exists() else 0
    attempted.touch()
    os.utime(attempted, (now, now))
    result = run(stage)
    if result == 75:
        os.utime(attempted, (previous, previous))
    return result


def run_collector(stage: int) -> int:
    script = Path(__file__).resolve().parents[2] / "scripts" / "fares-collect.py"
    env = {
        **os.environ,
        "AIRFARE_NEAR_PILOT": "1" if stage else "0",
        "AIRFARE_CADENCE_STAGE": str(stage),
    }
    return subprocess.run([sys.executable, str(script)], env=env, check=False).returncode


def main() -> int:
    state = Path(os.environ["LOCAL_DATA_DIR"]) / "airfare-scheduler"
    if sys.argv[1:] == ["--check-state"]:
        # Exercise the collector account's create/rename permissions without
        # starting the real pilot, using a request slot, or contacting a provider.
        with TemporaryDirectory(dir=state) as tmp:
            probe = Path(tmp) / "write"
            probe.touch()
            probe.replace(Path(tmp) / "renamed")
        return 0
    return tick(state, int(time.time()), run_collector)


if __name__ == "__main__":
    raise SystemExit(main())
