"""Exercise the same timer entry point, including expiry and deferrals."""

import importlib.util
from pathlib import Path

path = Path(__file__).resolve().parents[1] / "airfare_pilot.py"
spec = importlib.util.spec_from_file_location("airfare_pilot", path)
pilot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pilot)


def test_48h_then_restore_quarter_hour_without_extending_on_restart(tmp_path):
    start = 1800000000
    passes = []
    for minute in range(48 * 60 + 31):
        now = start + minute * 60 + minute % 3
        pilot.tick(tmp_path, now, lambda active: passes.append((minute, active)) or 0)
    assert passes == [(m, True) for m in range(0, 2880, 10)] + [
        (2880, False), (2895, False), (2910, False)
    ]


def test_busy_manual_pass_retries_next_minute_but_provider_failure_does_not(tmp_path):
    results = iter([75, 1, 0])
    def run(_active):
        return next(results)
    start = 1800000000
    assert pilot.tick(tmp_path, start, run) == 75
    assert pilot.tick(tmp_path, start + 60, run) == 1
    assert pilot.tick(tmp_path, start + 120, lambda _: 99) == 0
    assert pilot.tick(tmp_path, start + 600, run) == 0
