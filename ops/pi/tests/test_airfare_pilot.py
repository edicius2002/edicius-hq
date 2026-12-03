"""Exercise the same timer entry point, including expiry and deferrals."""

import importlib.util
from pathlib import Path

path = Path(__file__).resolve().parents[1] / "airfare_pilot.py"
spec = importlib.util.spec_from_file_location("airfare_pilot", path)
pilot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pilot)


def test_live_entrypoint_and_preflight_use_the_service_writable_directory(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("LOCAL_DATA_DIR", str(tmp_path))
    state = tmp_path / "airfare-scheduler"
    state.mkdir()
    monkeypatch.setattr(pilot.sys, "argv", ["airfare_pilot.py", "--check-state"])
    assert pilot.main() == 0
    assert list(state.iterdir()) == []
    stages = []
    monkeypatch.setattr(pilot.sys, "argv", ["airfare_pilot.py"])
    monkeypatch.setattr(pilot, "run_collector", lambda stage: stages.append(stage) or 0)
    assert pilot.main() == 0
    assert stages == [1]
    assert set(p.name for p in state.iterdir()) == {
        "airfare-near-pilot-start",
        "airfare-scheduler-slot",
    }
    assert list(tmp_path.iterdir()) == [state]


def test_48h_then_restore_quarter_hour_without_extending_on_restart(tmp_path):
    start = 1800000000
    passes = []
    for minute in range(48 * 60 + 31):
        now = start + minute * 60 + minute % 3
        pilot.tick(
            tmp_path,
            now,
            lambda active: passes.append((minute, active)) or 0,
            lambda *_: (False, "missed target"),
        )
    assert passes == [(m, True) for m in range(0, 2880, 10)] + [
        (2880, False),
        (2895, False),
        (2910, False),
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


def test_stage_two_schedules_five_minute_slots_and_keeps_the_claim_on_restart(tmp_path):
    start = 1800000000
    assert pilot.tick(tmp_path, start, lambda stage: 0) == 0
    reviewed = start + pilot.DURATION_SECONDS
    passes = []
    for minute in (0, 1, 4, 5, 5, 9, 10):
        pilot.tick(
            tmp_path,
            reviewed + minute * 60,
            lambda stage: passes.append((minute, stage)) or 0,
            lambda *_: (True, "passed"),
        )
    assert passes == [(0, 2), (5, 2), (10, 2)]


def test_promotes_only_after_each_measured_window_and_survives_restart(tmp_path):
    start = 1800000000
    span = pilot.DURATION_SECONDS
    calls = []

    def review(origin, window, candidate):
        calls.append((origin, window, candidate))
        return True, "passed"

    times = [0, span - 1, span, span + 1, 2 * span - 1, 2 * span, 3 * span]
    assert [pilot.profile(tmp_path, start + t, start, review) for t in times] == [
        1,
        1,
        2,
        2,
        2,
        3,
        3,
    ]
    assert calls == [(start, start, 2), (start, start + span, 3)]


def test_unavailable_review_runs_baseline_then_retries_the_original_window(tmp_path):
    start = 1800000000
    end = start + pilot.DURATION_SECONDS

    def offline(*args):
        raise OSError("offline")

    assert pilot.profile(tmp_path, end, start, offline) == 0
    assert pilot.profile(tmp_path, end + 899, start, lambda *_: (True, "")) == 0
    assert pilot.profile(tmp_path, end + 900, start, lambda *_: (True, "")) == 2
    second_end = end + 900 + pilot.DURATION_SECONDS
    assert pilot.profile(tmp_path, second_end, start, offline) == 1
    assert (
        pilot.profile(tmp_path, second_end + 900, start, lambda *_: (False, "slow"))
        == 1
    )
    assert pilot.profile(tmp_path, second_end + 2000, start, lambda *_: (True, "")) == 1


def test_gate_checks_coverage_exact_threshold_and_manual_delays():
    near = dict(
        cadence=10,
        window_complete=True,
        stable_watch=True,
        coverage=True,
        timely=95,
        gaps=100,
        slots=96,
        expected=100,
        requests=2,
        unclaimed=0,
        max_wait=75,
        baseline_wait=75,
    )
    mid = dict(near, cadence=30)
    assert pilot.assess([near], 2)[0]
    assert not pilot.assess([near], 3)[0]
    assert pilot.assess([near, mid], 3)[0]
    assert not pilot.assess([near, dict(mid, slots=94)], 3)[0]
    for change in (
        dict(stable_watch=False),
        dict(window_complete=False),
        dict(coverage=False),
        dict(timely=94),
        dict(slots=94),
        dict(requests=0),
        dict(unclaimed=1),
        dict(baseline_wait=None),
        dict(max_wait=76),
    ):
        assert not pilot.assess([dict(near, **change)], 2)[0]
