import asyncio
import os
from datetime import UTC, datetime

import httpx
import pytest
from conftest import BOARD, board_queries, read_fixture

from app.config import fares_dir
from app.services import fare_pause
from app.services.fare_budget import RequestLedger, daily_budget
from app.services.fare_collector import DeadlinePacer, FareWatch, collect, collect_calendars
from app.services.fare_history import FareHistory
from app.services.fare_passes import PassTally


@pytest.mark.parametrize("concurrency", [1, 2])
def test_google_verification_holds_next_board_without_retry(tmp_path, concurrency):
    now = 0.0
    starts = []

    async def sleep(delay):
        nonlocal now
        now += delay

    def handler(request):
        if request.url.path == "/sgsync":
            return httpx.Response(200, html="<title>Verifying...</title>")
        starts.append(now)
        if len(starts) == 1:
            return httpx.Response(302, headers={"Location": "/sgsync?private=value"})
        return httpx.Response(200, html=read_fixture(BOARD))

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await collect(
                board_queries()[:3],
                history=FareHistory(tmp_path / "history"),
                client=client,
                gap_seconds=0.1,
                pacer=DeadlinePacer(clock=lambda: now, sleep=sleep),
                budget=daily_budget(
                    ceiling=3,
                    ledger=RequestLedger(tmp_path / "spend"),
                    now=datetime(2026, 8, 21, tzinfo=UTC),
                ),
                max_in_flight=concurrency,
            )

    report = asyncio.run(run())
    assert [r.error_code for r in report.results] == ["blocked"]
    assert "private" not in report.results[0].error_message
    assert len(starts) == 1
    assert [reason for _, reason in report.skipped] == ["provider-paused"] * 2
    again = asyncio.run(run())
    assert not again.results
    assert [reason for _, reason in again.skipped] == ["provider-paused"] * 3
    assert len(starts) == 1
    tally = PassTally()
    tally.boards(report)
    assert (tally.due, tally.sent, tally.failed) == (3, 1, 1)
    assert tally.cloud_records() == {"seen": 1, "written": 0, "failed": 1}
    paused_tally = PassTally()
    paused_tally.boards(again)
    assert (paused_tally.due, paused_tally.sent, paused_tally.failed) == (3, 0, 0)
    assert paused_tally.cloud_records() == {"seen": 0, "written": 0, "failed": 0}


def test_status_13_stops_calendar_only_and_defers_forced_pass(monkeypatch):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, text=')]}\'\n[["wrb.fr",null,null,null,null,[13]]]')

    async def run():
        watches = [FareWatch("LIM", code, "2027-01") for code in ("AQP", "CUZ")]
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            report = await collect_calendars(watches, client=client, gap_seconds=0)
            assert [r.error_code for r in report.results] == ["calendar-status-13"]
            assert report.skipped == [("LIM-CUZ", "calendar-paused")]
            again = await collect_calendars(watches[1:], client=client, force=True)
            assert again.skipped == report.skipped

    asyncio.run(run())
    assert len(calls) == 1
    assert fare_pause.paused() is None
    assert fare_pause.paused(calendar=True) == "calendar-paused"
    future = fare_pause.time() + fare_pause.CALENDAR_HOLD + 1
    monkeypatch.setattr(fare_pause, "time", lambda: future)
    assert fare_pause.paused(calendar=True) is None


def test_provider_limit_also_holds_calendars(monkeypatch):
    fare_pause.record_refusal("rate-limited")
    assert fare_pause.paused(calendar=True) == "provider-paused"
    assert fare_pause.paused() == "provider-paused"
    future = fare_pause.time() + fare_pause.PROVIDER_HOLD + 1
    monkeypatch.setattr(fare_pause, "time", lambda: future)
    assert fare_pause.paused() is None


def test_shared_refusal_backoff_expires_and_grows(monkeypatch):
    now = 1_800_000_000.0
    monkeypatch.setattr(fare_pause, "time", lambda: now)
    for minutes in (10, 20, 40, 60, 60):
        fare_pause.record_refusal("blocked")
        now += minutes * 60 - 1
        assert fare_pause.paused(calendar=True) == "provider-paused"
        now += 1
        assert fare_pause.paused() is None
    fare_pause.record_success()
    fare_pause.record_refusal("blocked")
    now += 600
    assert fare_pause.paused() is None


def test_board_respects_longer_retry_after(monkeypatch, tmp_path):
    now = fare_pause.time()
    monkeypatch.setattr(fare_pause, "time", lambda: now)

    async def run():
        transport = httpx.MockTransport(
            lambda _: httpx.Response(429, headers={"Retry-After": "7200"})
        )
        async with httpx.AsyncClient(transport=transport) as client:
            return await collect(
                board_queries()[:2],
                history=FareHistory(tmp_path / "history"),
                client=client,
                gap_seconds=0,
            )

    report = asyncio.run(run())
    assert len(report.results) == 1
    now += 7199
    assert fare_pause.paused(calendar=True) == "provider-paused"
    now += 1
    assert fare_pause.paused() is None


def test_legacy_timestamp_uses_short_initial_pause(monkeypatch):
    marker = fares_dir() / ".provider-paused"
    marker.parent.mkdir(exist_ok=True, parents=True)
    marker.touch()
    os.utime(marker, (1800000000, 1800000000))
    monkeypatch.setattr(fare_pause, "time", lambda: 1800000599)
    assert fare_pause.paused() == "provider-paused"
    monkeypatch.setattr(fare_pause, "time", lambda: 1800000600)
    assert fare_pause.paused() is None


def test_active_deadline_is_not_cleared_or_shortened_by_another_result(monkeypatch):
    now = fare_pause.time()
    monkeypatch.setattr(fare_pause, "time", lambda: now)
    fare_pause.record_refusal("rate-limited", 7200)
    fare_pause.record_success()
    fare_pause.record_refusal("blocked")
    now += 7199
    assert fare_pause.paused() == "provider-paused"
    now += 1
    assert fare_pause.paused() is None


def test_two_manual_routes_share_one_slot_even_when_each_is_serial(tmp_path):
    active = peak = 0

    async def handler(request):
        nonlocal active, peak
        active += 1
        peak = max(active, peak)
        await asyncio.sleep(0)
        active -= 1
        return httpx.Response(200, html=read_fixture(BOARD))

    async def run():
        slots = asyncio.Semaphore(1)
        budget = daily_budget(ceiling=2, ledger=RequestLedger(tmp_path / "spend"))
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await asyncio.gather(
                *(
                    collect(
                        [query],
                        client=client,
                        history=FareHistory(tmp_path / "history"),
                        request_slots=slots,
                        budget=budget,
                        gap_seconds=0,
                    )
                    for query in board_queries()[:2]
                )
            )

    reports = asyncio.run(run())
    assert [r.collected for r in reports] == [1, 1]
    assert peak == 1
