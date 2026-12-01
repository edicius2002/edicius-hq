"""Serve queued HQ catalog reads from the Pi's loopback FastAPI service."""

import asyncio
import json
import logging
import os
import re
import time

import httpx
import psycopg


LOG = logging.getLogger("precios_relay")
LOG.setLevel(logging.INFO)

ORIGIN = "http://127.0.0.1:8086"
MAX_BODY = 2 * 1024 * 1024
CONCURRENCY = 4
POLL_SECONDS = 15
READ_TIMEOUT = 20
ROUTES = frozenset(
    {
        "/api/bloques",
        "/api/categories",
        "/api/deals",
        "/api/inicio",
        "/api/inicio/rapido",
        "/api/inicio/totales",
        "/api/multitienda",
        "/api/multitienda/detalle",
        "/api/multitienda/mapa",
        "/api/offers/puntos",
        "/api/resumen",
        "/api/rubros",
        "/api/search",
        "/api/stores",
    }
)
OFFER_ROUTE = re.compile(r"/api/offer/[0-9]+(?:/eventos)?")
UI_ASSETS = frozenset({"/api/hq-ui/index.html", "/api/hq-ui/app.css", "/api/hq-ui/app.js"})


def allowed(path):
    if not isinstance(path, str) or re.search(r"[\x00-\x20\x7f#\\]", path):
        return False
    route = path.partition("?")[0]
    return path in UI_ASSETS or route in ROUTES or OFFER_ROUTE.fullmatch(route) is not None


def reject_constant(token):
    raise ValueError(token)


def log_request(request_id, path, stage, **fields):
    route = path.partition("?")[0] if allowed(path) else "invalid"
    route = re.sub(r"^/api/offer/[0-9]+", "/api/offer/:id", route)
    LOG.info(json.dumps({"event": "precios_worker", "id": str(request_id),
                         "route": route, "stage": stage, **fields}))


async def fetch(client, path, request_id=None):
    if not allowed(path):
        return 400, '{"error":"invalid catalog path"}'
    try:
        async with asyncio.timeout(READ_TIMEOUT):
            async with client.stream("GET", ORIGIN + path) as response:
                media = response.headers.get("content-type", "").split(";")[0].strip().lower()
                if not 200 <= response.status_code < 600 or response.is_redirect:
                    return 502, '{"error":"unexpected catalog status"}'
                encoding = response.headers.get("content-encoding", "identity").lower()
                if media != "application/json" or encoding != "identity":
                    return 502, '{"error":"unexpected catalog content type or encoding"}'
                body = bytearray()
                async for chunk in response.aiter_bytes(chunk_size=65536):
                    if len(body) + len(chunk) > MAX_BODY:
                        return 502, '{"error":"catalog response too large"}'
                    body.extend(chunk)
                text = body.decode("utf-8")
                json.loads(text, parse_constant=reject_constant)
                return response.status_code, text
    except (TimeoutError, httpx.TimeoutException):
        if request_id is not None:
            log_request(request_id, path, "http_timeout")
        return 504, '{"error":"catalog timed out"}'
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, RecursionError):
        return 502, '{"error":"catalog unavailable or invalid response"}'


async def finish_job(db, client, request_id, path):
    log_request(request_id, path, "claimed")
    start = time.monotonic()
    status, body = await fetch(client, path, request_id)
    log_request(request_id, path, "http_done", status=status,
                http_ms=round((time.monotonic() - start) * 1000))
    start = time.monotonic()
    try:
        await db.execute(
            "SELECT precios_relay.finish(%s::uuid, %s, %s)", (request_id, status, body)
        )
    except (psycopg.Error, asyncio.CancelledError):
        log_request(request_id, path, "finish_interrupted")
        raise
    # The existing SQL function returns void, including when the request has expired.
    log_request(request_id, path, "finish_returned",
                finish_ms=round((time.monotonic() - start) * 1000))


async def listen(db, wake):
    async for _ in db.notifies():
        wake.set()
    raise ConnectionError("notification stream closed")


async def drain(db, client, wake, tasks):
    active = set()

    def finished(task):
        active.discard(task)
        wake.set()

    while True:
        wake.clear()
        while len(active) < CONCURRENCY:
            cursor = await db.execute(
                "SELECT request_id, request_path FROM precios_relay.claim()"
            )
            job = await cursor.fetchone()
            if job is None:
                break
            task = tasks.create_task(finish_job(db, client, *job))
            active.add(task)
            task.add_done_callback(finished)
        try:
            await asyncio.wait_for(wake.wait(), timeout=POLL_SECONDS)
        except TimeoutError:
            pass  # Recover a missed notification or an expired claim.


async def serve(dsn, client):
    options = {
        "autocommit": True,
        "connect_timeout": 8,
        "application_name": "precios-relay",
        "keepalives_idle": 30,
        "keepalives_interval": 5,
        "keepalives_count": 3,
        "tcp_user_timeout": 20000,
    }
    async with await psycopg.AsyncConnection.connect(dsn, **options) as listener:
        await listener.execute("LISTEN precios_hq_requests")
        async with await psycopg.AsyncConnection.connect(dsn, **options) as db:
            LOG.info('{"event":"precios_worker","stage":"listener_ready"}')
            wake = asyncio.Event()
            async with asyncio.TaskGroup() as tasks:
                tasks.create_task(listen(listener, wake))
                await drain(db, client, wake, tasks)


async def main():
    dsn = os.environ["PRECIOS_RELAY_DATABASE_URL"]
    delay = 1
    async with httpx.AsyncClient(
        trust_env=False, follow_redirects=False,
        headers={"Accept": "application/json", "Accept-Encoding": "identity"},
        timeout=READ_TIMEOUT,
    ) as client:
        while True:
            start = time.monotonic()
            try:
                await serve(dsn, client)
            except (psycopg.Error, OSError, ExceptionGroup) as exc:
                if time.monotonic() - start >= 60:
                    delay = 1
                logging.warning("Relay disconnected (%s), retrying in %ss", type(exc).__name__, delay)
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30)


if __name__ == "__main__":
    logging.basicConfig(level=logging.WARNING, format="%(message)s")
    asyncio.run(main())
