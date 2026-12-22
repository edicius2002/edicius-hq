from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from uuid import uuid4

import httpx
import pytest

from app.services.fx import kambista
from app.services.fx.collector import collect_once
from app.services.fx.models import Observation
from app.services.fx.store import Store

NOW = datetime.now(UTC) - timedelta(hours=12)
OWNER = uuid4()


def quote(source, _, now, *args):
    return [Observation(source, now, now, Decimal("3.4"), Decimal("3.5"))]


def read(store):
    return kambista.monitor(store.db, store.owner_id, store.status("kambista"))


def test_recovery_is_persistent_bounded_and_counts_unchanged_prices(tmp_path, monkeypatch):
    monkeypatch.setattr(httpx, "Client", nullcontext)
    monkeypatch.setenv("KAMBISTA_MIN_INTERVAL_SECONDS", "120")
    now = NOW
    for i in range(37):
        with Store(tmp_path / "fx", OWNER) as store:
            collect_once(store, None, ["kambista"], now=now, fetcher=quote)
            delay = max(120, 300 - 60 * ((i + 1) // 12))
            assert not store.due("kambista", now + timedelta(seconds=delay - 1))
            now += timedelta(seconds=delay)
            assert store.due("kambista", now)
    with Store(tmp_path / "fx", OWNER, readonly=True) as store:
        report = read(store)
        assert report["interval_seconds"] == 120
        assert report["last_24h"]["attempts"] == report["last_24h"]["successes"] == 37
        assert report["last_24h"]["samples_saved"] < 37
        assert report["eligible_at"] == now


@pytest.mark.parametrize(("code", "delay"), [(429, 900), (521, 900), (403, 21600)])
def test_errors_do_not_create_requests_during_cooldown(tmp_path, monkeypatch, code, delay):
    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(code, headers={"Retry-After": "60"})

    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda: original(transport=httpx.MockTransport(respond)))
    with Store(tmp_path / "fx", OWNER) as store:
        for offset in (0, delay - 1, delay):
            collect_once(store, None, ["kambista"], now=NOW + timedelta(seconds=offset))
        assert len(requests) == read(store)["last_24h"]["attempts"] == 2
        if code == 403:
            assert read(store)["state"] == "access-review"
            collect_once(store, None, ["kambista"], now=NOW + timedelta(days=1))
            assert len(requests) == 2
            monkeypatch.setenv("KAMBISTA_RESUME_UTC", (NOW + timedelta(seconds=delay)).isoformat())
            collect_once(store, None, ["kambista"], now=NOW + timedelta(days=1), fetcher=quote)
            assert read(store)["pause"] is None
        else:
            assert read(store)["eligible_at"] == NOW + timedelta(seconds=3 * delay)


@pytest.mark.parametrize("code", [429, 503, 403])
def test_retry_after_longer_than_one_day(tmp_path, monkeypatch, code):
    original = httpx.Client
    transport = httpx.MockTransport(
        lambda r: httpx.Response(code, headers={"Retry-After": "90001"})
    )
    monkeypatch.setattr(httpx, "Client", lambda: original(transport=transport))
    with Store(tmp_path / "fx", OWNER) as store:
        collect_once(store, None, ["kambista"], now=NOW)
        assert read(store)["eligible_at"] == NOW + timedelta(seconds=90001)


def test_bad_config_is_local_and_never_shortens_existing_pause(tmp_path, monkeypatch):
    with Store(tmp_path / "fx", OWNER) as store:
        monkeypatch.setenv("KAMBISTA_MIN_INTERVAL_SECONDS", "90")
        result = collect_once(store, None, ["kambista", "securex"], now=NOW, fetcher=quote)
        assert result["seen"] == result["failed"] == 1
        assert read(store)["state"] == "invalid-config"
        assert store.latest("kambista") is None
        monkeypatch.delenv("KAMBISTA_MIN_INTERVAL_SECONDS")
        collect_once(store, None, ["kambista"], now=NOW, fetcher=quote)
        assert read(store)["interval_seconds"] == 300
        monkeypatch.setenv("KAMBISTA_MIN_INTERVAL_SECONDS", "600")
        collect_once(store, None, ["kambista"], now=NOW + timedelta(minutes=5), fetcher=quote)
        assert read(store)["last_24h"]["attempts"] == 1
        assert read(store)["eligible_at"] == NOW + timedelta(minutes=10)


def test_legacy_pause_survives_upgrade_and_recovers_gradually(tmp_path, monkeypatch):
    monkeypatch.delenv("KAMBISTA_MIN_INTERVAL_SECONDS", raising=False)
    monkeypatch.setattr(httpx, "Client", nullcontext)
    due = NOW + timedelta(hours=6)
    with Store(tmp_path / "fx", OWNER) as store:
        store.save("kambista", [], due, attempted_at=NOW, error_code="forbidden")
        store.db.execute("drop table kambista_attempts")
    with Store(tmp_path / "fx", OWNER, readonly=True) as store:
        assert read(store)["eligible_at"] == due
        assert read(store)["last_24h"] is None
    with Store(tmp_path / "fx", OWNER) as store:
        collect_once(store, None, ["kambista"], now=due - timedelta(seconds=1), fetcher=quote)
        assert read(store)["last_24h"]["attempts"] == 0
        assert store.status("kambista")["last_error"] == "forbidden"
        for i in range(72):
            collect_once(store, None, ["kambista"], now=due, fetcher=quote)
            delay = max(300, 600 - 60 * ((i + 1) // 12))
            due += timedelta(seconds=delay)
            assert read(store)["interval_seconds"] == delay
            assert read(store)["eligible_at"] == due
        assert read(store)["success_streak"] == 72


@pytest.mark.parametrize("code", [429, 521])
def test_healthy_recovery_after_two_errors(tmp_path, monkeypatch, code):
    monkeypatch.delenv("KAMBISTA_MIN_INTERVAL_SECONDS", raising=False)
    original = httpx.Client
    transport = httpx.MockTransport(lambda r: httpx.Response(code))
    monkeypatch.setattr(httpx, "Client", lambda: original(transport=transport))
    with Store(tmp_path / "fx", OWNER) as store:
        for offset in (0, 15):
            collect_once(store, None, ["kambista"], now=NOW + timedelta(minutes=offset))
        assert read(store)["eligible_at"] == NOW + timedelta(minutes=45)
        monkeypatch.setattr(httpx, "Client", nullcontext)
        for offset in range(45, 165, 10):
            collect_once(
                store, None, ["kambista"], now=NOW + timedelta(minutes=offset), fetcher=quote
            )
        assert read(store)["success_streak"] == 12
        assert read(store)["interval_seconds"] == 540
