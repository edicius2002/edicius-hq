"""A fast notice pass must not advance the other SEACE sources."""

import asyncio
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "seace"))

import incremental
import refresh


@pytest.fixture
def sources(tmp_path, monkeypatch):
    paths = tuple(
        (tmp_path / f"{kind}.js", variable, kind) for _, variable, kind in incremental.SOURCES
    )
    monkeypatch.setattr(incremental, "SOURCES", paths)
    monkeypatch.setattr(refresh, "STATE_DIR", tmp_path)
    for path, variable, _kind in paths:
        incremental.write_snapshot(
            path,
            variable,
            {
                "region": "Arequipa",
                "year": 2026,
                "fetchedAt": "2026-10-22T09:00:00-05:00",
                "records": [],
            },
        )
    return paths


@pytest.fixture
def calls(monkeypatch):
    seen = []

    class Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def initialize(self):
            return None

    @asynccontextmanager
    async def stdio(*args):
        yield None, None

    async def mark(kind, *args, **kwargs):
        seen.append(kind)
        return []

    monkeypatch.setattr(incremental, "stdio_client", stdio)
    monkeypatch.setattr(incremental, "ClientSession", lambda *args: Session())
    monkeypatch.setattr(
        incremental, "minor_notice_updates", lambda *args, **kwargs: mark("notices")
    )
    monkeypatch.setattr(incremental, "process_updates", lambda *args, **kwargs: mark("processes"))
    monkeypatch.setattr(incremental, "contract_updates", lambda *args, **kwargs: mark("contracts"))
    return seen


@pytest.mark.parametrize(
    "selected,expected",
    [
        (("notices",), ["notices"]),
        (("processes", "contracts"), ["processes", "contracts"]),
    ],
)
def test_scope_fetches_publishes_and_checkpoints_only_selected_sources(
    sources, calls, selected, expected
):
    before = {kind: path.read_bytes() for path, _, kind in sources}
    published = []

    def publish(kind, rows, fetched_at, total, added):
        published.append((kind, added))

    counts = asyncio.run(
        incremental.refresh_region("Arequipa", 2026, kinds=selected, publisher=publish)
    )

    assert calls == expected
    assert published == [(kind, 0) for kind in expected]
    assert list(counts) == expected
    for path, _, kind in sources:
        assert (path.read_bytes() != before[kind]) == (kind in expected)


def test_notice_only_failure_leaves_all_checkpoints_unchanged(sources, calls, monkeypatch):
    before = {kind: path.read_bytes() for path, _, kind in sources}

    async def failed(*args, **kwargs):
        raise RuntimeError("notice source failed")

    monkeypatch.setattr(incremental, "minor_notice_updates", failed)
    with pytest.raises(RuntimeError, match="notice source failed"):
        asyncio.run(incremental.refresh_region("Arequipa", 2026, kinds=("notices",)))
    for path, _, kind in sources:
        assert path.read_bytes() == before[kind]


def test_scope_rejects_unknown_or_empty_sources(sources):
    for selected in ((), ("notices", "unknown")):
        with pytest.raises(ValueError, match="source"):
            asyncio.run(incremental.refresh_region("Arequipa", 2026, kinds=selected))


def test_partial_details_publish_only_good_records_without_checkpoint(sources, calls, monkeypatch):
    from publish import publish_updates

    before = sources[0][0].read_bytes()
    received = []

    class Cloud:
        def upsert_seace_records(self, rows):
            received.extend(rows)

        def upsert_seace_sync_state(self, row):
            pytest.fail("incomplete checkpoints cannot advance")

    async def incomplete(*args):
        raise incremental.IncompleteProcesses(
            [{"code": "AS-1", "published": "02/10/2026", "region": "Arequipa", "entity": "A"}], 1
        )

    monkeypatch.setattr(incremental, "process_updates", incomplete)
    with pytest.raises(incremental.IncompleteProcesses, match="1 missing"):
        asyncio.run(
            incremental.refresh_region(
                "Arequipa",
                2026,
                kinds=("processes",),
                publisher=lambda *a, **kw: publish_updates(Cloud(), "Arequipa", 2026, *a, **kw),
            )
        )
    assert [r["payload"]["code"] for r in received] == ["AS-1"]
    assert sources[0][0].read_bytes() == before


@pytest.mark.parametrize("partial", [True, False])
@pytest.mark.parametrize("fresh", ["neither", "items", "documents", "both"])
def test_process_publication_keeps_previous_lists_only_when_empty(
    sources, calls, monkeypatch, partial, fresh
):
    path, variable, _ = sources[0]
    snapshot = incremental.read_snapshot(path)
    row = {"nomenclatura": "AS-1", "fecha_publicacion": "02/10/2026", "entidad": "A"}
    prior = refresh.record(row, {}, "Arequipa")
    prior.update(items=["Old item"], documents=[{"name": "Old PDF", "uuid": "old"}])
    snapshot["records"] = [prior]
    incremental.write_snapshot(path, variable, snapshot)
    before = path.read_bytes()
    has_items = fresh in ("items", "both")
    has_documents = fresh in ("documents", "both")
    detail = {
        "items": [{"item": "New item"}] if has_items else [],
        "documentos": [{"documento": "New PDF", "uuid": "new"}] if has_documents else [],
    }
    received = []

    async def update(*args):
        records = [refresh.record(row, detail, "Arequipa")]
        if partial:
            raise incremental.IncompleteProcesses(records, 1, status=403)
        return records

    def publish(kind, rows, *args, advance=True):
        assert advance is not partial
        received.extend(rows)

    monkeypatch.setattr(incremental, "process_updates", update)
    run = incremental.refresh_region("Arequipa", 2026, kinds=("processes",), publisher=publish)
    if partial:
        with pytest.raises(incremental.IncompleteProcesses):
            asyncio.run(run)
        assert path.read_bytes() == before
    else:
        asyncio.run(run)
        assert incremental.read_snapshot(path)["records"] == received
    assert len(received) == 1
    assert received[0]["items"] == (["New item"] if has_items else prior["items"])
    assert received[0]["documents"] == (
        [{"name": "New PDF", "uuid": "new"}] if has_documents else prior["documents"]
    )
