import asyncio
from datetime import UTC, datetime

import httpx
import pytest
from conftest import BOARD, board_queries, read_fixture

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
