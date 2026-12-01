"""Gate the Pi's scheduled Airfare passes for the 48-hour near-departure pilot."""

import os
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path


DURATION_SECONDS = 48 * 60 * 60


def tick(state: Path, now: int, run: Callable[[bool], int]) -> int:
    # systemd serializes this oneshot. The start marker survives reboots and
    # release updates, so neither can extend the trial.
    start = state / "airfare-near-pilot-start"
    if not start.exists():
        start.touch(exist_ok=False)
        os.utime(start, (now, now))
        print(f"Airfare near pilot started at {now}, ends at {now + DURATION_SECONDS}", flush=True)
    pilot = 0 <= now - int(start.stat().st_mtime) < DURATION_SECONDS
    interval = (10 if pilot else 15) * 60
    slot = now // interval * interval
    attempted = state / "airfare-scheduler-slot"
    if attempted.exists() and int(attempted.stat().st_mtime) >= slot:
        return 0

    # Claim before hitting the network, including when the provider fails.
    # Only lock contention is free to retry on the following minute.
    previous = attempted.stat().st_mtime if attempted.exists() else 0
    attempted.touch()
    os.utime(attempted, (now, now))
    result = run(pilot)
    if result == 75:
        os.utime(attempted, (previous, previous))
    return result


def run_collector(pilot: bool) -> int:
    script = Path(__file__).resolve().parents[2] / "scripts" / "fares-collect.py"
    env = {**os.environ, "AIRFARE_NEAR_PILOT": "1" if pilot else "0"}
    return subprocess.run([sys.executable, str(script)], env=env, check=False).returncode


if __name__ == "__main__":
    raise SystemExit(tick(Path(os.environ["LOCAL_DATA_DIR"]), int(time.time()), run_collector))
