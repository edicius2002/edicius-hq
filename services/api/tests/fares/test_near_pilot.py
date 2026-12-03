"""Run the isolated Pi profile in a fresh interpreter, as the timer does."""

import os
import subprocess
import sys
from itertools import pairwise
from pathlib import Path

import pytest


@pytest.mark.parametrize("stage", ["1", "2", "3"])
def test_near_profile_48h_gaps_and_guards(stage):
    subprocess.run(
        [sys.executable, __file__, "simulate"],
        cwd=Path(__file__).resolve().parents[2],
        env={
            **os.environ,
            "PYTHONPATH": ".",
            "AIRFARE_NEAR_PILOT": "1",
            "AIRFARE_CADENCE_STAGE": stage,
        },
        check=True,
    )


def simulate():
    from datetime import UTC, datetime, timedelta

    from app.services.fare_schedule import due_now, poll_minutes

    start = datetime(2026, 12, 1, tzinfo=UTC)
    stage = int(os.environ["AIRFARE_CADENCE_STAGE"])
    mid_minutes = 30 if stage >= 2 else 60
    later_minutes = 120 if stage >= 3 else 240
    assert [poll_minutes(d) for d in (0, 14, 15, 45, 46, 120, 121, 330)] == [
        10,
        10,
        mid_minutes,
        mid_minutes,
        later_minutes,
        later_minutes,
        1440,
        1440,
    ]
    near = ("LIM", "CUZ", "2026-12-08")
    pilot_route = ("LIM", "AQP", near[2])
    reverse = ("AQP", "LIM", near[2])
    last = {key: (start + timedelta(seconds=50)).isoformat() for key in (pilot_route, reverse)}
    five_later = start + timedelta(minutes=5)
    decisions = {d.route: d for d in due_now([pilot_route, reverse], last, five_later)}
    assert decisions["LIM-AQP"].every_minutes == (5 if stage >= 2 else 10)
    assert decisions["LIM-AQP"].ready == (stage >= 2)
    assert decisions["AQP-LIM"].every_minutes == 10
    assert not decisions["AQP-LIM"].ready
    assert not due_now([pilot_route], last, five_later, failed_checks={pilot_route})[0].ready
    assert (
        due_now([pilot_route], last, five_later, failed_checks={pilot_route})[0].every_minutes == 30
    )
    assert not due_now([pilot_route], last, five_later, horizon_pending={pilot_route})[0].ready
    if stage >= 2:
        checks = {}
        for minute in range(0, 48 * 60, 5):
            now = start + timedelta(minutes=minute)
            assert due_now([pilot_route], checks, now)[0].ready
            checks[pilot_route] = (now + timedelta(seconds=45)).isoformat()
            assert not due_now([pilot_route], checks, now + timedelta(minutes=1))[0].ready
    far = ("SCL", "MAD", "2027-09-01")
    assert [d.ready for d in due_now([far, near], {}, start, budget=1)] == [True, False]
    assert due_now([far, near], {}, start, budget=1)[0].flight_date == near[2]
    checks = {}
    stamps = []
    for minute in range(0, 48 * 60, 10):
        slot = start + timedelta(minutes=minute, seconds=minute % 3)
        assert due_now([near], checks, slot)[0].ready
        finished = slot + timedelta(seconds=minute % 90)
        checks[near] = finished.isoformat()
        assert not due_now([near], checks, finished + timedelta(seconds=5))[0].ready
        stamps.append(finished)
    gaps = [(b - a).total_seconds() for a, b in pairwise(stamps)]
    assert len(gaps) == 287 and max(gaps) <= 12 * 60
    recent = {near: (start - timedelta(minutes=2)).isoformat()}
    assert not due_now([near], recent, start)[0].ready
    assert due_now([near], recent, start, force=True)[0].ready
    failure = {near: (start - timedelta(minutes=20)).isoformat()}
    assert not due_now([near], failure, start, failed_checks={near})[0].ready
    assert due_now([near], failure, start + timedelta(minutes=10), failed_checks={near})[0].ready
    assert not due_now([near], failure, start, horizon_pending={near})[0].ready
    for ahead, every, enabled in ((20, mid_minutes, stage >= 2), (70, later_minutes, stage >= 3)):
        flight = ("LIM", "SCL", (start + timedelta(days=ahead)).date().isoformat())
        after = start + timedelta(minutes=every)
        stamps = {flight: (start + timedelta(seconds=45)).isoformat()}
        assert due_now([flight], stamps, after)[0].ready == enabled
        assert not due_now([flight], stamps, after, failed_checks={flight})[0].ready


if __name__ == "__main__":
    simulate()
