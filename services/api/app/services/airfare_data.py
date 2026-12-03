"""Airfare archive reads, imports, and replica synchronization."""

from __future__ import annotations

import logging
import threading
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from decimal import Decimal
from hashlib import sha256
from pathlib import Path
from typing import cast

from app.adapters.fares.models import Airport, FareSnapshot
from app.config import (
    airfare_data_backend,
    airfare_sync_backend,
    airfare_sync_enabled,
    local_data_dir,
)
from app.services import airport_coordinates
from app.services.airfare_errors import (
    AirfareRemoteError,
    AirfareRemoteUnavailable,
)
from app.services.airfare_retention import DepartureSummary, weighted_median
from app.services.airfare_retention_gate import guarded_fare_reader
from app.services.airfare_retention_store import RetentionStore
from app.services.airfare_sync import AirfareSync, DatasetManifest, SourceManifest, SyncReport
from app.services.fare_calendar import CALENDAR, FareCalendar, Horizon
from app.services.fare_history import HISTORY, BaselinePoint, FareHistory, route_stem
from app.services.neon_airfare import NeonAirfare

logger = logging.getLogger(__name__)

_SYNC_LOCK = threading.Lock()
_IMPORT_ROUTE_LOCKS_GUARD = threading.Lock()
_IMPORT_ROUTE_LOCKS: dict[str, threading.Lock] = {}
_SYNC_DATASETS = (
    "snapshots",
    "baseline",
    "calendar",
    "board_checks",
    "calendar_checks",
    "airports",
    "documents",
)
_EMPTY_SYNC_DIGEST = sha256(b"").hexdigest()


@dataclass(frozen=True, slots=True)
class WatchHealth:
    last_checked_at: str | None
    checks: int
    changes: int
    errors: int


@dataclass(frozen=True, slots=True)
class PairReferenceSummary:
    value: float
    dates: int


@dataclass(frozen=True, slots=True)
class HistoryQuery:
    origin: str
    destination: str
    departure: str | None = None
    snapshot_months: tuple[str, ...] = ()
    since: str | None = None
    until: str | None = None


@dataclass(frozen=True, slots=True)
class HistoryRead:
    origin: str
    destination: str
    snapshots: tuple[FareSnapshot, ...]
    baseline: tuple[BaselinePoint, ...]
    health: WatchHealth
    airports: tuple[Airport, ...]
    pair_reference: PairReferenceSummary | None
    price_days: tuple[dict[str, object], ...] | None = None
    provider_days: tuple[dict[str, object], ...] | None = None
    unsold_days: tuple[dict[str, object], ...] | None = None
    retention: dict[str, object] | None = None


@dataclass(frozen=True, slots=True)
class CalendarRead:
    origin: str
    destination: str
    horizon: Horizon | None
    health: WatchHealth


@dataclass(frozen=True, slots=True)
class ImportSnapshotsResult:
    """The local authoritative watch-import outcome."""

    imported: int
    skipped: int


class AirfareData:
    """Read local fare archives and synchronize their Neon replica."""

    def __init__(
        self,
        history: FareHistory = HISTORY,
        calendar: FareCalendar = CALENDAR,
        *,
        remote: NeonAirfare | None = None,
        source_root: Path | None = None,
        sync: AirfareSync | None = None,
    ) -> None:
        self._history = history
        self._calendar = calendar
        self._remote = remote
        self._source_root = local_data_dir() if source_root is None else source_root
        self._sync = AirfareSync(self._source_root, remote) if sync is None else sync

    def disconnect(self) -> None:
        with _SYNC_LOCK:
            if self._remote is not None:
                self._remote.disconnect()

    def airports(self, codes: Sequence[str]) -> dict[str, Airport]:
        """All provider airports plus coordinate-only fallbacks for requested unknown codes."""
        known = self._history.airports()
        for code in codes:
            normalized = code.upper()
            if normalized in known:
                continue
            point = airport_coordinates.coordinates().get(normalized)
            if point is not None:
                known[normalized] = Airport(normalized, None, None, None, point[0], point[1])
        return known

    def iter_snapshots(self, origin: str, destination: str) -> Iterator[FareSnapshot]:
        """Yield all snapshots for a route from the local archive."""
        yield from self.history(HistoryQuery(origin, destination)).snapshots

    def import_snapshots(self, snapshots: Iterable[FareSnapshot]) -> ImportSnapshotsResult:
        """Append only unseen watch observations to the authoritative local journal."""
        # Drain generators before locking so every route has one atomic
        # read/fingerprint/append decision. Process one sorted route at a time:
        # separate facades still run unrelated routes concurrently without multi-lock deadlocks.
        grouped: dict[str, list[FareSnapshot]] = {}
        for snapshot in snapshots:
            grouped.setdefault(route_stem(snapshot.origin, snapshot.destination), []).append(
                snapshot
            )
        imported = 0
        skipped = 0
        for stem in sorted(grouped):
            route_snapshots = grouped[stem]
            origin = route_snapshots[0].origin
            destination = route_snapshots[0].destination
            with _import_route_lock(stem):
                known = {
                    self._snapshot_identity(existing)
                    for existing in self._history.read(origin, destination)
                }
                for snapshot in route_snapshots:
                    identity = self._snapshot_identity(snapshot)
                    if identity in known:
                        skipped += 1
                        continue
                    self._history.append(snapshot)
                    known.add(identity)
                    imported += 1
        return ImportSnapshotsResult(imported, skipped)

    def sync_incremental(self) -> SyncReport:
        """Serialize same-process replica writes and keep configuration failures bounded."""
        with _SYNC_LOCK:
            try:
                return self._sync.apply("incremental", collect_destination_manifest=False)
            except (AirfareRemoteError, OSError, ValueError):
                return self._failed_sync_report(
                    "Airfare synchronization is unavailable; configure Neon before retrying"
                    if self._remote is None
                    else "Airfare synchronization failed; retry with the retained source journals"
                )

    def sync_manual_route(
        self,
        origin: str,
        destination: str,
        on_progress: Callable[[int, int], None] | None = None,
    ) -> SyncReport:
        """Publish a manual request's route without scanning unrelated history."""
        with _SYNC_LOCK:
            try:
                if on_progress is None:
                    return self._sync.apply_manual_route(origin, destination)
                return self._sync.apply_manual_route(origin, destination, on_progress=on_progress)
            except (AirfareRemoteError, OSError, ValueError):
                return self._failed_sync_report(
                    "Airfare synchronization is unavailable; configure Neon before retrying"
                    if self._remote is None
                    else "Airfare synchronization failed; retry with the retained source journals"
                )

    @guarded_fare_reader(lambda self: self._source_root / "fares")
    def history(self, query: HistoryQuery) -> HistoryRead:
        whole_pair = self._history.read(query.origin, query.destination)
        retention_store = RetentionStore(self._history.directory.parent)
        if retention_store.state()["phase"] != "verified":
            raise AirfareRemoteUnavailable("Airfare retention is pending")
        summaries = retention_store.summaries(query.origin, query.destination)
        selected_summaries = [
            summary
            for summary in summaries
            if query.departure is None or summary.flight_date.startswith(query.departure)
        ]
        snapshots = [
            snapshot
            for snapshot in whole_pair
            if (not query.since or snapshot.captured_at >= query.since)
            and (not query.until or snapshot.captured_at <= query.until)
        ]
        if query.snapshot_months:
            allowed_months = set(query.snapshot_months)
            snapshots = [
                snapshot for snapshot in snapshots if snapshot.flight_date[:7] in allowed_months
            ]
        known_airports = self._history.airports()
        raw_baseline = tuple(
            self._history.read_baseline(query.origin, query.destination, query.departure)
        )
        raw_health = self._health(
            self._history.checks(query.origin, query.destination, query.departure)
        )
        month_buckets = (
            _local_month_buckets(
                query.departure,
                whole_pair,
                raw_baseline,
                selected_summaries,
            )
            if selected_summaries
            and query.departure is not None
            and len(query.departure) == 7
            and not query.since
            and not query.until
            else None
        )
        cutoff = retention_store.read_cutoff()
        month_live = (
            any(snapshot.flight_date.startswith(query.departure) for snapshot in whole_pair)
            if query.departure and len(query.departure) == 7
            else False
        )
        return HistoryRead(
            origin=query.origin,
            destination=query.destination,
            snapshots=tuple(snapshots),
            baseline=raw_baseline,
            health=_merge_summary_health(raw_health, selected_summaries),
            airports=tuple(
                airport
                for code in (query.origin, query.destination)
                if (airport := known_airports.get(code)) is not None
            ),
            pair_reference=self._local_pair_reference(whole_pair, summaries),
            price_days=month_buckets[0] if month_buckets else None,
            provider_days=month_buckets[1] if month_buckets else None,
            unsold_days=month_buckets[2] if month_buckets else None,
            retention={
                "cutoff": cutoff.isoformat(),
                "detailExpired": bool(selected_summaries) and not month_live,
            }
            if cutoff is not None and query.departure and len(query.departure) == 7
            else None,
        )

    def calendar(self, origin: str, destination: str) -> CalendarRead:
        return CalendarRead(
            origin=origin,
            destination=destination,
            horizon=self._calendar.horizon(origin, destination),
            health=self._health(self._calendar.checks(origin, destination)),
        )

    def _local_pair_reference(
        self, snapshots: Iterable[FareSnapshot], summaries: Sequence[DepartureSummary] = ()
    ) -> PairReferenceSummary | None:
        cheapest_by_departure: dict[str, float] = {}
        for snapshot in snapshots:
            prices = [offer.price for offer in snapshot.offers if offer.price is not None]
            if not prices:
                continue
            cheapest = min(prices)
            previous = cheapest_by_departure.get(snapshot.flight_date)
            if previous is None or cheapest < previous:
                cheapest_by_departure[snapshot.flight_date] = cheapest
        for summary in summaries:
            if summary.minimum_price is not None:
                value = float(summary.minimum_price)
                previous = cheapest_by_departure.get(summary.flight_date)
                if previous is None or value < previous:
                    cheapest_by_departure[summary.flight_date] = value
        values = sorted(cheapest_by_departure.values())
        if not values:
            return None
        middle = len(values) // 2
        value = values[middle] if len(values) % 2 else (values[middle - 1] + values[middle]) / 2
        return PairReferenceSummary(float(value), len(values))

    @staticmethod
    def _failed_sync_report(error: str) -> SyncReport:
        return SyncReport(
            "incremental",
            "failed",
            _unavailable_source_manifest(),
            dict.fromkeys(_SYNC_DATASETS, 0),
            error,
        )

    def _snapshot_identity(self, snapshot: FareSnapshot) -> tuple[str, str, str, str]:
        return (
            route_stem(snapshot.origin, snapshot.destination),
            snapshot.flight_date,
            snapshot.captured_at,
            self._history.fingerprint(snapshot),
        )

    @staticmethod
    def _health(checks: Sequence[dict[str, object]]) -> WatchHealth:
        return WatchHealth(
            last_checked_at=str(checks[-1].get("at")) if checks else None,
            checks=len(checks),
            changes=sum(1 for item in checks if item.get("outcome") == "changed"),
            errors=sum(1 for item in checks if item.get("outcome") == "error"),
        )


def _merge_summary_health(raw: WatchHealth, summaries: Sequence[DepartureSummary]) -> WatchHealth:
    checked = [raw.last_checked_at] if raw.last_checked_at else []
    checked.extend(
        str(summary.health["last_checked_at"])
        for summary in summaries
        if summary.health["last_checked_at"] is not None
    )
    return WatchHealth(
        max(checked, default=None),
        raw.checks + sum(cast(int, summary.health["checks"]) for summary in summaries),
        raw.changes + sum(cast(int, summary.health["changes"]) for summary in summaries),
        raw.errors + sum(cast(int, summary.health["errors"]) for summary in summaries),
    )


def _local_month_buckets(
    month: str,
    snapshots: Sequence[FareSnapshot],
    baseline: Sequence[BaselinePoint],
    summaries: Sequence[DepartureSummary],
) -> tuple[
    tuple[dict[str, object], ...], tuple[dict[str, object], ...], tuple[dict[str, object], ...]
]:
    prices: dict[str, Counter[Decimal]] = defaultdict(Counter)
    provider: dict[str, Counter[Decimal]] = defaultdict(Counter)
    unsold: Counter[str] = Counter()
    for summary in summaries:
        for day, frequencies in summary.price_days.items():
            prices[day].update({Decimal(price): count for price, count in frequencies})
        for day, frequencies in summary.provider_days.items():
            provider[day].update({Decimal(price): count for price, count in frequencies})
        unsold.update(summary.unsold_days)
    for snapshot in snapshots:
        if not snapshot.flight_date.startswith(month):
            continue
        offers = [offer.price for offer in snapshot.offers if offer.price is not None]
        if offers:
            prices[snapshot.captured_at[:10]][Decimal(str(min(offers)))] += 1
        else:
            unsold[snapshot.captured_at[:10]] += 1
    for point in baseline:
        provider[point.date][Decimal(str(point.price))] += 1

    def buckets(values: dict[str, Counter[Decimal]]) -> tuple[dict[str, object], ...]:
        result = []
        for day, frequencies in sorted(values.items()):
            if not frequencies:
                continue
            median = weighted_median(frequencies)
            assert median is not None
            result.append(
                {
                    "key": day,
                    "low": float(min(frequencies)),
                    "high": float(max(frequencies)),
                    "middle": float(median),
                    "count": sum(frequencies.values()),
                }
            )
        return tuple(result)

    return (
        buckets(prices),
        buckets(provider),
        tuple({"key": day, "count": count} for day, count in sorted(unsold.items())),
    )


def _import_route_lock(stem: str) -> threading.Lock:
    with _IMPORT_ROUTE_LOCKS_GUARD:
        return _IMPORT_ROUTE_LOCKS.setdefault(stem, threading.Lock())


def _unavailable_source_manifest() -> SourceManifest:
    def empty_dataset() -> DatasetManifest:
        return DatasetManifest(0, 0, 0, _EMPTY_SYNC_DIGEST, {})

    return SourceManifest(
        snapshots=empty_dataset(),
        baseline=empty_dataset(),
        calendar=empty_dataset(),
        board_checks=empty_dataset(),
        calendar_checks=empty_dataset(),
        airports=empty_dataset(),
        documents=empty_dataset(),
    )


def _configured_airfare_data() -> AirfareData:
    airfare_data_backend()
    remote = None
    if airfare_sync_enabled():
        airfare_sync_backend()
        remote = NeonAirfare.from_environment()
    root = local_data_dir()
    return AirfareData(
        remote=remote, source_root=root, sync=AirfareSync(root, remote, baseline_batch_size=500)
    )


AIRFARE_DATA = _configured_airfare_data()
