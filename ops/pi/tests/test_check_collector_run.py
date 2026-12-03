"""Behavior checks for the owner-scoped collector health query."""

from __future__ import annotations

import importlib.util
import sys
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check-collector-run.py"


def load_script():
    spec = importlib.util.spec_from_file_location("check_collector_run", SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    with patch.object(sys, "path", [str(SCRIPT.parent), *sys.path]):
        spec.loader.exec_module(module)
    return module


def protected_env_file():
    path = MagicMock()
    path.is_file.return_value = True
    path.is_symlink.return_value = False
    path.stat.return_value = SimpleNamespace(st_uid=0, st_gid=0, st_mode=0o100600)
    path.read_text.return_value = (
        "EDICIUS_OWNER_ID=example-owner\nDATABASE_URL=postgresql://example.invalid/db\n"
        "AIRFARE_DATA_BACKEND=local\nAIRFARE_SYNC_ENABLED=false\n"
        "COLLECTOR_DATA_BACKEND=neon\nAIRFARE_SYNC_BACKEND=neon\n"
    )
    return path


@pytest.mark.parametrize(
    "invalid", ["symlink", "foreign_owner", "foreign_group", "group_readable", "duplicate", "extra"]
)
def test_health_check_rejects_unprotected_or_malformed_environment(invalid) -> None:
    module = load_script()
    path = protected_env_file()
    if invalid == "symlink":
        path.is_symlink.return_value = True
    elif invalid == "foreign_owner":
        path.stat.return_value.st_uid = 1
    elif invalid == "foreign_group":
        path.stat.return_value.st_gid = 1
    elif invalid == "group_readable":
        path.stat.return_value.st_mode = 0o100640
    elif invalid == "duplicate":
        path.read_text.return_value += "DATABASE_URL=private-test-value\n"
    else:
        path.read_text.return_value += "UNRECOGNIZED=private-test-value\n"
    with pytest.raises(ValueError) as error:
        module.read_protected_environment(path)
    assert "private-test-value" not in str(error.value)


def test_health_check_accepts_neon_environment_with_optional_market_live_key():
    path = protected_env_file()
    path.read_text.return_value += "MARKET_LIVE_KEY=example\n"
    values = load_script().read_protected_environment(path)
    assert values["MARKET_LIVE_KEY"] == "example"
    assert values["COLLECTOR_DATA_BACKEND"] == "neon"


@pytest.mark.parametrize(
    ("require_complete", "freshness", "healthy", "unhealthy"),
    [
        (True, "started_at", "complete", "running"),
        (False, "heartbeat_at", "running", "complete"),
    ],
)
def test_query_selects_fresh_owner_run_and_exact_status(
    require_complete, freshness, healthy, unhealthy, monkeypatch
) -> None:
    monkeypatch.syspath_prepend(str(SCRIPT.parents[2] / "services/api"))
    import psycopg
    from app.services.neon_collector_cloud import NeonCollectorCloud

    module = load_script()
    cutoff = datetime(2026, 9, 18, 12, tzinfo=UTC)
    monkeypatch.setattr(NeonCollectorCloud, "from_environment", lambda: MagicMock())
    connect = MagicMock()
    monkeypatch.setattr(psycopg, "connect", connect)
    execute = connect.return_value.__enter__.return_value.execute
    execute.return_value.fetchall.return_value = [{"status": healthy}]
    assert module.neon_run_rows("owner", "market", cutoff, require_complete=require_complete) == [
        {"status": healthy}
    ]
    statement, parameters = execute.call_args.args
    assert f"owner_id=%s::uuid AND collector=%s AND {freshness}>=%s" in statement
    assert parameters == ("owner", "market", cutoff)
    assert module.is_healthy_status(healthy, require_complete=require_complete)
    assert not module.is_healthy_status(unhealthy, require_complete=require_complete)
