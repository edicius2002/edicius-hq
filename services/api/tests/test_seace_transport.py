"""Exercise the vendored prod6 transport without contacting SEACE."""

import asyncio
import importlib.util
import json
import logging
import time
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from itertools import pairwise
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

DETAIL_PAYLOAD = {"uitContratoCompletoProjection": {"idContrato": 111}}


@pytest.fixture
def server(monkeypatch, tmp_path):
    monkeypatch.setenv("SEACE_UPDATE_CHECK", "0")
    monkeypatch.setenv("SEACE_STATE_DIR", str(tmp_path))
    monkeypatch.delenv("SEACE_PROD6_MAX_CONCURRENCY", raising=False)
    monkeypatch.delenv("SEACE_PROD6_MIN_INTERVAL_SECONDS", raising=False)
    path = Path(__file__).resolve().parents[2] / "seace/vendor/seace_mcp/server.py"
    spec = importlib.util.spec_from_file_location("seace_transport_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "PROD6_MIN_INTERVAL_SECONDS", 0, raising=False)
    return module


def test_continuation_keeps_active_view_after_landing_cache_expires(server, monkeypatch):
    session = server.Sesion()
    session.html_ts = 0
    session.html = "old landing"
    session.tab = "procesos"
    session.tabla = "results"
    session.campos = {"anio": "2026", "departamento": "AREQUIPA"}
    session.vs = "active"

    async def landing(*args):
        pytest.fail("a new landing page would discard the current JSF view")

    async def page(table, first):
        assert (session.vs, table, first) == ("active", "results", 120)
        return [["row"]], ""

    monkeypatch.setattr(session, "_get", landing)
    monkeypatch.setattr(session, "paginar", page)
    monkeypatch.setattr(server, "mapear_fila", lambda _tab, _row, index: {"index": index})

    async def run():
        try:
            rows, _ = await session.buscar_tab("procesos", session.campos, 9, 1)
            assert rows == [{"index": 120}]
        finally:
            await session.close()

    asyncio.run(run())


def test_public_search_spaces_requests_without_delaying_slow_calls(server, monkeypatch):
    session = server.Sesion()
    waits = []

    async def sleep(seconds):
        waits.append(seconds)

    async def run():
        try:
            with monkeypatch.context() as patch:
                patch.setattr(server.asyncio, "sleep", sleep)
                clock = iter([10.0, 10.25, 11.0, 13.0, 13.0])
                patch.setattr(server, "time", type("Clock", (), {"monotonic": clock.__next__}))
                for _ in range(3):
                    await session.client.event_hooks["request"][0](
                        httpx.Request("GET", "https://example.org")
                    )
        finally:
            await session.close()

    asyncio.run(run())
    assert waits == [0.75]


@pytest.mark.parametrize("status", [403, 429, 503])
def test_process_pagination_does_not_restart_search_after_http_rejection(
    server, monkeypatch, status
):
    session = server.Sesion()
    session.tab = "procesos"
    session.campos = {"anio": "2026"}
    session.tabla = "test"
    calls = []

    async def current(*args):
        return session

    async def opened():
        return ""

    async def rejected(*args, **kwargs):
        calls.append("post")
        return httpx.Response(status, headers={"Retry-After": "2700"})

    monkeypatch.setattr(server, "obtener_sesion", current)
    monkeypatch.setattr(session, "abrir", opened)
    monkeypatch.setattr(session, "post", rejected)

    async def search():
        try:
            return await server._tool_buscar("procesos", None, 9, 8, {"anio": "2026"})
        finally:
            await session.close()

    result = asyncio.run(search())
    assert calls == ["post"]
    assert result["ok"] is False
    assert result["status"] == status
    assert result["retry_after"] == 2700


def test_process_batch_stops_at_first_denied_navigation(server, monkeypatch):
    session = server.Sesion()
    session.tab = "procesos"
    session.links = [{}]
    session.total = 3
    calls = []

    async def page(*args):
        return [["row"]], "page"

    async def post(*args, **kwargs):
        calls.append("post")
        return httpx.Response(403, headers={"Retry-After": "123"})

    monkeypatch.setattr(session, "paginar", page)
    monkeypatch.setattr(session, "post", post)
    monkeypatch.setattr(server, "links_ficha", lambda _: [{"btn": "x", "parametros": {}}] * 3)

    async def batch():
        try:
            return await session.fichas_batch([0, 1, 2], "completa")
        finally:
            await session.close()

    good, missing = asyncio.run(batch())
    assert not good and calls == ["post"]
    assert missing[0]["index"] == 0
    assert missing[0]["status"] == 403
    assert missing[0]["retry_after"] == 123


def test_403_cooldown_skips_queued_requests_and_survives_restart(server, monkeypatch):
    calls = []

    async def handler(request):
        calls.append(request)
        return httpx.Response(403 if len(calls) == 1 else 200, json={})

    async def run(module):
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            with pytest.raises(module.Prod6Error) as caught:
                await module.api6_json(client, "buscadorpublico", "/contrataciones/buscador")
            return caught.value

    first = asyncio.run(run(server))
    assert first.kind == "forbidden"
    assert first.retry_after >= 890
    second = asyncio.run(run(server))
    assert second.kind == "cooldown"
    assert len(calls) == 1

    path = Path(server.__file__)
    spec = importlib.util.spec_from_file_location("seace_transport_restarted", path)
    restarted = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(restarted)
    assert asyncio.run(run(restarted)).kind == "cooldown"
    assert len(calls) == 1
    server.PROD6_COOLDOWN_PATH.write_text(str(time.time() - 1), encoding="ascii")

    async def resume():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await restarted.api6_json(client, "buscadorpublico", "/contrataciones/buscador")

    assert asyncio.run(resume()) == {}
    assert len(calls) == 2


def mock_clients(monkeypatch, server, handler):
    original = httpx.AsyncClient
    monkeypatch.setattr(
        server.httpx,
        "AsyncClient",
        lambda **kwargs: original(transport=httpx.MockTransport(handler), **kwargs),
    )


def test_prod6_request_starts_are_spaced_across_concurrent_callers(server, monkeypatch):
    monkeypatch.setattr(server, "PROD6_MIN_INTERVAL_SECONDS", 0.025, raising=False)
    started = []
    active = peak = 0

    async def handler(request):
        nonlocal active, peak
        started.append(time.monotonic())
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.06)
        active -= 1
        if "/archivo/" in request.url.path:
            return httpx.Response(200, json=[])
        if "/listar-completo" in request.url.path:
            return httpx.Response(200, json=DETAIL_PAYLOAD)
        return httpx.Response(200, json={"data": []})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await asyncio.gather(
                server.api6_json(client, "buscadorpublico", "/contrataciones/buscador"),
                server.api6_json(
                    client,
                    "buscadorpublico",
                    "/contrataciones/listar-completo",
                    {"id_contrato": "111"},
                ),
                server.api6_json(
                    client, "archivo", "/archivos-publico/listar-archivos-contrato/111/1"
                ),
                server.api6_json(client, "buscadorpublico", "/contrataciones/buscador"),
                server.api6_json(
                    client,
                    "buscadorpublico",
                    "/contrataciones/listar-completo",
                    {"id_contrato": "222"},
                ),
            )

    assert len(asyncio.run(run())) == 5
    assert min(right - left for left, right in pairwise(started)) >= 0.02
    assert peak > 1


@pytest.mark.parametrize("limit", [None, 2])
def test_shared_limit_covers_batches_search_and_later_calls(server, monkeypatch, limit):
    if limit is not None:
        monkeypatch.setattr(server, "PROD6_MAX_CONCURRENCY", limit)
    active = peak = 0

    async def handler(request):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.005)
        active -= 1
        payload = [] if "/archivo/" in request.url.path else DETAIL_PAYLOAD
        return httpx.Response(200, json=payload)

    mock_clients(monkeypatch, server, handler)

    async def run():
        for _ in range(2):
            results = await asyncio.gather(
                server.detalles_convocatorias_menores([str(i) for i in range(10)]),
                server.detalles_convocatorias_menores([str(i) for i in range(10, 20)]),
                server.buscar_convocatorias_menores("2026"),
            )
            assert all(result["ok"] for result in results)
            assert not results[0]["faltas"]
            assert not results[1]["faltas"]

    asyncio.run(run())
    assert peak == (limit or 5)


@pytest.mark.parametrize("phase", ["detail", "files"])
def test_forbidden_is_not_retried_and_preserves_id_and_phase(server, monkeypatch, caplog, phase):
    calls = []
    secret = "credential-secret-private-body"
    identifier = "87654321987654"

    async def handler(request):
        calls.append(request)
        failing = (phase == "detail") or "/archivo/" in request.url.path
        return (
            httpx.Response(403, text=secret)
            if failing
            else httpx.Response(200, json=DETAIL_PAYLOAD)
        )

    mock_clients(monkeypatch, server, handler)
    with caplog.at_level(logging.INFO):
        result = asyncio.run(server.detalles_convocatorias_menores([identifier]))
    missing = result["faltas"][0]
    assert missing["id"] == identifier
    assert missing["fase"] == phase
    assert missing["status"] == 403
    assert missing["tipo"] == "forbidden"
    assert missing["intentos"] == 1
    assert len(calls) == (1 if phase == "detail" else 2)
    assert secret not in json.dumps(result)
    assert identifier not in caplog.text
    assert secret not in caplog.text
    events = [json.loads(r.message) for r in caplog.records if r.name == "seace.prod6"]
    event = events[-1]
    assert event["phase"] == phase
    assert event["status"] == 403
    assert event["attempt"] == 1
    assert event["in_flight"] == 1
    assert event["latency_ms"] >= 0
    if phase == "files":
        assert event["endpoint"].endswith("/{id}/1")


@pytest.mark.parametrize(
    "failure,kind,status",
    [
        (429, "rate_limited", 429),
        (503, "server_error", 503),
        (501, "server_error", 501),
        ("timeout", "timeout", None),
        ("network", "network_error", None),
        ("invalid", "invalid_json", 200),
    ],
)
def test_errors_are_bounded_classified_and_sanitized(
    server, monkeypatch, caplog, failure, kind, status
):
    calls, delays = [], []
    secret = "SECRET-query-cookie-authorization-body"

    async def handler(request):
        calls.append(request)
        if failure == "timeout":
            raise httpx.ReadTimeout(secret + str(request.url), request=request)
        if failure == "network":
            raise httpx.ConnectError(secret + str(request.url), request=request)
        if failure == "invalid":
            return httpx.Response(200, text=secret)
        return httpx.Response(failure, text=secret, headers={"Retry-After": "2"})

    async def sleep(delay):
        delays.append(delay)

    monkeypatch.setattr(server.asyncio, "sleep", sleep)

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler),
            headers={
                "Authorization": secret,
                "Cookie": secret,
            },
        ) as client:
            with pytest.raises(RuntimeError) as caught:
                await server.api6_json(
                    client,
                    "buscadorpublico",
                    "/contrataciones/listar-completo",
                    {"id_contrato": "12345678987654", "secret": secret},
                )
            return caught.value

    with caplog.at_level(logging.INFO):
        error = asyncio.run(run())
    expected_attempts = 1 if failure == "invalid" else 3
    assert len(calls) == expected_attempts
    assert error.kind == kind
    assert error.status == status
    assert error.attempts == expected_attempts
    assert secret not in str(error) + caplog.text
    assert "12345678987654" not in caplog.text
    expected_delays = [2.0, 2.0] if isinstance(failure, int) else [0.5, 1.0]
    assert delays == ([] if failure == "invalid" else expected_delays)
    events = [json.loads(r.message) for r in caplog.records if r.name == "seace.prod6"]
    assert [event["attempt"] for event in events] == list(range(1, expected_attempts + 1))
    assert all(event["outcome"] == kind for event in events)


def test_cancelled_request_releases_shared_capacity(server, monkeypatch):
    monkeypatch.setattr(server, "PROD6_MAX_CONCURRENCY", 1)

    async def run():
        entered = asyncio.Event()

        async def handler(request):
            if request.url.params.get("cancel"):
                entered.set()
                await asyncio.Event().wait()
            return httpx.Response(200, json={})

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            task = asyncio.create_task(
                server.api6_json(
                    client, "buscadorpublico", "/contrataciones/buscador", {"cancel": "1"}
                )
            )
            await entered.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert (
                await asyncio.wait_for(
                    server.api6_json(client, "buscadorpublico", "/contrataciones/buscador"),
                    timeout=1,
                )
                == {}
            )

    asyncio.run(run())


def test_file_failure_keeps_completed_detail_and_cools_queued_ids(server, monkeypatch):
    async def handler(request):
        if "/archivo/" in request.url.path:
            if "/111/" in request.url.path:
                return httpx.Response(403, text="private backend message")
            return httpx.Response(200, json=[])
        return httpx.Response(
            200,
            json={
                "uitContratoCompletoProjection": {"nombre": "Public notice"},
                "uitContratoItemProjectionList": [{"descripcionItem": "Item"}],
            },
        )

    mock_clients(monkeypatch, server, handler)
    result = asyncio.run(server.detalles_convocatorias_menores(["111", "222"]))
    partial = result["detalles"]["111"]
    assert partial["items"] == [{"descripcionItem": "Item"}]
    assert partial["cabecera"] == {"nombre": "Public notice"}
    assert partial["fases_completadas"] == ["detail"]
    assert "documentos" not in partial
    assert "222" not in result["detalles"]
    assert [(f["id"], f["fase"]) for f in result["faltas"]] == [("111", "files"), ("222", "detail")]


@pytest.mark.parametrize("phase", ["detail", "files"])
def test_can_request_only_pending_phase(server, monkeypatch, phase):
    paths = []

    async def handler(request):
        paths.append(request.url.path)
        return httpx.Response(200, json=[] if phase == "files" else DETAIL_PAYLOAD)

    mock_clients(monkeypatch, server, handler)
    result = asyncio.run(server.detalles_convocatorias_menores(["111"], fase=phase))
    assert not result["faltas"]
    assert len(paths) == 1
    assert ("/archivo/" in paths[0]) == (phase == "files")
    detail = result["detalles"]["111"]
    assert detail["fases_completadas"] == [phase]
    assert ("items" in detail) == (phase == "detail")
    assert ("documentos" in detail) == (phase == "files")


@pytest.mark.parametrize(
    "phase,payload",
    [
        ("detail", []),
        ("detail", {}),
        ("detail", {"message": "No result"}),
        ("detail", {"uitContratoCompletoProjection": None}),
        ("detail", {"uitContratoCompletoProjection": {}}),
        ("detail", {"uitContratoItemProjectionList": [{"descripcionItem": "Item"}]}),
        ("files", {}),
        ("files", [None]),
        ("detail", {"uitContratoItemProjectionList": {"invalid": "shape"}}),
        ("detail", {"uitContratoCompletoProjection": "invalid"}),
        ("detail", {**DETAIL_PAYLOAD, "uitContratoItemProjectionList": [None]}),
        ("detail", {**DETAIL_PAYLOAD, "uitContratoEtapaProjectionList": ["invalid"]}),
    ],
)
def test_invalid_payload_cannot_mark_phase_complete(server, monkeypatch, phase, payload):
    paths = []

    async def handler(request):
        paths.append(request.url.path)
        return httpx.Response(200, json=payload)

    mock_clients(monkeypatch, server, handler)
    result = asyncio.run(
        server.detalles_convocatorias_menores(["111"], fase="all" if phase == "detail" else phase)
    )
    assert result["detalles"] == {}
    assert result["faltas"][0]["fase"] == phase
    assert result["faltas"][0]["tipo"] == "invalid_payload"
    assert result["faltas"][0]["status"] == 200
    assert result["faltas"][0]["intentos"] == 1
    assert len(paths) == 1


@pytest.mark.parametrize(
    "lists",
    [
        {},
        {"uitContratoItemProjectionList": []},
        {
            "uitContratoItemProjectionList": None,
            "uitContratoEtapaProjectionList": [],
        },
    ],
)
def test_detail_header_with_empty_or_absent_lists_is_complete(server, monkeypatch, lists):
    async def handler(request):
        return httpx.Response(200, json={**DETAIL_PAYLOAD, **lists})

    mock_clients(monkeypatch, server, handler)
    result = asyncio.run(server.detalles_convocatorias_menores(["111"], fase="detail"))
    assert result["faltas"] == []
    assert result["detalles"]["111"] == {
        "id": "111",
        "fases_completadas": ["detail"],
        "cabecera": DETAIL_PAYLOAD["uitContratoCompletoProjection"],
        "items": [],
        "etapas": [],
    }


@pytest.mark.parametrize("status", [429, 503])
@pytest.mark.parametrize("phase", ["detail", "files"])
@pytest.mark.parametrize("header_kind", ["seconds", "http_date"])
@pytest.mark.parametrize("seconds", [3, 3600])
def test_long_retry_after_returns_pending_phase_without_sleep_or_early_retry(
    server, monkeypatch, status, phase, header_kind, seconds
):
    now = datetime(2026, 10, 23, 12, tzinfo=UTC)
    monkeypatch.setattr(server, "datetime", SimpleNamespace(now=lambda tz: now))
    header = (
        str(seconds)
        if header_kind == "seconds"
        else format_datetime(now + timedelta(seconds=seconds), usegmt=True)
    )
    paths, delays = [], []

    async def handler(request):
        paths.append(request.url.path)
        if phase == "files" and "/archivo/" not in request.url.path:
            return httpx.Response(200, json=DETAIL_PAYLOAD)
        return httpx.Response(status, headers={"Retry-After": header})

    async def sleep(delay):
        delays.append(delay)

    monkeypatch.setattr(server.asyncio, "sleep", sleep)
    mock_clients(monkeypatch, server, handler)
    result = asyncio.run(server.detalles_convocatorias_menores(["111"]))
    assert delays == []
    assert len(paths) == (1 if phase == "detail" else 2)
    assert len(result["faltas"]) == 1
    assert result["faltas"][0] == {
        "id": "111",
        "fase": phase,
        "status": status,
        "intentos": 1,
        "tipo": "rate_limited" if status == 429 else "server_error",
        "retry_after_seconds": seconds,
        "error": f"API de convocatorias menores: {phase} "
        f"{'rate_limited' if status == 429 else 'server_error'} (HTTP {status}, intentos 1)",
    }
    if phase == "detail":
        assert result["detalles"] == {}
    else:
        assert result["detalles"]["111"]["fases_completadas"] == ["detail"]
        assert "documentos" not in result["detalles"]["111"]


def test_retry_after_http_date_and_invalid_header(server, monkeypatch, caplog):
    delays = []
    headers = iter(
        [
            format_datetime(datetime.now(UTC) + timedelta(seconds=2)),
            "SECRET-malformed-header",
        ]
    )

    async def handler(request):
        try:
            header = next(headers)
        except StopIteration:
            return httpx.Response(200, json={})
        return httpx.Response(429, headers={"Retry-After": header})

    async def sleep(delay):
        delays.append(delay)

    monkeypatch.setattr(server.asyncio, "sleep", sleep)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await server.api6_json(client, "buscadorpublico", "/contrataciones/buscador")

    with caplog.at_level(logging.INFO):
        assert asyncio.run(run()) == {}
    assert 0.5 <= delays[0] <= 2
    assert delays[1] == 1.0
    assert "SECRET" not in caplog.text


@pytest.mark.parametrize("value", ["0", "-1", "invalid"])
def test_invalid_limit_fails_at_startup(server, monkeypatch, value):
    monkeypatch.setenv("SEACE_PROD6_MAX_CONCURRENCY", value)
    with pytest.raises(ValueError):
        server.__spec__.loader.exec_module(server)


@pytest.mark.parametrize("value", ["-1", "nan", "inf", "invalid"])
def test_invalid_prod6_interval_fails_at_startup(server, monkeypatch, value):
    monkeypatch.setenv("SEACE_PROD6_MIN_INTERVAL_SECONDS", value)
    with pytest.raises(ValueError):
        server.__spec__.loader.exec_module(server)


def test_prod6_interval_is_loaded_from_environment(server, monkeypatch):
    monkeypatch.setenv("SEACE_PROD6_MIN_INTERVAL_SECONDS", "0.125")
    server.__spec__.loader.exec_module(server)
    assert server.PROD6_MIN_INTERVAL_SECONDS == 0.125


def test_limit_is_loaded_from_environment(server, monkeypatch):
    monkeypatch.setenv("SEACE_PROD6_MAX_CONCURRENCY", "1")
    server.__spec__.loader.exec_module(server)
    active = peak = 0

    async def handler(request):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        await asyncio.sleep(0.005)
        active -= 1
        return httpx.Response(200, json={})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            await asyncio.gather(
                *(
                    server.api6_json(client, "buscadorpublico", "/contrataciones/buscador")
                    for _ in range(4)
                )
            )

    asyncio.run(run())
    assert peak == 1


def test_success_logs_allowlisted_fields_and_same_opaque_id_across_phases(
    server, monkeypatch, caplog
):
    identifier, secret = "87654321987654", "SECRET-success-body"

    async def handler(request):
        return httpx.Response(
            200,
            json=[]
            if "/archivo/" in request.url.path
            else {
                "uitContratoCompletoProjection": {"publicText": secret},
            },
            headers={"Set-Cookie": secret, "Authorization": secret},
        )

    mock_clients(monkeypatch, server, handler)
    with caplog.at_level(logging.INFO):
        result = asyncio.run(server.detalles_convocatorias_menores([identifier]))
    assert not result["faltas"]
    events = [json.loads(r.message) for r in caplog.records if r.name == "seace.prod6"]
    assert len(events) == 2
    assert events[0]["id_ref"] == events[1]["id_ref"]
    assert len(events[0]["id_ref"]) == 16
    assert all(event["outcome"] == "success" and event["status"] == 200 for event in events)
    assert secret not in caplog.text
    assert identifier not in caplog.text


def test_retry_backoff_releases_global_capacity(server, monkeypatch):
    monkeypatch.setattr(server, "PROD6_MAX_CONCURRENCY", 1)

    async def run():
        backoff, release = asyncio.Event(), asyncio.Event()
        calls = 0

        async def sleep(delay):
            backoff.set()
            await release.wait()

        async def handler(request):
            nonlocal calls
            calls += 1
            return httpx.Response(503) if calls == 1 else httpx.Response(200, json={})

        monkeypatch.setattr(server.asyncio, "sleep", sleep)
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            retrying = asyncio.create_task(
                server.api6_json(client, "buscadorpublico", "/contrataciones/buscador")
            )
            await backoff.wait()
            assert (
                await asyncio.wait_for(
                    server.api6_json(client, "buscadorpublico", "/contrataciones/buscador"),
                    timeout=1,
                )
                == {}
            )
            release.set()
            assert await retrying == {}

    asyncio.run(run())
