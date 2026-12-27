"""SEACE process searches must never checkpoint incomplete pages or details."""

import asyncio
import sys
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "seace"))

import incremental
import refresh


@pytest.mark.parametrize("mode", ["scheduled", "full"])
def test_process_batches_preserve_filters_on_search_restart(monkeypatch, mode):
    calls = []

    class Session:
        async def initialize(self):
            pass

        async def call_tool(self, name, args):
            if name == "fichas_procesos":
                data = {"ok": True, "fichas": [{"index": i} for i in args["indices"]]}
            else:
                assert name == "buscar_procesos"
                calls.append(args)
                page = args["pagina"]
                # A lost server-side view forces the MCP to rebuild the original search.
                if not args.get("anio"):
                    data = {"ok": False, "error": "'anio' es obligatorio en procesos"}
                else:
                    data = {
                        "ok": True,
                        "ses": "query-1",
                        "pagina": page,
                        "paginas": 17,
                        "total": 241,
                        "tamano_pagina": 15,
                        "filas": [
                            {"index": i} for i in range((page - 1) * 15, min((page + 7) * 15, 241))
                        ],
                    }
            return SimpleNamespace(is_error=False, structured_content=data)

    @asynccontextmanager
    async def transport(_params):
        yield None, None

    @asynccontextmanager
    async def connect(_reader, _writer):
        yield Session()

    monkeypatch.setattr(refresh, "record", lambda row, detail, region: row["index"])
    if mode == "full":
        monkeypatch.setattr(refresh, "stdio_client", transport)
        monkeypatch.setattr(refresh, "ClientSession", connect)
        rows = asyncio.run(refresh.fetch("Arequipa", 2025, 0))["records"]
    else:
        previous = datetime.now(refresh.PERU_TIME)
        rows = asyncio.run(incremental.process_updates(Session(), "Arequipa", 2025, previous, []))

    assert rows == list(range(241))
    filters = {"anio": "2025", "departamento": "AREQUIPA"}
    assert calls == [
        {**filters, "pagina": 1, "paginas": 8},
        {**filters, "ses": "query-1", "pagina": 9, "paginas": 8},
        {**filters, "ses": "query-1", "pagina": 17, "paginas": 1},
    ]


@pytest.mark.parametrize("denied", [True, False])
def test_partial_details_stop_on_denial_but_keep_good_rows(denied):
    calls = []

    class Session:
        async def call_tool(self, name, args):
            if name == "buscar_procesos":
                data = {
                    "ses": "s",
                    "pagina": 1,
                    "paginas": 1,
                    "total": 9,
                    "filas": [{"index": i, "nomenclatura": str(i)} for i in range(9)],
                }
            else:
                calls.append(args["indices"])
                data = {"fichas": [{"index": i} for i in args["indices"] if i != 1]}
                if 1 in args["indices"]:
                    data["faltas"] = [{"index": 1, "motivo": "HTTP 403" if denied else "missing"}]
            return SimpleNamespace(is_error=False, structured_content={"ok": True, **data})

    with pytest.raises(incremental.IncompleteProcesses) as caught:
        asyncio.run(
            incremental.process_updates(
                Session(), "Arequipa", 2026, datetime.now(refresh.PERU_TIME), []
            )
        )
    assert caught.value.denied is denied
    assert len(calls) == (1 if denied else 2)
    assert [r["code"] for r in caught.value.records] == [
        str(i) for i in range(8 if denied else 9) if i != 1
    ]


@pytest.fixture(params=[False, True], ids=["incremental", "full"])
def process_pass(monkeypatch, tmp_path, request):
    path = tmp_path / "processes.js"
    incremental.write_snapshot(
        path,
        "SEACE_DATA",
        {
            "region": "Arequipa",
            "year": 2026,
            "fetchedAt": "2026-01-02T12:00:00-05:00",
            "records": [
                {"region": "Arequipa", "code": "prior", "entity": "A", "published": "01/01/2026"}
            ],
        },
    )
    before = path.read_bytes()
    monkeypatch.setattr(incremental, "SOURCES", [(path, "SEACE_DATA", "processes")])
    calls, published = [], []

    class Session:
        def __init__(self, handler):
            self.handler = handler

        async def initialize(self):
            pass

        async def call_tool(self, name, args):
            calls.append((name, args))
            result = self.handler(name, args)
            return SimpleNamespace(is_error=False, structured_content=result)

    @asynccontextmanager
    async def transport(_params):
        yield None, None

    def publish(kind, rows, *_args, advance=True):
        published.append(([row["code"] for row in rows], advance))

    def run(handler):
        @asynccontextmanager
        async def connect(_reader, _writer):
            yield Session(handler)

        for module in (refresh, incremental):
            monkeypatch.setattr(module, "stdio_client", transport)
            monkeypatch.setattr(module, "ClientSession", connect)
        asyncio.run(
            incremental.refresh_region(
                "Arequipa",
                2026,
                full=request.param,
                kinds=("processes",),
                publisher=publish,
            )
        )

    yield run, calls, published
    assert path.read_bytes() == before


def search_result(total):
    return {
        "ok": True,
        "ses": "s",
        "pagina": 1,
        "paginas": (total + 14) // 15,
        "tamano_pagina": 15,
        "total": total,
        "filas": [{"index": i, "nomenclatura": str(i)} for i in range(total)],
    }


@pytest.mark.parametrize("problem", ["short", "duplicate", "wrong_page", "wrong_page_count"])
def test_inconsistent_search_cannot_advance_checkpoint(process_pass, problem):
    run, calls, published = process_pass
    result = search_result(9)
    if problem == "short":
        result["filas"].pop()
    elif problem == "duplicate":
        result["filas"][-1]["index"] = 7
    elif problem == "wrong_page":
        result["pagina"] = 2
    else:
        result["paginas"] = 2

    def respond(name, args):
        assert name == "buscar_procesos"
        return result

    with pytest.raises(RuntimeError, match="process search"):
        run(respond)
    assert len(calls) == 1
    assert published == []


@pytest.mark.parametrize("status", [403, 409, 429, 503])
@pytest.mark.parametrize("failure", ["tool", "item", "legacy"])
def test_denial_stops_next_batch_and_preserves_completed_records(process_pass, status, failure):
    run, calls, published = process_pass

    def respond(name, args):
        if name == "buscar_procesos":
            return search_result(17)
        if args["indices"][0] == 0:
            return {"ok": True, "fichas": [{"index": i} for i in args["indices"]]}
        if failure == "legacy":
            return {"ok": False, "error": f"HTTP {status} en peticion parcial"}
        metadata = {"status": status, "retry_after": 730}
        if failure == "tool":
            return {"ok": False, "error": "blocked", **metadata}
        return {
            "ok": True,
            "fichas": [{"index": 8}, {"index": 9}],
            "faltas": [{"index": 9, "motivo": "blocked", **metadata}],
        }

    with pytest.raises(incremental.IncompleteProcesses) as caught:
        run(respond)
    assert len(calls) == 3
    assert caught.value.denied is (status == 403)
    assert caught.value.status == status
    assert caught.value.retry_after == (None if failure == "legacy" else 730)
    assert published == [([str(i) for i in range(9 if failure == "item" else 8)], False)]


def test_omitted_detail_is_incomplete_even_without_explicit_failure(process_pass):
    run, _, published = process_pass

    def respond(name, args):
        if name == "buscar_procesos":
            return search_result(2)
        return {"ok": True, "fichas": [{"index": 0}]}

    with pytest.raises(incremental.IncompleteProcesses, match="1 missing"):
        run(respond)
    assert published == [(["0"], False)]


def test_search_rejection_keeps_provider_metadata(process_pass):
    run, calls, published = process_pass
    with pytest.raises(RuntimeError, match="blocked") as caught:
        run(lambda *_: {"ok": False, "error": "blocked", "status": 429, "retry_after": 90})
    assert caught.value.status == 429
    assert caught.value.retry_after == 90
    assert len(calls) == 1
    assert published == []


def test_late_search_truncation_stops_before_using_indices(process_pass):
    run, calls, published = process_pass

    def respond(name, args):
        assert name == "buscar_procesos"
        result = search_result(122)
        result["pagina"] = args["pagina"]
        result["filas"] = result["filas"][:120] if args["pagina"] == 1 else result["filas"][120:121]
        return result

    with pytest.raises(RuntimeError, match="page 9"):
        run(respond)
    assert len(calls) == 2
    assert published == []


def test_empty_search_cannot_checkpoint_over_known_year(process_pass):
    run, calls, published = process_pass
    # parse_total returns (0, 1) when it cannot find SEACE's pagination label.
    with pytest.raises(RuntimeError, match="empty process search"):
        run(lambda *_: {**search_result(0), "paginas": 1})
    assert len(calls) == 1
    assert published == []


@pytest.mark.parametrize("first_pass", [True, False])
def test_no_recent_processes_is_valid_when_results_are_consistent(first_pass):
    class Session:
        async def call_tool(self, name, args):
            assert name == "buscar_procesos"
            result = search_result(0 if first_pass else 1)
            result["paginas"] = 1
            if not first_pass:
                result["filas"][0]["fecha_publicacion"] = "01/01/2026"
            return SimpleNamespace(is_error=False, structured_content=result)

    previous = datetime(2026, 2, 1, tzinfo=refresh.PERU_TIME)
    existing = [] if first_pass else [{"code": "0", "published": "01/01/2026"}]
    assert (
        asyncio.run(incremental.process_updates(Session(), "Arequipa", 2026, previous, existing))
        == []
    )


def test_lost_mcp_connection_preserves_first_batch(process_pass):
    from mcp.shared.exceptions import MCPError

    run, calls, published = process_pass

    def respond(name, args):
        if name == "buscar_procesos":
            return search_result(9)
        if args["indices"][0] == 0:
            return {"ok": True, "fichas": [{"index": i} for i in args["indices"]]}
        raise MCPError(-32000, "Connection closed")

    with pytest.raises(incremental.IncompleteProcesses, match="1 missing") as caught:
        run(respond)
    assert caught.value.status is None
    assert not caught.value.denied
    assert len(calls) == 3
    assert published == [([str(i) for i in range(8)], False)]
