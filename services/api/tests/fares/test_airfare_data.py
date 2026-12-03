"""Local Airfare archive reads, imports, and replica synchronization."""

import logging
import threading
from pathlib import Path
from unittest.mock import Mock

import pytest

from app.adapters.fares.models import Airport, CalendarPrice, FareOffer, FareSnapshot, PricePoint
from app.services.airfare_data import AirfareData, HistoryQuery
from app.services.airfare_errors import AirfareRemoteUnavailable
from app.services.airfare_retention_store import RetentionStore
from app.services.airfare_sync import AirfareSync, SyncReport
from app.services.fare_calendar import CalendarCurve, FareCalendar
from app.services.fare_history import FareHistory

MARCH_CAPTURE = "2026-09-15T00:00:00+00:00"
APRIL_CAPTURE = "2026-09-16T00:00:00+00:00"


def snapshot(
    *,
    captured_at: str = MARCH_CAPTURE,
    flight_date: str = "2027-03-01",
    price: float | None = 100,
    origin: str = "AQP",
    destination: str = "LIM",
) -> FareSnapshot:
    return FareSnapshot(
        captured_at=captured_at,
        source="google-flights",
        origin=origin,
        destination=destination,
        flight_date=flight_date,
        return_date=None,
        currency="USD",
        offers=[
            FareOffer(
                airline="LA",
                airline_name="LATAM",
                flight_number="LA123",
                departure_at=f"{flight_date}T12:00:00",
                arrival_at=f"{flight_date}T13:30:00",
                transfers=0,
                duration_minutes=90,
                price=price,
                currency="USD",
                via_points=None,
            )
        ],
    )


def snapshot_row(item: FareSnapshot) -> dict[str, object]:
    offer = item.offers[0]
    return {
        "capturedAt": item.captured_at,
        "source": item.source,
        "origin": item.origin,
        "destination": item.destination,
        "flightDate": item.flight_date,
        "returnDate": item.return_date,
        "currency": item.currency,
        "insights": None,
        "offers": [
            {
                "airline": offer.airline,
                "airlineName": offer.airline_name,
                "flightNumber": offer.flight_number,
                "departureAt": offer.departure_at,
                "arrivalAt": offer.arrival_at,
                "transfers": offer.transfers,
                "durationMinutes": offer.duration_minutes,
                "price": offer.price,
                "currency": offer.currency,
                # This field is deliberately absent in old archive documents.
            }
        ],
    }


def test_local_history_merges_departed_summary_with_future_price_buckets(tmp_path: Path):
    from datetime import date

    history = FareHistory(tmp_path / "fares")
    calendar = FareCalendar(tmp_path / "fares/calendar")
    history.append(snapshot(captured_at=MARCH_CAPTURE, flight_date="2020-01-01", price=10))
    history.append(snapshot(captured_at=MARCH_CAPTURE, flight_date="2020-01-31", price=30))
    for departure, price in (("2020-01-01", 10), ("2020-01-31", 30)):
        history.merge_baseline(
            "AQP",
            "LIM",
            departure,
            [PricePoint(date="2026-09-01", price=price)],
            source="google-flights",
            currency="USD",
        )
        history.record_check("AQP", "LIM", departure, at=MARCH_CAPTURE, outcome="changed")
    store = RetentionStore(tmp_path)
    store.compact_route("AQP", "LIM", date(2020, 1, 2))
    store.write_state({"phase": "verified", "cutoff": "2020-01-02"})

    result = AirfareData(history, calendar, source_root=tmp_path).history(
        HistoryQuery("AQP", "LIM", departure="2020-01")
    )
    assert [item.flight_date for item in result.snapshots] == ["2020-01-31"]
    assert result.price_days == (
        {"key": "2026-09-15", "low": 10.0, "high": 30.0, "middle": 20.0, "count": 2},
    )
    assert result.provider_days == (
        {"key": "2026-09-01", "low": 10.0, "high": 30.0, "middle": 20.0, "count": 2},
    )
    assert result.health.checks == 2
    assert result.pair_reference is not None and result.pair_reference.value == 20
    assert result.retention == {"cutoff": "2020-01-02", "detailExpired": False}

    store.compact_route("AQP", "LIM", date(2020, 2, 1))
    store.write_state({"phase": "verified", "cutoff": "2020-02-01"})
    expired = AirfareData(history, calendar, source_root=tmp_path).history(
        HistoryQuery("AQP", "LIM", departure="2020-01")
    )
    assert expired.snapshots == ()
    assert expired.price_days == result.price_days
    assert expired.provider_days == result.provider_days
    assert expired.pair_reference == result.pair_reference
    assert expired.retention == {"cutoff": "2020-02-01", "detailExpired": True}


@pytest.fixture
def archive(tmp_path: Path) -> tuple[Path, FareHistory, FareCalendar]:
    fares = tmp_path / "fares"
    history = FareHistory(fares)
    calendar = FareCalendar(fares / "calendar")
    history.append(snapshot())
    history.append(snapshot(captured_at=APRIL_CAPTURE, flight_date="2027-04-01", price=300))
    history.merge_baseline(
        "AQP",
        "LIM",
        "2027-03-01",
        [PricePoint(date="2026-09-01", price=150)],
        source="google-flights",
        currency="USD",
    )
    history.merge_baseline(
        "AQP",
        "LIM",
        "2027-04-01",
        [PricePoint(date="2026-09-01", price=350)],
        source="google-flights",
        currency="USD",
    )
    history.record_check("AQP", "LIM", "2027-03-01", at=MARCH_CAPTURE, outcome="changed", offers=1)
    history.record_check(
        "AQP", "LIM", "2027-04-01", at=APRIL_CAPTURE, outcome="error", error_code="refused"
    )
    history.merge_airports(
        [
            Airport("AQP", "Rodríguez Ballón", "Arequipa", "Peru", -16.34, -71.58),
            Airport("LIM", "Jorge Chávez", "Lima", "Peru", -12.02, -77.11),
        ]
    )
    calendar.append(
        CalendarCurve(
            captured_at=MARCH_CAPTURE,
            source="google-flights",
            origin="AQP",
            destination="LIM",
            currency="USD",
            start="2027-03-01",
            end="2027-03-03",
            prices=[
                CalendarPrice("2027-03-01", None),
                CalendarPrice("2027-03-03", 90),
            ],
        )
    )
    calendar.record_check("AQP", "LIM", at=MARCH_CAPTURE, outcome="error", error_code="refused")
    return tmp_path, history, calendar


def test_unreadable_local_archive_keeps_the_existing_logged_empty_behavior(tmp_path, caplog):
    fares = tmp_path / "fares"
    fares.mkdir()
    (fares / "AQP-LIM.jsonl").write_text('{"bad": true}\n', encoding="utf-8")
    remote = Mock()
    data = AirfareData(
        FareHistory(fares), FareCalendar(fares / "calendar"), remote=remote, source_root=tmp_path
    )

    with caplog.at_level(logging.ERROR):
        answer = data.history(HistoryQuery("AQP", "LIM"))

    assert answer.snapshots == ()
    assert "format has probably changed" in caplog.text
    assert caplog.text.count("format has probably changed") == 1
    remote.rpc.assert_not_called()


def test_import_snapshots_appends_only_new_watch_observations(archive):
    root, history, calendar = archive
    data = AirfareData(history, calendar, source_root=root)
    imported = snapshot(captured_at="2026-09-17T00:00:00+00:00", price=180.0)

    first = data.import_snapshots([imported, imported])
    second = data.import_snapshots([imported])

    assert (first.imported, first.skipped) == (1, 1)
    assert (second.imported, second.skipped) == (0, 1)
    assert [item.captured_at for item in data.iter_snapshots("AQP", "LIM")] == [
        MARCH_CAPTURE,
        APRIL_CAPTURE,
        "2026-09-17T00:00:00+00:00",
    ]


def test_two_data_facades_atomically_dedupe_one_watch_import(archive):
    root, _, calendar = archive
    first_read_started = threading.Event()
    second_read_started = threading.Event()
    release_first_read = threading.Event()
    reads_lock = threading.Lock()

    class PausedFirstReadHistory(FareHistory):
        def __init__(self, directory):
            super().__init__(directory)
            self.reads = 0

        def read(self, *args, **kwargs):
            with reads_lock:
                read_number = self.reads
                self.reads += 1
            if read_number == 0:
                first_read_started.set()
                release_first_read.wait(timeout=2)
            elif read_number == 1:
                second_read_started.set()
            return super().read(*args, **kwargs)

    history = PausedFirstReadHistory(root / "fares")
    imported = snapshot(captured_at="2026-09-17T00:00:00+00:00", price=180.0)
    first = AirfareData(history, calendar, source_root=root)
    second = AirfareData(history, calendar, source_root=root)
    results: list[object] = []
    one = threading.Thread(target=lambda: results.append(first.import_snapshots([imported])))
    two = threading.Thread(target=lambda: results.append(second.import_snapshots([imported])))

    one.start()
    assert first_read_started.wait(timeout=1)
    two.start()
    try:
        assert not second_read_started.wait(timeout=0.2)
    finally:
        release_first_read.set()
        one.join(timeout=2)
        two.join(timeout=2)

    assert not one.is_alive() and not two.is_alive()
    assert sum(result.imported for result in results) == 1
    assert sum(result.skipped for result in results) == 1
    assert len(history.read("AQP", "LIM")) == 3


def test_different_watch_routes_do_not_wait_for_each_others_import_lock(archive):
    root, history, calendar = archive
    first_read_started = threading.Event()
    release_first_read = threading.Event()
    other_route_done = threading.Event()

    class BlockingRouteHistory(FareHistory):
        def read(self, origin, destination, **kwargs):
            if (origin, destination) == ("AQP", "LIM"):
                first_read_started.set()
                release_first_read.wait(timeout=2)
            return super().read(origin, destination, **kwargs)

    locked_history = BlockingRouteHistory(history.directory)
    first = AirfareData(locked_history, calendar, source_root=root)
    second = AirfareData(locked_history, calendar, source_root=root)
    one = threading.Thread(
        target=lambda: first.import_snapshots(
            [snapshot(captured_at="2026-09-17T00:00:00+00:00", price=180.0)]
        )
    )
    two = threading.Thread(
        target=lambda: (
            second.import_snapshots(
                [
                    snapshot(
                        captured_at="2026-09-17T00:00:00+00:00",
                        origin="LIM",
                        destination="SCL",
                    )
                ]
            ),
            other_route_done.set(),
        )
    )

    one.start()
    assert first_read_started.wait(timeout=1)
    two.start()
    try:
        assert other_route_done.wait(timeout=1)
    finally:
        release_first_read.set()
        one.join(timeout=2)
        two.join(timeout=2)

    assert not one.is_alive() and not two.is_alive()


def test_complete_same_route_input_is_one_atomic_import_transaction(archive):
    root, _, calendar = archive
    history = FareHistory(root / "isolated-fares")
    first_snapshot = snapshot(captured_at="2026-09-17T00:00:00+00:00", price=180.0)
    second_snapshot = snapshot(captured_at="2026-09-18T00:00:00+00:00", price=190.0)
    first_yielded = threading.Event()
    release_second = threading.Event()
    first_results: list[object] = []
    first = AirfareData(history, calendar, source_root=root)
    second = AirfareData(history, calendar, source_root=root)

    def snapshots():
        yield first_snapshot
        first_yielded.set()
        assert release_second.wait(timeout=2)
        yield second_snapshot

    importing = threading.Thread(
        target=lambda: first_results.append(first.import_snapshots(snapshots()))
    )
    importing.start()
    assert first_yielded.wait(timeout=1)
    try:
        second_result = second.import_snapshots([second_snapshot])
    finally:
        release_second.set()
        importing.join(timeout=2)

    assert not importing.is_alive()
    assert sum(result.imported for result in [*first_results, second_result]) == 2
    assert sum(result.skipped for result in [*first_results, second_result]) == 1
    assert len(history.read("AQP", "LIM")) == 2


def test_first_batch_sync_failure_preserves_local_source_and_cursor(archive):
    root, history, calendar = archive

    class FailingRemote:
        def upsert(self, *args, **kwargs):
            raise AirfareRemoteUnavailable("secret-that-must-not-escape")

    before = (root / "fares" / "AQP-LIM.jsonl").read_bytes()
    data = AirfareData(
        history,
        calendar,
        source_root=root,
        sync=AirfareSync(root, FailingRemote()),
    )

    report = data.sync_incremental()

    assert report.status == "failed"
    assert "secret-that-must-not-escape" not in (report.error or "")
    assert (root / "fares" / "AQP-LIM.jsonl").read_bytes() == before
    assert not (root / "fares" / "sync" / "cursors.json").exists()


def test_unconfigured_sync_is_a_failed_facade_report_without_secret_leakage(archive):
    root, history, calendar = archive
    data = AirfareData(history, calendar, source_root=root)

    report = data.sync_incremental()

    assert report.status == "failed"
    assert report.error == "Airfare synchronization is unavailable; configure Neon before retrying"


def test_manual_route_facade_passes_explicit_scope_and_sanitizes_failures(archive):
    root, history, calendar = archive
    sync = Mock()
    data = AirfareData(history, calendar, source_root=root, remote=Mock(), sync=sync)
    assert data.sync_manual_route("AQP", "LIM") is sync.apply_manual_route.return_value
    sync.apply_manual_route.assert_called_once_with("AQP", "LIM")
    sync.apply.assert_not_called()
    sync.apply_manual_route.side_effect = ValueError("private archive path")

    report = data.sync_manual_route("AQP", "LIM")

    assert report.status == "failed"
    assert report.error == "Airfare synchronization failed; retry with the retained source journals"


@pytest.mark.parametrize("failure", ["malformed_filename", "unreadable_journal"])
def test_failed_source_scan_returns_a_total_sanitized_sync_report_without_mutation(
    failure, archive
):
    root, history, calendar = archive
    if failure == "malformed_filename":
        (root / "fares" / "invalid.jsonl").write_text('{"bad": true}\n', encoding="utf-8")
    else:
        (root / "fares" / "ZZZ-YYY.jsonl").mkdir()
    before = {
        path.relative_to(root): path.read_bytes() for path in root.rglob("*") if path.is_file()
    }
    remote = Mock()
    data = AirfareData(
        history,
        calendar,
        remote=remote,
        source_root=root,
        sync=AirfareSync(root, remote),
    )

    report = data.sync_incremental()

    assert report.status == "failed"
    assert report.error == "Airfare synchronization failed; retry with the retained source journals"
    assert all(
        manifest.logical_unique == 0
        for manifest in (
            report.source.snapshots,
            report.source.baseline,
            report.source.calendar,
            report.source.board_checks,
            report.source.calendar_checks,
            report.source.airports,
            report.source.documents,
        )
    )
    assert report.uploaded == dict.fromkeys(report.uploaded, 0)
    assert {
        path.relative_to(root): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file() and path != root / "fares/sync/replica.lock"
    } == before
    assert not (root / "fares" / "sync" / "cursors.json").exists()


def test_same_process_sync_calls_block_until_the_current_run_finishes(archive):
    root, history, calendar = archive
    source = AirfareSync(root).scan()
    entered = threading.Event()
    release = threading.Event()
    calls: list[int] = []

    class BlockingSync:
        def apply(self, mode: str, *, collect_destination_manifest: bool = True) -> SyncReport:
            calls.append(len(calls))
            entered.set()
            release.wait(timeout=5)
            return SyncReport("incremental", "complete", source, {}, None)

    first = AirfareData(history, calendar, source_root=root, sync=BlockingSync())
    second = AirfareData(history, calendar, source_root=root, sync=BlockingSync())
    results: list[SyncReport] = []
    one = threading.Thread(target=lambda: results.append(first.sync_incremental()))
    two = threading.Thread(target=lambda: results.append(second.sync_incremental()))

    one.start()
    assert entered.wait(timeout=2)
    two.start()
    assert not threading.Event().wait(0.1)
    assert calls == [0]
    release.set()
    one.join(timeout=2)
    two.join(timeout=2)

    assert not one.is_alive() and not two.is_alive()
    assert [report.status for report in results] == ["complete", "complete"]
    assert calls == [0, 1]
