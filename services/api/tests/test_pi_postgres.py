from types import SimpleNamespace
from uuid import UUID

import pytest
from psycopg.conninfo import conninfo_to_dict

from app.services.fx.archive import _identity
from app.services.neon_airfare import NeonAirfare
from app.services.neon_collector_cloud import NeonCollectorCloud
from app.services.neon_market_live import direct_connection
from app.services.neon_postgres import replica_target


def test_pi_collector_targets_are_consistent_and_do_not_expose_credentials():
    url = "postgresql://worker:example@127.0.0.1:5433/edicius?sslmode=disable"
    cloud = NeonCollectorCloud(url, UUID(int=1))
    assert cloud.replica_origin == "postgresql://127.0.0.1:5433/edicius"
    assert NeonAirfare(url).replica_id == "127.0.0.1:5433/edicius"
    params = conninfo_to_dict(direct_connection(url))
    assert params["host"] == "127.0.0.1"
    assert params["port"] == "5433"
    assert params["dbname"] == "edicius"
    identity = _identity(SimpleNamespace(owner_id=str(UUID(int=1))), cloud, "compare")
    assert "example" not in str(identity)
    assert "endpoint_sha256" in identity


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1:5432/edicius",
        "192.0.2.1:5433/edicius",
        "127.0.0.1:5433/edicius?host=example.com",
        "127.0.0.1:5433/edicius?%68ostaddr=192.0.2.1",
        "127.0.0.1:5433/edicius?port=5432",
        "127.0.0.1:5433/edicius?service=other",
        "example.com,tenant.neon.tech/db",
    ],
)
def test_other_clusters_are_rejected(address):
    with pytest.raises(ValueError):
        replica_target("postgresql://worker:example@" + address)
