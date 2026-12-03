from datetime import UTC, datetime, timedelta
from unittest.mock import Mock
from uuid import UUID, uuid4

import pytest

from app.services.collector_cloud import CollectorCloudRejected
from app.services.neon_collector_cloud import NeonCollectorCloud

OWNER = UUID(int=1)


@pytest.fixture
def cloud():
    return NeonCollectorCloud("postgresql://test.neon.tech/db", OWNER)


def test_rejects_quote_owned_by_another_user_before_sql(cloud, monkeypatch):
    execute = Mock()
    monkeypatch.setattr(cloud, "_execute", execute)
    with pytest.raises(CollectorCloudRejected):
        cloud.upsert_quotes([{"symbol": "AAPL", "owner_id": str(UUID(int=2))}])
    execute.assert_not_called()


def test_document_lookup_scopes_keys_to_owner(cloud, monkeypatch):
    execute = Mock(return_value=[{"document_key": "watchlist", "payload": {"items": []}}])
    monkeypatch.setattr(cloud, "_execute", execute)
    assert cloud.documents(["watchlist", "watchlist"]) == {"watchlist": {"items": []}}
    statement, values = execute.call_args.args
    assert "owner_id=%s::uuid" in statement
    assert values == (str(OWNER), ["watchlist"])


def test_invalid_progress_is_rejected_before_rpc(cloud, monkeypatch):
    rpc = Mock()
    monkeypatch.setattr(cloud, "_rpc", rpc)
    with pytest.raises(CollectorCloudRejected):
        cloud.update_request_progress(uuid4(), {"stage": "syncing", "completed": 2, "total": 1})
    rpc.assert_not_called()


def test_claim_validates_owner_operation_and_freezes_payload(cloud, monkeypatch):
    row = {
        "request_id": str(uuid4()),
        "owner_id": str(OWNER),
        "operation": "market-bars",
        "expires_at": (datetime.now(UTC) + timedelta(minutes=1)).isoformat(),
        "payload": {"symbol": "AAPL", "frames": ["1h"]},
    }
    rpc = Mock(return_value=row)
    monkeypatch.setattr(cloud, "_rpc", rpc)
    request = cloud.claim_request(("market-bars",))
    rpc.assert_called_once_with(
        "claim_collector_request", {"p_owner_id": str(OWNER), "p_operations": ["market-bars"]}
    )
    assert request.payload["frames"] == ("1h",)
    with pytest.raises(TypeError):
        request.payload["symbol"] = "MSFT"
    for invalid in [
        {"owner_id": str(UUID(int=2))},
        {"operation": "market-search"},
        {"request_id": "invalid"},
    ]:
        rpc.return_value = {**row, **invalid}
        with pytest.raises(CollectorCloudRejected):
            cloud.claim_request(("market-bars",))


def test_empty_claim_and_missing_document(cloud, monkeypatch):
    monkeypatch.setattr(cloud, "_rpc", Mock(return_value=None))
    monkeypatch.setattr(cloud, "_execute", Mock(return_value=[]))
    assert cloud.claim_request(("airfare-route",)) is None
    assert cloud.document("watchlist") is None
