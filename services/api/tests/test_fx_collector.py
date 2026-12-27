import json
import os
import sqlite3
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from uuid import UUID

import pytest

NOW = datetime(2026, 10, 2, 18, tzinfo=UTC)
OWNER = UUID("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")


def test_local_failure_never_reaches_cloud(tmp_path, monkeypatch, caplog):
    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    cloud = Cloud()
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        original = store._enqueue

        def fail(key):
            if key[0] == "kambista":
                raise sqlite3.OperationalError("secret local path")
            original(key)

        monkeypatch.setattr(store, "_enqueue", fail)
        result = collect_once(
            store,
            cloud,
            ["kambista", "securex"],
            now=NOW,
            fetcher=lambda s, c, n, *a: [observation(s, n)],
        )
        assert result == dict(seen=2, written=1, failed=1)
        assert [r["source"] for r in store.archive_page()] == ["securex"]
        assert store.status("kambista")["last_success"] is None
    assert {r["source"] for r in cloud.rows.values()} == {"securex"}
    assert "secret local path" not in caplog.text


def test_outage_retry_preserves_archive(tmp_path):
    from app.services.fx.collector import collect_once, drain_outbox
    from app.services.fx.store import Store

    cloud = Cloud()
    cloud.offline = True
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        for minutes in (0, 5, 10):
            time = NOW + timedelta(minutes=minutes)
            collect_once(
                store,
                cloud,
                ["kambista"],
                now=time,
                fetcher=lambda s, c, n, *a: [observation(s, n)],
            )
            assert store.status("kambista")["last_success"] == time
        assert len(store.archive_page()) == len(store.pending()) == 2
        cloud.offline = False
        assert drain_outbox(store, cloud) == 2
        assert store.pending() == []
        assert len(store.archive_page()) == len(cloud.rows) == 2


def test_failed_fetch_never_creates_heartbeat(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.providers import ProviderError
    from app.services.fx.store import Store

    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        collect_once(
            store, Cloud(), ["kambista"], now=NOW, fetcher=lambda s, c, n, *a: [observation(s, n)]
        )

        def fail(*args):
            raise ProviderError("missing-quote")

        result = collect_once(
            store, Cloud(), ["kambista"], now=NOW + timedelta(minutes=10), fetcher=fail
        )
        assert result["failed"] == 1
        assert len(store.archive_page()) == 1
        assert store.status("kambista")["last_success"] == NOW


def test_short_acknowledgement_preserves_queue(tmp_path):
    from app.services.fx.collector import drain_outbox
    from app.services.fx.store import Store

    class ShortCloud(Cloud):
        def upsert_fx(self, rows):
            return 0

    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        store.save("kambista", [observation("kambista", NOW)], NOW)
        with pytest.raises(RuntimeError, match="incomplete"):
            drain_outbox(store, ShortCloud())
        assert len(store.pending()) == len(store.archive_page()) == 1


def test_reference_response_compares_each_effective_date(tmp_path):
    from dataclasses import replace

    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    first = observation("bcrp", NOW)
    second = replace(first, effective_at=NOW + timedelta(days=1))
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        collect_once(store, Cloud(), ["bcrp"], now=NOW, fetcher=lambda *a: [first, second])
        time = NOW + timedelta(hours=4)
        rows = [replace(first, observed_at=time), replace(second, observed_at=time)]
        result = collect_once(store, Cloud(), ["bcrp"], now=time, fetcher=lambda *a: rows)
        assert result["written"] == 0
        assert len(store.archive_page()) == 2


class Cloud:
    owner_id = OWNER

    def __init__(self):
        self.rows = {}
        self.offline = False

    def begin_run(self, *a):
        if self.offline:
            raise OSError("offline")
        return OWNER

    def heartbeat_run(self, *a):
        pass

    def finish_run(self, *a):
        pass

    def fail_run(self, *a):
        pass

    def upsert_fx(self, rows):
        if self.offline:
            raise OSError("offline")
        for r in rows:
            self.rows[
                tuple(r[k] for k in ("owner_id", "source", "effective_at", "observed_at"))
            ] = r
        return len(rows)


def observation(source, now):
    from app.services.fx.models import Observation

    return Observation(source, now, now, Decimal("3.43"), Decimal("3.46"))


def test_outage_preserves_capture_and_replays_without_duplicates(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    cloud = Cloud()
    cloud.offline = True
    path = tmp_path / "fx.sqlite"
    with Store(path, OWNER) as store:
        result = collect_once(
            store, cloud, ["kambista"], now=NOW, fetcher=lambda s, c, n, *a: [observation(s, n)]
        )
        assert result["seen"] == 1 and len(store.pending()) == 1
    cloud.offline = False
    with Store(path, OWNER) as store:
        rows = store.pending()
        cloud.upsert_fx(rows)  # crash before acknowledgement
        result = collect_once(
            store,
            cloud,
            ["kambista"],
            now=NOW + timedelta(seconds=30),
            fetcher=lambda *a: pytest.fail("not due"),
        )
        assert len(cloud.rows) == 1 and store.pending() == []


def test_partial_failure_persisted_due_and_retry_after(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.providers import ProviderError
    from app.services.fx.store import Store

    def fetcher(s, c, n, *a):
        if s == "tkambio":
            raise ProviderError("rate-limited", 1800)
        return [observation(s, n)]

    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        result = collect_once(store, Cloud(), ["tkambio", "kambista"], now=NOW, fetcher=fetcher)
        assert result["failed"] == 1 and result["written"] == 1
        assert not store.due("tkambio", NOW + timedelta(minutes=29))
        assert store.due("tkambio", NOW + timedelta(minutes=30))
        assert store.due("kambista", NOW + timedelta(minutes=5))


def test_existing_fx_sqlite_gains_durable_source_health(tmp_path):
    from app.services.fx.store import Store

    path = tmp_path / "fx.sqlite"
    with sqlite3.connect(path) as db:
        db.execute(
            "create table due(owner text, source text, next_at real not null, primary key(owner,source))"
        )
    with Store(path, OWNER) as store:
        store.save(
            "kambista",
            [observation("kambista", NOW)],
            NOW + timedelta(minutes=4),
            attempted_at=NOW,
        )
        store.save(
            "kambista",
            [],
            NOW + timedelta(minutes=9),
            attempted_at=NOW + timedelta(minutes=5),
            error_code="missing-quote",
        )
        assert store.status("kambista") == {
            "source": "kambista",
            "last_attempt": NOW + timedelta(minutes=5),
            "last_success": NOW,
            "last_error": "missing-quote",
            "consecutive_failures": 1,
            "next_due": NOW + timedelta(minutes=9),
        }
    with Store(path, OWNER) as store:
        assert store.status("kambista")["last_success"] == NOW
        store.save(
            "kambista",
            [observation("kambista", NOW + timedelta(minutes=10))],
            NOW + timedelta(minutes=14),
            attempted_at=NOW + timedelta(minutes=10),
        )
        assert store.status("kambista")["last_error"] is None
        assert store.status("kambista")["consecutive_failures"] == 0
        assert store.status("kambista")["last_success"] == NOW + timedelta(minutes=10)


def test_first_malformed_kambista_response_keeps_five_minute_retry_then_backs_off(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.providers import ProviderError
    from app.services.fx.store import Store

    def malformed(*_args):
        raise ProviderError("missing-quote", delay=900)

    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        assert collect_once(store, Cloud(), ["kambista"], now=NOW, fetcher=malformed)["failed"] == 1
        assert not store.due("kambista", NOW + timedelta(minutes=1))
        assert store.due("kambista", NOW + timedelta(minutes=5))
        assert (
            collect_once(
                store, Cloud(), ["kambista"], now=NOW + timedelta(minutes=5), fetcher=malformed
            )["failed"]
            == 1
        )
        assert not store.due("kambista", NOW + timedelta(minutes=10))
        assert store.due("kambista", NOW + timedelta(minutes=20))


def test_kambista_rate_limit_keeps_provider_retry_after(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.providers import ProviderError
    from app.services.fx.store import Store

    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        collect_once(
            store,
            Cloud(),
            ["kambista"],
            now=NOW,
            fetcher=lambda *_args: (_ for _ in ()).throw(ProviderError("rate-limited", 1800)),
        )
        assert not store.due("kambista", NOW + timedelta(minutes=5))
        assert store.due("kambista", NOW + timedelta(minutes=30))


@pytest.mark.parametrize(("header", "hours"), [(None, 6), ("60", 6), ("28800", 8)])
def test_kambista_forbidden_cooldown_is_visible_without_recounting_failure(
    tmp_path, caplog, header, hours
):
    import httpx

    from app.services.fx.collector import collect_once
    from app.services.fx.providers import fetch
    from app.services.fx.store import Store

    attempts = []

    def respond(request):
        attempts.append(request)
        if len(attempts) == 1:
            return httpx.Response(403, headers={"Retry-After": header} if header else {})
        return httpx.Response(
            200, json={"rate": 3.437, "exchange": 343.7, "tc": {"bid": 3.437, "ask": 3.463}}
        )

    cloud = Cloud()
    with (
        Store(tmp_path / "fx.sqlite", OWNER) as store,
        httpx.Client(transport=httpx.MockTransport(respond)) as client,
    ):

        def acquire(source, _, now, *args):
            if source == "kambista":
                return fetch(source, client, now)
            return [observation(source, now)]

        def collect(time):
            return collect_once(store, cloud, ["kambista", "securex"], now=time, fetcher=acquire)

        assert collect(NOW)["failed"] == 1
        due = NOW + timedelta(hours=hours)
        assert store.status("kambista")["next_due"] == due
        only_blocked = collect_once(
            store, cloud, ["kambista"], now=NOW + timedelta(seconds=30), fetcher=acquire
        )
        assert only_blocked["failed"] == 1
        for time in (NOW + timedelta(minutes=1), due - timedelta(seconds=1)):
            result = collect(time)
            assert result["failed"] == 0 and result["seen"] == 1
            assert result["deferred"] == 1
        assert len(attempts) == 1
        assert store.status("kambista")["last_error"] == "forbidden"
        assert store.status("kambista")["consecutive_failures"] == 1
        assert store.latest("kambista") is None
        assert "kambista" in caplog.text and "deferred" in caplog.text
        assert collect(due)["failed"] == 0
        assert len(attempts) == 2
        assert store.status("kambista")["last_success"] == due
        assert store.status("kambista")["last_error"] is None


def test_kambista_outage_counts_521_once_per_attempt(tmp_path, caplog):
    from app.services.fx.collector import collect_once
    from app.services.fx.providers import ProviderError
    from app.services.fx.store import Store

    attempts = []

    def acquire(source, client, now, *args):
        if source == "kambista":
            attempts.append(now)
            raise ProviderError("http-error", status=521)
        return [observation(source, now)]

    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        cloud = Cloud()

        def collect(minutes):
            return collect_once(
                store,
                cloud,
                ["kambista", "securex"],
                now=NOW + timedelta(minutes=minutes),
                fetcher=acquire,
            )

        assert collect(0)["failed"] == 1
        waiting = collect(1)
        assert waiting["failed"] == 0 and waiting["deferred"] == 1
        assert "error=http-error" in caplog.text
        assert collect(15)["failed"] == 1
        assert attempts == [NOW, NOW + timedelta(minutes=15)]
        assert store.status("kambista")["last_success"] is None


def test_securex_maintenance_counts_attempts_and_keeps_old_quote_visible(tmp_path, caplog):
    import httpx

    from app.services.fx.collector import collect_once
    from app.services.fx.providers import ProviderError, fetch
    from app.services.fx.store import Store

    requests = []

    def respond(request):
        requests.append(request)
        if len(requests) == 1:
            return httpx.Response(
                503, text="<title>Mantenimiento</title>", headers={"Retry-After": "7200"}
            )
        return httpx.Response(200, json={"estado": True, "result": {"compra": 3.43, "venta": 3.46}})

    def acquire(source, _, now, *_args):
        if source == "securex":
            return fetch(source, client, now)
        if source == "kambista":
            raise ProviderError("http-error", status=521)
        return [observation(source, now)]

    path = tmp_path / "fx.sqlite"
    old = NOW - timedelta(days=1)
    cloud = Cloud()
    with httpx.Client(transport=httpx.MockTransport(respond)) as client:
        with Store(path, OWNER) as store:
            store.save("securex", [observation("securex", old)], NOW, attempted_at=old)
            sources = ["kambista", "securex", "dollarhouse"]
            assert collect_once(store, cloud, sources, now=NOW, fetcher=acquire)["failed"] == 2
        with Store(path, OWNER) as store:
            shortly = NOW + timedelta(minutes=1)
            waiting = collect_once(store, cloud, sources, now=shortly, fetcher=acquire)
            assert waiting["failed"] == 0 and waiting["deferred"] == 2
            assert "securex deferred" in caplog.text and "error=maintenance" in caplog.text
            health = store.status("securex")
            due = NOW + timedelta(hours=2)
            assert health["next_due"] == due and health["last_success"] == old
            assert health["consecutive_failures"] == 1
            assert datetime.fromisoformat(store.latest("securex")["observed_at"]) == old
            before = due - timedelta(seconds=1)
            alone = collect_once(store, cloud, ["securex"], now=before, fetcher=acquire)
            assert alone["failed"] == 1 and alone["seen"] == 0
            assert len(requests) == 1
            assert collect_once(store, cloud, ["securex"], now=due, fetcher=acquire)["failed"] == 0
            assert len(requests) == 2 and store.status("securex")["last_error"] is None
            assert datetime.fromisoformat(store.latest("securex")["observed_at"]) == due


def test_stale_skipped_source_marks_pass_failed_without_fetching(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        store.save(
            "kambista",
            [observation("kambista", NOW - timedelta(minutes=20))],
            NOW + timedelta(minutes=10),
            attempted_at=NOW - timedelta(minutes=20),
        )
        result = collect_once(
            store,
            Cloud(),
            ["kambista"],
            now=NOW,
            fetcher=lambda *_args: pytest.fail("source should remain on cooldown"),
        )
    assert result == dict(seen=0, written=1, failed=1)


def test_fx_status_cli_reads_local_source_health_without_cloud(tmp_path):
    from app.services.fx.store import Store

    data_dir = tmp_path / "data"
    path = data_dir / "fx" / "outbox.sqlite"
    with Store(path, OWNER) as store:
        store.save("kambista", [], NOW + timedelta(minutes=4), attempted_at=NOW)
    env = {**os.environ, "LOCAL_DATA_DIR": str(data_dir), "EDICIUS_OWNER_ID": str(OWNER)}
    script = Path(__file__).resolve().parents[3] / "scripts" / "fx-collect.py"
    result = subprocess.run(
        [sys.executable, str(script), "--status"], env=env, capture_output=True, text=True
    )
    assert result.returncode == 0, result.stderr
    rows = json.loads(result.stdout)
    kambista = next(row for row in rows if row["source"] == "kambista")
    assert kambista["last_success"] == NOW.isoformat()
    assert kambista["next_due"] == (NOW + timedelta(minutes=4)).isoformat()
    assert kambista["consecutive_failures"] == 0


def test_fx_status_cli_reports_missing_local_database_cleanly(tmp_path):
    script = Path(__file__).resolve().parents[3] / "scripts" / "fx-collect.py"
    env = {**os.environ, "LOCAL_DATA_DIR": str(tmp_path), "EDICIUS_OWNER_ID": str(OWNER)}
    result = subprocess.run(
        [sys.executable, str(script), "--status"], env=env, capture_output=True, text=True
    )
    assert result.returncode == 1
    assert "FX status unavailable" in result.stderr
    assert "Traceback" not in result.stderr


def test_dry_run_has_no_writes(tmp_path):
    from app.services.fx.collector import collect_once

    cloud = Cloud()
    result = collect_once(
        None,
        cloud,
        ["kambista"],
        now=NOW,
        dry_run=True,
        fetcher=lambda s, c, n, *a: [observation(s, n)],
    )
    assert result["seen"] == 1 and not cloud.rows
    assert list(tmp_path.iterdir()) == []


def test_reference_reconcile_only_writes_history_from_lima_october_first(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.models import HISTORY_START, Observation
    from app.services.fx.store import Store

    cloud = Cloud()
    days = [HISTORY_START - timedelta(days=1), HISTORY_START, HISTORY_START + timedelta(days=1)]
    rows = [Observation("bcrp", NOW, day, Decimal("3.43"), Decimal("3.46")) for day in days]
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        result = collect_once(store, cloud, ["bcrp"], now=NOW, fetcher=lambda *args: rows)
        assert store.pending() == []
    assert result == dict(seen=3, written=2, failed=0)
    assert {row["effective_at"] for row in cloud.rows.values()} == {
        day.isoformat() for day in days[1:]
    }


def test_commercial_capture_before_history_start_is_not_written(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.models import HISTORY_START
    from app.services.fx.store import Store

    clock = HISTORY_START - timedelta(seconds=1)
    cloud = Cloud()
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        result = collect_once(
            store,
            cloud,
            ["kambista"],
            now=clock,
            fetcher=lambda source, _client, now, *_range: [observation(source, now)],
        )
        assert store.pending() == []
    assert result == dict(seen=1, written=0, failed=0)
    assert cloud.rows == {}


def test_existing_outbox_drops_pre_start_rows_before_replay(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.models import HISTORY_START
    from app.services.fx.store import Store

    cloud = Cloud()
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        store.save("bcrp", [observation("bcrp", HISTORY_START - timedelta(days=1))], NOW)
        result = collect_once(store, cloud, ["kambista"], now=NOW, fetcher=lambda *_args: [])
        assert store.pending() == []
    assert result == dict(seen=0, written=0, failed=0)
    assert cloud.rows == {}


def test_cli_rejects_backfill_option():
    script = Path(__file__).resolve().parents[3] / "scripts" / "fx-collect.py"
    result = subprocess.run(
        [sys.executable, str(script), "--backfill-from", "1997-01-02"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 2
    assert "unrecognized arguments: --backfill-from" in result.stderr


def test_cloud_boundary_owns_idempotent_fx(monkeypatch):
    from app.services.collector_cloud import CollectorCloudRejected
    from app.services.neon_collector_cloud import NeonCollectorCloud

    cloud = NeonCollectorCloud("postgresql://test.neon.tech/db", OWNER)
    calls = []
    monkeypatch.setattr(
        cloud, "_execute", lambda statement, values: calls.append((statement, values)) or []
    )
    row = observation("kambista", NOW).wire()
    assert cloud.upsert_fx([row]) == 1
    assert calls
    with pytest.raises(CollectorCloudRejected):
        cloud.upsert_fx([{**row, "owner_id": "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"}])


def test_reference_sources_share_one_http_request_per_reconcile(tmp_path, monkeypatch):
    import json
    from pathlib import Path

    import httpx

    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    payload = json.loads((Path(__file__).parent / "fixtures/fx/bcrp.json").read_text())
    payload["periods"][0]["name"] = "01.Oct.26"
    payload["periods"] = payload["periods"][:1]
    payload["periods"][0]["values"] = ["3.41", "3.42", "3.43", "3.46"]
    requests = []

    def respond(request):
        requests.append(request)
        assert len(requests) == 1
        return httpx.Response(200, json=payload)

    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda: original(transport=httpx.MockTransport(respond)))
    cloud = Cloud()
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        result = collect_once(store, cloud, ["bcrp", "sbs"], now=NOW)
    assert result == dict(seen=2, written=2, failed=0)
    assert {r["source"]: r["buy"] for r in cloud.rows.values()} == {"bcrp": "3.41", "sbs": "3.43"}


@pytest.mark.parametrize(("status", "error"), [(403, "forbidden"), (429, "rate-limited")])
def test_shared_reference_pause_is_visible_without_recounting_errors(
    tmp_path, monkeypatch, status, error
):
    import httpx

    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    requests = []

    def respond(request):
        if request.url.host == "estadisticas.bcrp.gob.pe":
            requests.append(request)
            return httpx.Response(status, headers={"Retry-After": "28800"})
        return httpx.Response(200, json={"estado": True, "result": {"compra": 3.43, "venta": 3.46}})

    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda: original(transport=httpx.MockTransport(respond)))
    sources = ["bcrp", "sbs", "securex"]
    old = NOW - timedelta(hours=4)
    cloud = Cloud()
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        for source in sources[:2]:
            store.save(source, [observation(source, old)], NOW, attempted_at=old)
        assert collect_once(store, cloud, sources, now=NOW)["failed"] == 2
        waiting = collect_once(store, cloud, sources, now=NOW + timedelta(hours=2))
        assert waiting["failed"] == 0 and waiting["deferred"] == 2
        for source in sources[:2]:
            health = store.status(source)
            assert health["last_error"] == error and health["last_success"] == old
            assert health["next_due"] == NOW + timedelta(hours=8)
        assert len(requests) == 1
        assert collect_once(store, cloud, sources, now=NOW + timedelta(hours=8))["failed"] == 2
        assert len(requests) == 2


def test_reference_challenge_fails_both_sources_from_one_request(tmp_path, monkeypatch):
    import httpx

    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    requests = []

    def respond(request):
        requests.append(request)
        return httpx.Response(200, text="<script>/_Incapsula_Resource</script>")

    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda: original(transport=httpx.MockTransport(respond)))
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        result = collect_once(store, Cloud(), ["bcrp", "sbs"], now=NOW)
        for source in ("bcrp", "sbs"):
            health = store.status(source)
            assert health["last_error"] == "challenge-page"
            assert health["consecutive_failures"] == 1
    assert len(requests) == 1
    assert result == dict(seen=0, written=0, failed=2)


@pytest.mark.parametrize("failure", ["series_name", "NaN", "Infinity"])
def test_malformed_source_allows_next_source_and_pending_replay(tmp_path, monkeypatch, failure):
    import json
    from pathlib import Path

    import httpx

    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    payload = json.loads((Path(__file__).parent / "fixtures/fx/bcrp.json").read_text())
    payload["config"]["series"][0]["name"] = None

    def respond(request):
        if request.url.host == "estadisticas.bcrp.gob.pe":
            if failure == "series_name":
                return httpx.Response(200, json=payload)
            return httpx.Response(429, headers={"Retry-After": failure})
        return httpx.Response(
            200, json={"rate": 3.43, "exchange": 343, "tc": {"bid": 3.43, "ask": 3.46}}
        )

    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda: original(transport=httpx.MockTransport(respond)))
    cloud = Cloud()
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        store.save("dollarhouse", [observation("dollarhouse", NOW - timedelta(days=1))], NOW)
        result = collect_once(store, cloud, ["bcrp", "kambista"], now=NOW)
        assert result == dict(seen=1, written=2, failed=1)
        assert store.pending() == []
        assert not store.due("bcrp", NOW + timedelta(minutes=14))
        assert store.due("bcrp", NOW + timedelta(minutes=15))
    assert {row["source"] for row in cloud.rows.values()} == {"dollarhouse", "kambista"}


@pytest.mark.parametrize(
    ("source", "interval"),
    (
        ("securex", timedelta(minutes=1)),
        ("bcrp", timedelta(hours=4)),
        ("sbs", timedelta(hours=4)),
    ),
)
def test_next_timer_pass_is_due_even_when_it_starts_with_less_jitter(tmp_path, source, interval):
    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    # Two seconds of jitter plus one second of timer accuracy.
    previous = NOW + timedelta(seconds=3)
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        collect_once(
            store, Cloud(), [source], now=previous, fetcher=lambda s, c, n, *a: [observation(s, n)]
        )
        assert not store.due(source, previous + interval - timedelta(seconds=6))
        assert store.due(source, NOW + interval)
        if source == "bcrp":
            assert not store.due(source, NOW + timedelta(minutes=5))


def test_minute_captures_keep_unchanged_heartbeat_and_provider_cooldown(tmp_path):
    from app.services.fx.collector import collect_once
    from app.services.fx.providers import ProviderError
    from app.services.fx.store import Store

    calls = {"securex": 0, "dollarhouse": 0, "kambista": 0}

    def fetcher(source, client, now, *args):
        calls[source] += 1
        if source == "securex":
            raise ProviderError("rate-limited", 900)
        return [observation(source, now)]

    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        for minute in range(11):
            collect_once(
                store, Cloud(), list(calls), now=NOW + timedelta(minutes=minute), fetcher=fetcher
            )
        assert calls == {"securex": 1, "dollarhouse": 11, "kambista": 3}
        assert len(store.archive_page()) == 4
        assert store.status("kambista")["last_success"] == NOW + timedelta(minutes=10)
        assert store.status("dollarhouse")["last_success"] == NOW + timedelta(minutes=10)
        assert store.status("securex")["next_due"] == NOW + timedelta(minutes=15)


def test_minute_captures_persist_each_price_change(tmp_path):
    from dataclasses import replace

    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    cloud = Cloud()
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        for minute in range(3):
            value = replace(
                observation("dollarhouse", NOW + timedelta(minutes=minute)),
                buy=Decimal("3.43") + Decimal(minute) / 1000,
            )
            collect_once(
                store,
                cloud,
                ["dollarhouse"],
                now=value.observed_at,
                fetcher=lambda *a, row=value: [row],
            )
        assert len(store.archive_page()) == len(cloud.rows) == 3


@pytest.mark.parametrize("delay", [timedelta(minutes=4), timedelta(hours=6)])
def test_minute_rollout_preserves_existing_due_times(tmp_path, delay):
    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    path = tmp_path / "fx.sqlite"
    with Store(path, OWNER) as store:
        store.save("dollarhouse", [observation("dollarhouse", NOW)], NOW + delay, attempted_at=NOW)
    with Store(path, OWNER) as store:
        collect_once(
            store,
            Cloud(),
            ["dollarhouse"],
            now=NOW + timedelta(minutes=1),
            fetcher=lambda *a: pytest.fail("persisted cooldown was bypassed"),
        )
        assert store.status("dollarhouse")["next_due"] == NOW + delay
        result = collect_once(
            store,
            Cloud(),
            ["dollarhouse"],
            now=NOW + delay,
            fetcher=lambda s, c, n, *a: [observation(s, n)],
        )
        assert result["seen"] == 1
        assert store.status("dollarhouse")["next_due"] == NOW + delay + timedelta(seconds=55)


@pytest.mark.parametrize("absolute", [False, True])
def test_delayed_rate_limit_starts_cooldown_at_response(tmp_path, monkeypatch, absolute):
    from email.utils import format_datetime

    import httpx

    from app.services.fx.collector import collect_once
    from app.services.fx.store import Store

    current = NOW
    header = format_datetime(NOW + timedelta(seconds=120), usegmt=True) if absolute else "60"

    def respond(request):
        nonlocal current
        current = NOW + timedelta(seconds=25)
        return httpx.Response(429, headers={"Retry-After": header})

    original = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda: original(transport=httpx.MockTransport(respond)))
    with Store(tmp_path / "fx.sqlite", OWNER) as store:
        collect_once(store, Cloud(), ["rextie"], now=NOW, clock=lambda: current)
        assert not store.due("rextie", NOW + timedelta(seconds=60))
        assert store.status("rextie")["next_due"] == NOW + timedelta(
            seconds=120 if absolute else 85
        )
