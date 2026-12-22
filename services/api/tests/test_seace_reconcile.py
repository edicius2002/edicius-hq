"""Offline SEACE repair checks. Never open a database or request SEACE data."""

import importlib.util
import io
import json
import sys
import tarfile
from datetime import date
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "services/seace"))


def load(path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


repair = load(ROOT / "scripts/seace-reconcile.py")
backup = load(ROOT / "ops/pi/local/snapshot_collectors.py")
REGION = "Arequipa"
START, END = date(2026, 1, 1), date(2026, 12, 22)


def contract(number):
    return {"id": number, "signed": "22/12/2026", "region": REGION}


def test_diff_uses_record_identity_in_both_directions():
    rows = [contract(i) for i in range(1, 5)]
    remote = [
        ('"1"', REGION, 2026, dict(contract(1), state="newer")),
        ('"2"', REGION, 2025, contract(2)),
        ("other", REGION, 2026, contract(3)),
        ('"5"', REGION, 2026, contract(5)),
    ]
    missing, groups, months = repair.compare(rows, remote, "contracts", REGION, START, END)
    assert list(missing) == ['"4"']
    assert groups["conflicts"] == ['"1"', '"2"', '"3"']
    assert groups["db_only"] == ['"5"', "other"]
    assert months == {"snapshot": {"2026-12": 4}, "database": {"2026-12": 3}}


@pytest.mark.parametrize("row", [contract(1), contract(None), dict(contract(3), signed="")])
def test_ambiguous_snapshot_rejected(row):
    with pytest.raises(ValueError):
        repair.compare([contract(1), row], [], "contracts", REGION, START, END)


def test_preview_and_replay(tmp_path):
    owner = uuid4()
    rows = []
    statements = []

    def execute(sql, params=None):
        statements.append(sql)
        if sql.startswith("SELECT current"):
            return SimpleNamespace(fetchone=lambda: ("offline",))
        if sql.startswith("SELECT record_key"):
            assert params == (owner, "contracts")
            return rows
        if sql == repair.INSERT:
            assert "DO NOTHING" in sql and "UPDATE" not in sql
            assert params[5] is None
            rows.append((params[2], REGION, 2026, json.loads(params[6])))
            return SimpleNamespace(rowcount=1)
        assert sql.startswith("SET")

    snapshot = tmp_path / "minor-data.js"
    snapshot.write_text(
        "window.SEACE_MINOR_DATA = "
        + json.dumps(
            {
                "region": REGION,
                "year": 2026,
                "fetchedAt": "2026-12-22T13:00:00-05:00",
                "records": [contract(42)],
            }
        )
        + ";",
        encoding="utf-8",
    )
    args = SimpleNamespace(
        snapshot=snapshot,
        kind="contracts",
        region=REGION,
        start=START,
        end=END,
        details=False,
        apply=None,
    )
    conn = SimpleNamespace(execute=execute)
    preview = repair.reconcile(conn, args, owner)
    assert "READ ONLY" in statements[0]
    assert preview["counts"]["missing"] == 1 and not rows
    args.apply = "changed"
    with pytest.raises(ValueError, match="Plan changed"):
        repair.reconcile(conn, args, owner)
    assert not rows
    args.apply = preview["plan"]
    assert repair.reconcile(conn, args, owner)["inserted"] == 1
    args.apply = None
    assert repair.reconcile(conn, args, owner)["counts"]["missing"] == 0


def test_backup_limits_js_to_seace_snapshots(tmp_path):
    expected = {"seace/data.js", "seace/minor-data.js", "seace/minor-notices.js"}
    for name in expected | {"seace/other.js", "fx/data.js", "seace/sub/data.js"}:
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("data", encoding="utf-8")
    buf = io.BytesIO()
    backup.snapshot(tmp_path, buf)
    buf.seek(0)
    with tarfile.open(fileobj=buf, mode="r:gz") as stream:
        assert set(stream.getnames()) == expected
