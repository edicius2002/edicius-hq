import asyncio
from datetime import UTC, datetime

import httpx
import pytest
from conftest import BOARD, board_queries, read_fixture

from app.services.fare_budget import RequestLedger, daily_budget
from app.services.fare_collector import DeadlinePacer, collect
from app.services.fare_history import FareHistory


@pytest.mark.parametrize("concurrency", [1, 2])
def test_google_verification_slows_next_board_without_retry(tmp_path, concurrency):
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
    assert [r.error_code for r in report.results] == ["blocked", None, None]
    assert "private" not in report.results[0].error_message
    assert len(starts) == 3
    assert starts[1] >= 3
    assert starts[2] == pytest.approx(starts[1] + 0.1)
