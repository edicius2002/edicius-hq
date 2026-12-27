import asyncio
import json
from datetime import UTC, datetime

import httpx
import pytest
from conftest import BOARD, board_queries, read_fixture, read_payload

from app.adapters.fares import google_flights
from app.adapters.fares.models import FareError
from app.services.fare_budget import RequestLedger, daily_budget
from app.services.fare_collector import DeadlinePacer, collect
from app.services.fare_history import FareHistory
from app.services.fare_passes import PassTally


def page(data):
    return '<script class="ds:1">f({data:' + json.dumps(data) + ",sideChannel:{}})</script>"


HEADER = [None, None, 0, "request"]
SHORT = [HEADER, [[8] + [None] * 8]]
LONG = [HEADER, [[18] + [None] * 18, [8] + [None] * 8, [9] + [None] * 9]]


@pytest.mark.parametrize("concurrency", [1, 2])
@pytest.mark.parametrize(
    "first,second,budget,expected",
    [
        (SHORT, "board", 2, None),
        (LONG, SHORT, 2, "incomplete-board"),
        (SHORT, [None] * 4, 2, "confirmation-unavailable"),
        (SHORT, "board", 1, "incomplete-board"),
        ([HEADER, [[8]]], "board", 2, "parse-drift"),
    ],
)
def test_only_retry_recognized_incomplete_boards_once(
    tmp_path, concurrency, first, second, budget, expected
):
    now = 0.0
    starts = []
    history = FareHistory(tmp_path / "history")
    allowance = daily_budget(
        ceiling=budget,
        ledger=RequestLedger(tmp_path / "spend"),
        now=datetime(2026, 8, 21, tzinfo=UTC),
    )

    async def sleep(delay):
        nonlocal now
        now += delay

    def handler(request):
        starts.append(now)
        data = first if len(starts) == 1 else second
        return httpx.Response(200, html=read_fixture(BOARD) if data == "board" else page(data))

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await collect(
                board_queries()[:1],
                history=history,
                client=client,
                gap_seconds=0.05,
                pacer=DeadlinePacer(clock=lambda: now, sleep=sleep),
                budget=allowance,
                max_in_flight=concurrency,
            )

    report = asyncio.run(run())
    assert report.results[0].error_code == expected
    assert report.no_offers == 0
    attempts = 1 if expected == "parse-drift" else budget
    assert len(starts) == allowance.spent() == attempts
    tally = PassTally()
    tally.boards(report)
    assert tally.due == 1
    assert tally.cloud_records()["seen"] == 1
    assert tally.sent == allowance.spent()
    if attempts == 2:
        assert starts[1] >= 1.0
    assert len(history.read("LIM", "SCL")) == int(expected is None)


def test_second_unpriced_marker_preserves_the_itinerary_without_inventing_a_price():
    payload = read_payload("google_flights_all_unpriced_payload.json")
    row = payload[3][0][0]
    row[9] = [[2]]
    (offer,) = google_flights.parse_payload(payload, "USD")
    assert offer.price is None
    row[9] = [[3]]
    with pytest.raises(FareError) as exc:
        google_flights.parse_payload(payload, "USD")
    assert exc.value.code == "parse-drift"


def test_repeated_incomplete_boards_stop_spending_and_defer_the_rest(tmp_path):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, html=page(SHORT))

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await collect(
                board_queries()[:8],
                history=FareHistory(tmp_path / "history"),
                client=client,
                gap_seconds=0,
            )

    report = asyncio.run(run())
    assert len(calls) == 4  # only the first incomplete departure gets a second look
    assert [r.error_code for r in report.results] == ["incomplete-board"] * 3
    assert [reason for _, reason in report.skipped] == ["provider-paused"] * 5
    tally = PassTally()
    tally.boards(report)
    assert (tally.sent, tally.failed, tally.deferred) == (4, 3, 5)


@pytest.mark.parametrize("html", [page(SHORT), "<html>private contents</html>"])
def test_bad_board_keeps_only_anonymous_structure(tmp_path, monkeypatch, html):
    from app.adapters.fares import drift_samples

    monkeypatch.setattr(drift_samples, "local_data_dir", lambda: tmp_path)

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _: httpx.Response(200, html=html))
        ) as client:
            await google_flights.fetch_search(client, board_queries()[0])

    with pytest.raises(FareError):
        asyncio.run(run())
    (sample,) = (tmp_path / "fares-diagnostics").glob("*.json")
    data = json.loads(sample.read_text())
    assert set(data) == {"code", "status", "bytes", "script_count", "payload_items"}
    assert data["code"] in {"incomplete-board", "missing-board-data"}
    assert data["bytes"] == len(html)
    assert (
        "LIM" not in sample.name
        and "private" not in sample.read_text()
        and "request" not in sample.read_text()
    )
