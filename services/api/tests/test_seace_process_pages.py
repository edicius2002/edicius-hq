"""A restarted SEACE search needs the same filters on every page batch."""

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
                        "total": 3,
                        "filas": [{"index": page}],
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

    assert rows == [1, 9, 17]
    filters = {"anio": "2025", "departamento": "AREQUIPA"}
    assert calls == [
        {**filters, "pagina": 1, "paginas": 8},
        {**filters, "ses": "query-1", "pagina": 9, "paginas": 8},
        {**filters, "ses": "query-1", "pagina": 17, "paginas": 1},
    ]
