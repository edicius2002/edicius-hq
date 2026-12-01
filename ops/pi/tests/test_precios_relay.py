import asyncio
from collections import deque
import importlib.util
import json
from pathlib import Path

import httpx
import pytest


PATH = Path(__file__).resolve().parents[1] / "precios-relay-worker.py"
SPEC = importlib.util.spec_from_file_location("precios_relay_worker", PATH)
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)


@pytest.mark.parametrize("path", [
    "https://other.invalid/api/deals", "//other.invalid/api/deals",
    "/api/offer/8/../events", "/api/%72esumen", "/api/deals#fragment",
    "/api/hq-ui/app.js?x", "/api/hq-ui/other.js", "/api/hq-ui/../search",
    "/api/unknown", "/api/search?x=\r\nheader", "/api/offers/8",
])
def test_rejects_paths_outside_catalog(path):
    assert not worker.allowed(path)


@pytest.mark.parametrize("name", ["index.html", "app.css", "app.js"])
def test_private_ui_asset_json(name):
    async def run():
        path = f"/api/hq-ui/{name}"

        def receive(request):
            assert str(request.url) == worker.ORIGIN + path
            return httpx.Response(200, json={"content": "private asset fixture"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(receive)) as client:
            status, body = await worker.fetch(client, path)
        assert status == 200 and json.loads(body) == {"content": "private asset fixture"}

    asyncio.run(run())


def test_fetch_forwards_query_and_json_error_status():
    async def run():
        def receive(request):
            assert request.method == "GET"
            assert str(request.url) == "http://127.0.0.1:8086/api/offer/93/eventos?limit=4"
            return httpx.Response(404, json={"detail": "missing"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(receive)) as client:
            status, body = await worker.fetch(client, "/api/offer/93/eventos?limit=4")
        assert (status, json.loads(body)) == (404, {"detail": "missing"})
    asyncio.run(run())


@pytest.mark.parametrize("response", [
    httpx.Response(302, headers={"location": "https://other.invalid"}),
    httpx.Response(200, headers={"content-type": "text/html"}, text="{}"),
    httpx.Response(200, headers={"content-type": "application/json"}, text="not JSON"),
    httpx.Response(200, headers={"content-type": "application/json"}, text="NaN"),
    httpx.Response(200, json="a" * worker.MAX_BODY),
])
def test_fetch_rejects_invalid_catalog_response(response):
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: response)) as client:
            status, body = await worker.fetch(client, "/api/search")
        assert status == 502
        assert json.loads(body)["error"]
    asyncio.run(run())


def test_fetch_times_out(monkeypatch):
    async def run():
        async def slow(request):
            await asyncio.sleep(10)

        monkeypatch.setattr(worker, "READ_TIMEOUT", 0.01)
        async with httpx.AsyncClient(transport=httpx.MockTransport(slow)) as client:
            status, _ = await worker.fetch(client, "/api/search")
        assert status == 504
    asyncio.run(run())


def test_drain_limits_concurrency_and_recovers_missed_notifications(monkeypatch):
    async def run():
        queue = deque(range(9))
        done = set()
        all_done = asyncio.Event()
        running = peak = 0

        class DB:
            async def execute(self, sql, args=None):
                if args is None:
                    assert sql == "SELECT request_id, request_path FROM precios_relay.claim()"
                    return self
                assert "precios_relay.finish" in sql
                job_id, status, body = args
                assert status == 200 and json.loads(body) == {}
                done.add(job_id)
                if len(done) in (9, 10):
                    all_done.set()

            async def fetchone(self):
                if queue:
                    return queue.popleft(), "/api/resumen"
                return None

        async def slow(request):
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0.01)
            running -= 1
            return httpx.Response(200, json={})

        monkeypatch.setattr(worker, "POLL_SECONDS", 0.05)
        async with httpx.AsyncClient(transport=httpx.MockTransport(slow)) as client:
            async with asyncio.TaskGroup() as group:
                drain = group.create_task(worker.drain(DB(), client, asyncio.Event(), group))
                await asyncio.wait_for(all_done.wait(), 2)
                all_done.clear()
                await asyncio.sleep(0.01)
                queue.append(9)
                await asyncio.wait_for(all_done.wait(), 2)
                drain.cancel()
        assert done == set(range(10))
        assert peak == worker.CONCURRENCY
    asyncio.run(run())

def test_worker_traces_relay_id_http_and_finish_without_query_or_product_id(caplog):
    class DB:
        async def execute(self, sql, params):
            assert params == ("test-id", 504, '{"error":"catalog timed out"}')

    async def run():
        def timeout(_request):
            raise httpx.ReadTimeout("private request")

        async with httpx.AsyncClient(transport=httpx.MockTransport(timeout)) as client:
            await worker.finish_job(DB(), client, "test-id", "/api/offer/123/eventos?q=secret")

    asyncio.run(run())
    events = [json.loads(record.message) for record in caplog.records if record.name == "precios_relay"]
    assert [event["stage"] for event in events] == ["claimed", "http_timeout", "http_done", "finish_returned"]
    assert all(event["id"] == "test-id" and event["route"] == "/api/offer/:id/eventos" for event in events)
    assert events[2]["status"] == 504 and events[2]["http_ms"] >= 0
    assert events[3]["finish_ms"] >= 0
    assert all(token not in str(events) for token in ["secret", "123", "private request", "catalog timed out"])
