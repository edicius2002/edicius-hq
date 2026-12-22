import json
from unittest.mock import MagicMock
from uuid import uuid4

import pytest

import document_audit as audit


def test_read_only():
    connect = MagicMock()
    db = connect.return_value.__enter__.return_value
    owner = uuid4()
    audit.snapshot(connect, "fake", owner)
    calls = db.execute.call_args_list
    assert "READ ONLY" in calls[0].args[0]
    assert len(calls) == 5
    for call in calls[2:]:
        sql, params = call.args
        assert sql.startswith("SELECT") and "WHERE owner_id=%s" in sql
        assert params == (owner,)
    db.execute.return_value.fetchone.return_value = None
    with pytest.raises(ValueError):
        audit.snapshot(connect, "fake", owner)


def test_counts_only():
    a, b = (2, 10, b"private"), (3, 11, b"new")
    left = {name: {"secret": a, "old": a} for name in audit.TABLES}
    right = {name: {"secret": b, "extra": a} for name in audit.TABLES}
    report = audit.compare(left, right)
    assert "secret" not in json.dumps(report)
    assert report["finance_documents"] == {
        "pi_only": 1,
        "neon_only": 1,
        "neon_ahead": 1,
    }
    assert audit.classify(a, a) == "identical"
    assert audit.classify(b, a) == "pi_ahead"
    assert audit.classify(a, (2, 10, b"x")) == "conflict"
    assert audit.classify(a, (3, 9, b"x")) == "conflict"
    assert audit.classify(a, (3, 9, a[2])) == "same_content_metadata_changed"
