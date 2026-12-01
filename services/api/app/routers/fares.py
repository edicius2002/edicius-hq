"""
Airfare endpoints — Path B.

Prices are public data with a cache and an archive in front of them, so none of
this is user state: the watched routes themselves live in the KV store under
`airfare-routes`, and nothing here reads or writes them. The client sends the
routes it wants collected; this router does not decide which they are.

Wire shapes are camelCase, matching `app.routers.market` and the TypeScript
types that mirror them.
"""

import asyncio
import gzip
import json
import logging
import re
from collections import Counter, deque
from collections.abc import AsyncIterator, Iterator
from datetime import UTC, datetime
from typing import Annotated

import httpx
from fastapi import APIRouter, File, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.adapters.fares.models import FareError, FareInsights, FareOffer, FareQuery, FareSnapshot
from app.adapters.fares.registry import DEFAULT_PROVIDER, PROVIDERS, fetch_offers, normalize_code
from app.config import (
    BUSIEST_DAY_ON_RECORD,
    CALENDAR_POLL_MINUTES,
    MAX_DEPARTURE_HORIZON_DAYS,
    UPSTREAM_TIMEOUT_SECONDS,
)
from app.services import airport_search, kv_store
from app.services.airfare_data import AIRFARE_DATA, HistoryQuery
from app.services.calendar_job import CALENDAR_RUNNER, CalendarPass
from app.services.collection_job import RUNNER, CollectionPass
from app.services.fare_calendar import CALENDAR
from app.services.fare_collector import FareWatch
from app.services.fare_history import _offer_row, _snapshot_from, route_stem
from app.services.fare_spend import read_spend
from app.services.pass_stream import CALENDAR_STREAM, COLLECTION_STREAM
from app.services.sse import KEEP_ALIVE, sse

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/fares", tags=["fares"])

# How many departure months one city pair may name in one call.
#
# This was `MAX_COLLECT_MONTHS` and it counted **routes**, which is not what it
# was named for. The two coincided exactly as long as the client sent one entry
# per (pair, month): a body of twelve entries was twelve months because it could
# not be anything else. A press now sends every month of one route in one call,
# so twelve entries can be one month on twelve pairs or twelve months on one,
# and a bound that cannot tell those apart bounds neither.
#
# **Twelve survives as the value and stops being a choice.** A departure past
# MAX_DEPARTURE_HORIZON_DAYS can never be collected at all, and 330 days touches
# at most twelve calendar months — so a thirteenth month on one pair is not an
# expensive request, it is a request for departures that do not exist as far as
# the provider is concerned. Refusing it here is the same class of refusal as
# `beyond-horizon`, arriving one layer earlier where the client can show it.
#
# What it is emphatically **not** is a cost ceiling. Twelve forced months is
# ~372 board requests and about nineteen minutes of pacing, which is more than
# the busiest day this address has ever sent. What bounds that is the pace and
# the pass lock, and — since the daily ceiling went — nothing else by default. A
# smaller number here would be exactly the unmeasured count that removal threw
# out, re-entered through a door marked "months".
MAX_MONTHS_PER_PAIR = 12

# A history request is allowed to retain every month a route can be watched
# within the provider horizon, but never an unbounded month list.
MAX_HISTORY_SNAPSHOT_MONTHS = 12
_SNAPSHOT_MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")

# There is deliberately no per-call request ceiling here any more — 12.210.
#
# There used to be, and it was forty, and forty was the browser's five-minute
# deadline read backwards rather than a judgement about the upstream: forty
# paced requests is four minutes, leaving the rest of the five for the requests
# themselves. Under 12.110 the owner's two watched months expand to sixty-two
# departures, so the cap meant a full manual refresh took two presses with a
# person in between — a limit imposed by how long a `fetch` waits, on a pass
# that no longer makes anyone wait.
#
# What replaced it was `daily_request_budget()` — a **day's** ceiling rather
# than a pass's, spent as one, with `app.services.fare_budget` keeping the
# running total on disk. That is still the mechanism and it still covers the
# calendar pass below, one address and one day; what changed is that the ceiling
# defaults to none, so a press buys the whole watchlist whenever it arrives and
# only an environment that sets a number brings back the day where it does not.
#
# So no count bounds a press. What does is the pacing and the pass lock, neither
# of which this endpoint can talk its way past: a press that arrives while a
# scheduled pass is running is told so and sends nothing, and one that gets
# through sends its requests three seconds apart like any other pass. Both are
# in `fare_budget`, which is also where the case for the count going away is
# argued against what those two actually protect.

_client: httpx.AsyncClient | None = None


def get_client() -> httpx.AsyncClient:
    global _client
    if _client is None:
        _client = httpx.AsyncClient(timeout=UPSTREAM_TIMEOUT_SECONDS, follow_redirects=True)
    return _client


async def close_client() -> None:
    global _client
    if _client is not None:
        await _client.aclose()
        _client = None


class OfferModel(BaseModel):
    airline: str
    airlineName: str | None
    flightNumber: str | None
    # Local wall clock at the airport, ISO 8601 with no zone. The client must
    # not treat it as UTC; see `FareOffer` for why there is no offset to give.
    departureAt: str
    arrivalAt: str | None
    transfers: int
    durationMinutes: int | None
    price: float | None
    currency: str
    viaPoints: list[str] | None


class InsightsModel(BaseModel):
    """What the provider says this search usually costs."""

    typical: float | None
    usualLow: float | None
    usualHigh: float | None


class SnapshotModel(BaseModel):
    capturedAt: str
    source: str
    origin: str
    destination: str
    flightDate: str
    returnDate: str | None
    currency: str
    insights: InsightsModel | None
    offers: list[OfferModel]


class PricePointModel(BaseModel):
    """
    One day of the provider's own history. Rounded, cheapest only.

    `flightDate` is the departure the figure was quoted for — 12.171. A watched
    month brings back thirty-one of these series at once, and without it the
    client holds 1,914 rows it cannot separate: the same observation date
    appears once per departure, so `date` alone is not a key and the difference
    the client actually wants — how far ahead of departure the price was seen —
    is not computable at all.
    """

    #: `YYYY-MM-DD`. Which departure this figure priced.
    flightDate: str
    #: `YYYY-MM-DD`. When it was priced.
    date: str
    price: float


class AirportModel(BaseModel):
    """Where an IATA code is. Collected free with every search."""

    code: str
    name: str | None
    city: str | None
    country: str | None
    latitude: float
    longitude: float


class WatchHealthModel(BaseModel):
    """
    Whether the collector has been looking, separately from what it found.

    A stretch of the archive with no snapshots means either no price movement
    or no collector, and a series whose gaps are ambiguous is a series nobody
    should trust. These come from the heartbeats, which are written on every
    poll whatever the outcome.
    """

    lastCheckedAt: str | None
    checks: int
    changes: int
    errors: int


class PairReferenceModel(BaseModel):
    """The whole-pair reference computed by the AirfareData store seam."""

    value: float
    dates: int = Field(..., ge=1)


class HistoryResponse(BaseModel):
    origin: str
    destination: str
    snapshots: list[SnapshotModel]
    # The provider's own daily series, kept separate from our snapshots
    # because it is one rounded integer a day with no airline and no time —
    # context for the series rather than part of it.
    baseline: list[PricePointModel]
    health: WatchHealthModel
    # Only the two ends of this route. The client draws a line between them;
    # it has no use for an atlas.
    airports: list[AirportModel]
    # This deliberately remains whole-pair even when snapshots are bounded.
    pairReference: PairReferenceModel | None
    priceDays: list[dict[str, object]] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    providerDays: list[dict[str, object]] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    unsoldDays: list[dict[str, object]] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    retention: dict[str, object] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class SearchResponse(BaseModel):
    origin: str
    destination: str
    flightDate: str
    returnDate: str | None
    source: str
    offers: list[OfferModel]


class RouteBody(BaseModel):
    """
    One watched route as the client holds it: a city pair and a month.

    No `returnDate`, and no `flightDate` — 12.110. The client no longer knows
    which departures exist inside a month, and it should not: expanding one is
    the collector's job because only the collector can also say which of the
    expanded days it decided to leave alone, and why.

    **And no `focusDate` either, since 12.266.** It was the one exception —
    12.130's day inside the month, which changed nothing about what was
    expanded and only decided which departure survived a truncated pass
    (12.134). The client has no focus to send now, so the field goes with it
    rather than staying as a parameter no caller sets in front of an ordering
    nothing can reach. A stale client that still sends the key gets it ignored,
    which is Pydantic's default for an unknown field and is the right answer
    here: the value would have changed only the order of a pass, and the pass
    now orders by distance, which is what 12.111 measured.
    """

    origin: str = Field(..., min_length=3, max_length=3)
    destination: str = Field(..., min_length=3, max_length=3)
    #: `YYYY-MM`. Validated here rather than in the collector so a typo is a
    #: 422 the client can show, not a month that silently expands to nothing.
    month: str = Field(..., pattern=r"^\d{4}-(0[1-9]|1[0-2])$")
    currency: str = "USD"


class CollectBody(BaseModel):
    routes: list[RouteBody]
    #: Poll every departure in the month whether or not its turn has come —
    #: `a-press-collects-the-month-it-is-on`, settling 12.212.
    #:
    #: **Default `False`, so the endpoint's ordinary behaviour is the schedule**
    #: (12.111) and this is a second way in rather than a change to the first. A
    #: caller that sends nothing gets exactly what it got before.
    #:
    #: **And it is refused unless `routes` holds exactly one.** That is the
    #: narrowing the whole decision turns on: 12.212 costed a press at
    #: sixty-two requests and a fifth of the day because it assumed a pass over
    #: the whole watchlist, and a press that can only ever name one route-month
    #: costs thirty-one at the very most. Enforcing it here rather than trusting
    #: the one caller is what makes that a property of the API instead of a
    #: habit of the client.
    force: bool = False


class RouteResultModel(BaseModel):
    origin: str
    destination: str
    flightDate: str
    returnDate: str | None
    ok: bool
    # Whether this look wrote a snapshot. False when the board had not moved,
    # which at a half-hourly cadence is most looks.
    changed: bool
    # Days of provider history folded in — non-zero essentially only the first
    # time a departure is watched.
    seeded: int
    offers: int
    cheapest: float | None
    currency: str | None
    # Present only on a refusal. A route that failed travels beside the ones
    # that worked and says why — decisions 8.8 and 8.41.
    errorCode: str | None
    errorMessage: str | None


class SkippedModel(BaseModel):
    what: str
    reason: str


class CollectResponse(BaseModel):
    """
    A collection pass, whether or not it has finished — 12.210.

    One document answers both the press that starts a pass and every poll that
    follows it. Two shapes were the obvious alternative and would have been
    worse: the client would then have to know which of them it was holding,
    and the interesting moment — a pass half-way through, with four results in
    and fifty-eight to go — is exactly the one neither shape describes on its
    own.

    Everything a finished pass used to say it still says. `results` and
    `skipped` carry the same things they always did, which is what lets the
    client's summary of a finished pass stay the function it already was.
    """

    #: `idle` before anything has ever run, then `running`, then `finished` or
    #: `failed`. `failed` is the pass falling over, not a route being refused —
    #: a refused route travels in `results` with its reason (8.8, 8.41).
    state: str
    #: `null` only while `state` is `idle`.
    startedAt: str | None
    #: `null` until the pass ends.
    finishedAt: str | None
    source: str
    #: What this pass covers, as `"ARI-SCL 2027-03"`. A press whose own route is
    #: missing from here was answered with a pass that was already running
    #: rather than served with one of its own, and the control that pressed has
    #: no other way to tell.
    watching: list[str]
    #: How many departures the pass means to poll in total. `null` until the
    #: plan is settled, which is a different fact from zero.
    polling: int | None
    #: How many of them have come back so far. Equal to `len(results)`, named
    #: because a progress bar wants a number and not a list length.
    completed: int
    collected: int
    changed: int
    failed: int
    results: list[RouteResultModel]
    # Departures deliberately not polled and why. A pass that silently skips
    # half a watchlist reads exactly like a healthy one.
    skipped: list[SkippedModel]
    #: Why the pass fell over, when it did.
    error: str | None


def _offer_model(offer: FareOffer) -> OfferModel:
    return OfferModel(
        airline=offer.airline,
        airlineName=offer.airline_name,
        flightNumber=offer.flight_number,
        departureAt=offer.departure_at,
        arrivalAt=offer.arrival_at,
        transfers=offer.transfers,
        durationMinutes=offer.duration_minutes,
        price=offer.price,
        currency=offer.currency,
        viaPoints=list(offer.via_points) if offer.via_points is not None else None,
    )


def _insights_model(insights: FareInsights | None) -> InsightsModel | None:
    if insights is None:
        return None
    return InsightsModel(
        typical=insights.typical,
        usualLow=insights.usual_low,
        usualHigh=insights.usual_high,
    )


def _snapshot_model(snapshot: FareSnapshot) -> SnapshotModel:
    return SnapshotModel(
        capturedAt=snapshot.captured_at,
        insights=_insights_model(snapshot.insights),
        source=snapshot.source,
        origin=snapshot.origin,
        destination=snapshot.destination,
        flightDate=snapshot.flight_date,
        returnDate=snapshot.return_date,
        currency=snapshot.currency,
        offers=[_offer_model(offer) for offer in snapshot.offers],
    )


#: What `GET /collect` answers before anything has ever been collected. A pass
#: that has never run is a fact, and 404 would make the client special-case an
#: error for the ordinary state of a fresh install.
IDLE = CollectResponse(
    state="idle",
    startedAt=None,
    finishedAt=None,
    source=DEFAULT_PROVIDER,
    watching=[],
    polling=None,
    completed=0,
    collected=0,
    changed=0,
    failed=0,
    results=[],
    skipped=[],
    error=None,
)


def _pass_model(running: CollectionPass) -> CollectResponse:
    report = running.as_report()
    return CollectResponse(
        state=running.state,
        startedAt=running.started_at,
        finishedAt=running.finished_at,
        source=running.source,
        watching=list(running.watching),
        polling=running.polling,
        completed=running.completed,
        collected=report.collected,
        changed=report.changed,
        failed=report.failed,
        error=running.error,
        skipped=[SkippedModel(what=what, reason=reason) for what, reason in report.skipped],
        results=[
            RouteResultModel(
                origin=result.origin,
                destination=result.destination,
                flightDate=result.flight_date,
                returnDate=result.return_date,
                ok=result.ok,
                changed=result.changed,
                seeded=result.seeded,
                offers=result.offers,
                cheapest=result.cheapest,
                currency=result.currency,
                errorCode=result.error_code,
                errorMessage=result.error_message,
            )
            for result in report.results
        ],
    )


def _watches_from(routes: list[RouteBody]) -> list[FareWatch]:
    """
    The body's entries as watches, each (pair, month) once, in the order sent.

    Deduplicated for the reason `calendar_job._watching` deduplicates pairs: a
    body repeating a month would have the pass *name* it twice in `watching`
    while `expand` silently collapses it to one set of departures, so the
    document would promise a caller work the pass was never going to report.

    `dict.fromkeys` rather than a set, so the watchlist order survives — it is
    the order the day is spent down in, and 12.111's truncation depends on it.
    `FareWatch` is a frozen slots dataclass, so it hashes on its fields and this
    works with no model change.
    """
    return list(
        dict.fromkeys(
            FareWatch(
                origin=normalize_code(route.origin),
                destination=normalize_code(route.destination),
                month=route.month,
                currency=route.currency.upper(),
            )
            for route in routes
        )
    )


FARE_ROUTES_KEY = "airfare-routes"
WATCH_TRANSFER_APP = "edicius-hq"
WATCH_TRANSFER_KIND = "airfare-watch"
WATCH_TRANSFER_VERSION = 1


class WatchRouteModel(BaseModel):
    origin: str
    destination: str
    months: list[str]
    currency: str


class WatchImportResponse(BaseModel):
    routesAdded: int
    routesUpdated: int
    observationsImported: int
    observationsSkipped: int
    invalidRows: int


def _month_is_valid(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) == 7
        and value[4] == "-"
        and value[:4].isdigit()
        and value[5:] in {f"{month:02d}" for month in range(1, 13)}
    )


def _watch_route_from(value: object) -> WatchRouteModel:
    if not isinstance(value, dict):
        raise ValueError("Every route must be an object")
    origin = value.get("origin")
    destination = value.get("destination")
    currency = value.get("currency")
    months = value.get("months")
    if (
        not isinstance(origin, str)
        or not isinstance(destination, str)
        or not isinstance(currency, str)
    ):
        raise ValueError("Every route needs origin, destination, and currency strings")
    origin, destination, currency = (
        origin.strip().upper(),
        destination.strip().upper(),
        currency.strip().upper(),
    )
    if not all(len(code) == 3 and code.isalnum() for code in (origin, destination, currency)):
        raise ValueError("Route codes and currency must be three alphanumeric characters")
    if (
        not isinstance(months, list)
        or not months
        or not all(_month_is_valid(month) for month in months)
    ):
        raise ValueError("Every route needs one or more YYYY-MM months")
    return WatchRouteModel(
        origin=origin,
        destination=destination,
        months=sorted(set(months)),
        currency=currency,
    )


def _routes_document(value: object) -> list[WatchRouteModel]:
    if (
        not isinstance(value, dict)
        or value.get("version") != 1
        or not isinstance(value.get("routes"), list)
    ):
        raise ValueError("The watched-routes document is invalid")
    return [_watch_route_from(route) for route in value["routes"]]


def _route_row(route: WatchRouteModel) -> dict[str, object]:
    return {
        "origin": route.origin,
        "destination": route.destination,
        "months": route.months,
        "currency": route.currency,
    }


def _snapshot_row(snapshot: FareSnapshot) -> dict[str, object]:
    return {
        "capturedAt": snapshot.captured_at,
        "source": snapshot.source,
        "origin": snapshot.origin,
        "destination": snapshot.destination,
        "flightDate": snapshot.flight_date,
        "returnDate": snapshot.return_date,
        "currency": snapshot.currency,
        "insights": (
            {
                "typical": snapshot.insights.typical,
                "usualLow": snapshot.insights.usual_low,
                "usualHigh": snapshot.insights.usual_high,
            }
            if snapshot.insights is not None
            else None
        ),
        "offers": [_offer_row(offer) for offer in snapshot.offers],
    }


def _current_routes() -> list[WatchRouteModel]:
    try:
        document = kv_store.get_value(FARE_ROUTES_KEY)
    except HTTPException as error:
        if error.status_code == status.HTTP_404_NOT_FOUND:
            return []
        raise
    try:
        return _routes_document(document)
    except ValueError as error:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from error


class _GzipSink:
    """A tiny file object whose writes are handed to the response iterator."""

    def __init__(self) -> None:
        self.chunks: deque[bytes] = deque()

    def write(self, data: bytes) -> int:
        if data:
            self.chunks.append(data)
        return len(data)

    def flush(self) -> None:
        return None


def _gzip_watch_export(routes: list[WatchRouteModel], exported_at: str) -> Iterator[bytes]:
    sink = _GzipSink()

    def write(value: str) -> Iterator[bytes]:
        archive.write(value.encode("utf-8"))
        while sink.chunks:
            yield sink.chunks.popleft()

    with gzip.GzipFile(fileobj=sink, mode="wb") as archive:
        header = {
            "app": WATCH_TRANSFER_APP,
            "kind": WATCH_TRANSFER_KIND,
            "version": WATCH_TRANSFER_VERSION,
            "exportedAt": exported_at,
            "routes": [_route_row(route) for route in routes],
        }
        yield from write(json.dumps(header, ensure_ascii=False, separators=(",", ":"))[:-1])
        yield from write(',"history":{')
        first_route = True
        for route in routes:
            if not first_route:
                yield from write(",")
            first_route = False
            stem = route_stem(route.origin, route.destination)
            yield from write(json.dumps(stem) + ":[")
            first_snapshot = True
            try:
                for snapshot in AIRFARE_DATA.iter_snapshots(route.origin, route.destination):
                    if not first_snapshot:
                        yield from write(",")
                    first_snapshot = False
                    yield from write(
                        json.dumps(
                            _snapshot_row(snapshot),
                            ensure_ascii=False,
                            separators=(",", ":"),
                        )
                    )
            except OSError:
                logger.warning("fare watch export could not read route %s", stem)
            yield from write("]")
        yield from write("}}")
    while sink.chunks:
        yield sink.chunks.popleft()


@router.get("/watch/export")
def export_watch() -> StreamingResponse:
    routes = _current_routes()
    exported_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
    filename = f"airfare-watch-{exported_at[:10]}.json.gz"
    return StreamingResponse(
        _gzip_watch_export(routes, exported_at),
        media_type="application/gzip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _decode_watch_upload(raw: bytes) -> object:
    try:
        content = gzip.decompress(raw) if raw.startswith(b"\x1f\x8b") else raw
        return json.loads(content.decode("utf-8"))
    except (OSError, EOFError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid watch transfer file"
        ) from error


def _import_payload(
    value: object,
) -> tuple[list[WatchRouteModel], dict[str, list[FareSnapshot]], int]:
    if not isinstance(value, dict):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid watch transfer envelope"
        )
    if (
        value.get("app") != WATCH_TRANSFER_APP
        or value.get("kind") != WATCH_TRANSFER_KIND
        or value.get("version") != WATCH_TRANSFER_VERSION
        or not isinstance(value.get("exportedAt"), str)
        or not isinstance(value.get("routes"), list)
        or not isinstance(value.get("history"), dict)
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="Unsupported watch transfer envelope"
        )
    try:
        routes = [_watch_route_from(route) for route in value["routes"]]
    except ValueError as error:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from error

    allowed_stems = {route_stem(route.origin, route.destination) for route in routes}
    history: dict[str, list[FareSnapshot]] = {}
    invalid_rows = 0
    for stem, rows in value["history"].items():
        if not isinstance(stem, str) or stem not in allowed_stems or not isinstance(rows, list):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid watch transfer history"
            )
        snapshots: list[FareSnapshot] = []
        for row in rows:
            snapshot = _snapshot_from(json.dumps(row))
            if snapshot is None or route_stem(snapshot.origin, snapshot.destination) != stem:
                invalid_rows += 1
                continue
            snapshots.append(snapshot)
        history[stem] = snapshots
    return routes, history, invalid_rows


@router.post("/watch/import", response_model=WatchImportResponse)
async def import_watch(file: Annotated[UploadFile, File(...)]) -> WatchImportResponse:
    raw = await file.read()
    imported_routes, imported_history, invalid_rows = _import_payload(_decode_watch_upload(raw))
    current_routes = _current_routes()
    by_pair = {(route.origin, route.destination): route for route in current_routes}
    routes_added = 0
    routes_updated = 0
    merged_routes = list(current_routes)
    for route in imported_routes:
        existing = by_pair.get((route.origin, route.destination))
        if existing is None:
            merged_routes.append(route)
            by_pair[(route.origin, route.destination)] = route
            routes_added += 1
            continue
        months = sorted(set(existing.months) | set(route.months))
        if months != existing.months:
            updated = existing.model_copy(update={"months": months})
            merged_routes[merged_routes.index(existing)] = updated
            by_pair[(route.origin, route.destination)] = updated
            routes_updated += 1

    rows = [_route_row(route) for route in merged_routes]
    try:
        airport_search.validate_watch_airports(
            rows, [_route_row(route) for route in current_routes]
        )
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error

    imported = AIRFARE_DATA.import_snapshots(
        snapshot for snapshots in imported_history.values() for snapshot in snapshots
    )
    kv_store.put_value(
        FARE_ROUTES_KEY,
        {"version": 1, "routes": rows},
    )
    if imported.imported:
        report = await asyncio.to_thread(AIRFARE_DATA.sync_incremental)
        if report.status == "failed":
            logger.warning("Airfare watch import could not synchronize its replica")
    return WatchImportResponse(
        routesAdded=routes_added,
        routesUpdated=routes_updated,
        observationsImported=imported.imported,
        observationsSkipped=imported.skipped,
        invalidRows=invalid_rows,
    )


@router.get("/history", response_model=HistoryResponse)
def get_history(
    origin: str = Query(..., min_length=3, max_length=3),
    destination: str = Query(..., min_length=3, max_length=3),
    departure: str | None = Query(
        None,
        min_length=7,
        max_length=10,
        description=(
            "Which departures the baseline and the health figures cover, as a "
            "prefix: 2027-03 for a watched month, 2027-03-09 for one day. "
            "Snapshots ignore departure and may be bounded separately by snapshotMonth."
        ),
    ),
    since: str | None = Query(None, description="Inclusive capturedAt prefix, e.g. 2026-08"),
    until: str | None = Query(None, description="Inclusive capturedAt prefix"),
    snapshot_month: Annotated[
        list[str] | None,
        Query(
            alias="snapshotMonth",
            description="Repeated watched departure months in YYYY-MM form for bounding snapshots",
        ),
    ] = None,
) -> HistoryResponse:
    origin, destination = normalize_code(origin), normalize_code(destination)
    snapshot_months = tuple(dict.fromkeys(snapshot_month or ()))
    if any(_SNAPSHOT_MONTH.fullmatch(month) is None for month in snapshot_months):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="snapshotMonth must be YYYY-MM",
        )
    if len(snapshot_months) > MAX_HISTORY_SNAPSHOT_MONTHS:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"At most {MAX_HISTORY_SNAPSHOT_MONTHS} unique snapshotMonth values are allowed",
        )
    try:
        history = AIRFARE_DATA.history(
            HistoryQuery(
                origin,
                destination,
                departure=departure,
                snapshot_months=snapshot_months,
                since=since,
                until=until,
            )
        )
    except OSError as error:
        # An unreadable existing archive is not an empty history. Keep it
        # retryable for the client and avoid leaking filesystem details.
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Fare history is temporarily unavailable",
        ) from error
    return HistoryResponse(
        origin=origin,
        destination=destination,
        snapshots=[_snapshot_model(snapshot) for snapshot in history.snapshots],
        baseline=[
            PricePointModel(flightDate=point.flight_date, date=point.date, price=point.price)
            for point in history.baseline
        ],
        airports=[
            AirportModel(
                code=airport.code,
                name=airport.name,
                city=airport.city,
                country=airport.country,
                latitude=airport.latitude,
                longitude=airport.longitude,
            )
            for airport in history.airports
        ],
        health=WatchHealthModel(
            lastCheckedAt=history.health.last_checked_at,
            checks=history.health.checks,
            changes=history.health.changes,
            errors=history.health.errors,
        ),
        pairReference=(
            PairReferenceModel(
                value=history.pair_reference.value,
                dates=history.pair_reference.dates,
            )
            if history.pair_reference is not None
            else None
        ),
        priceDays=list(history.price_days) if history.price_days is not None else None,
        providerDays=list(history.provider_days) if history.provider_days is not None else None,
        unsoldDays=list(history.unsold_days) if history.unsold_days is not None else None,
        retention=history.retention,
    )


class CalendarPointModel(BaseModel):
    """
    One departure date, the cheapest fare on it, and when that fare was seen.

    `price` is `null` when the provider answered about the date and had nothing
    to sell. A date absent from the list altogether was never answered for —
    the two are different facts and the window below is what tells them apart.

    `observedAt` is not decoration. The horizon below is assembled from every
    curve on disk, so two prices side by side can be days apart in age, and a
    client that drew them alike would be showing a stale figure as today's.
    """

    departureDate: str
    price: float | None
    #: When this date's price was collected. Compare it against the horizon's
    #: own `capturedAt` to tell an inherited price from a fresh one.
    observedAt: str


class CalendarHorizonModel(BaseModel):
    """
    The whole booking horizon, assembled from every curve stored for the pair.

    Shaped exactly as one collected curve is — a window and one price per
    departure date inside it — and deliberately so: it is what a reader of the
    year wants and what this endpoint has always served. What it is not is a
    single observation, which is why every price carries its own stamp.
    """

    #: **The freshest price in `prices`**, and only that. It does not describe
    #: the dates around it — those carry their own `observedAt` — and a client
    #: that spreads this stamp over the whole window is claiming a freshness
    #: most of it may not have. See `FareCalendar.horizon` for why this reading
    #: was chosen over "the newest curve that contributed".
    capturedAt: str
    source: str
    currency: str
    #: The window this answer covers: the newest curve's near end, and the far
    #: end of whichever curve reached furthest. A date inside it and missing
    #: from `prices` was answered for by no collection at all.
    fromDate: str
    toDate: str
    prices: list[CalendarPointModel]


class CalendarResponse(BaseModel):
    origin: str
    destination: str
    #: Every departure date any stored curve answered for, or `null` when this
    #: pair has never been collected.
    #:
    #: This field was `latest` and held the newest curve alone. The name went
    #: with the behaviour rather than outliving it: a merged answer called
    #: "latest" would be telling a client that every price in it is the newest,
    #: which is the one thing this change exists to stop it believing.
    horizon: CalendarHorizonModel | None
    health: WatchHealthModel


@router.get("/calendar", response_model=CalendarResponse)
def get_calendar(
    origin: str = Query(..., min_length=3, max_length=3),
    destination: str = Query(..., min_length=3, max_length=3),
) -> CalendarResponse:
    """
    What every departure date out to the horizon costs, as last collected.

    The counterpart to `/history`, and deliberately a different endpoint rather
    than a field on it. `/history` answers "what has this route done over time"
    for the month somebody watches; this answers "which day of which month is
    cheap" for all eleven they do not. One is a series of boards, the other is
    one number a day with no carrier and no times, and serving them together
    would invite a client to draw them on one axis.

    **One answer built from every stored curve, not the newest one served
    whole** — `a-curve-fills-what-newer-lost`. This used to be
    `CALENDAR.latest()`, and a curve can be shorter than the one before it:
    since 12.245 a refused far window is walked back and only the answered part
    is kept, so a collection that ran into a refusal took months off the chart
    while the longer curve sat on disk beside it. `FareCalendar.horizon` is
    where the merge and its refusals are argued; the payload is still one price
    per departure date and is bounded by the same window it always was, because
    the near end comes from the newest curve and old dates are not carried
    forward.

    Still one curve's worth of dates rather than a series of curves. Nothing
    here reads the history of a single date over time, and three hundred points
    times a year of collections is not a payload to ship on speculation.
    """
    origin, destination = normalize_code(origin), normalize_code(destination)
    calendar = AIRFARE_DATA.calendar(origin, destination)
    horizon = calendar.horizon
    return CalendarResponse(
        origin=origin,
        destination=destination,
        horizon=(
            None
            if horizon is None
            else CalendarHorizonModel(
                capturedAt=horizon.captured_at,
                source=horizon.source,
                currency=horizon.currency,
                fromDate=horizon.start,
                toDate=horizon.end,
                prices=[
                    CalendarPointModel(
                        departureDate=point.departure_date,
                        price=point.price,
                        observedAt=point.observed_at,
                    )
                    for point in horizon.prices
                ],
            )
        ),
        health=WatchHealthModel(
            lastCheckedAt=calendar.health.last_checked_at,
            checks=calendar.health.checks,
            changes=calendar.health.changes,
            errors=calendar.health.errors,
        ),
    )


class AirportsResponse(BaseModel):
    airports: list[AirportModel]


@router.get("/airports", response_model=AirportsResponse)
def get_airports(codes: Annotated[list[str] | None, Query()] = None) -> AirportsResponse:
    """
    Every airport the archive has ever seen, with coordinates.

    The map draws one arc per watched route, so it needs both ends of all of
    them at once — the per-route history call only knows about its own two.
    The normal entries are collected free from searches themselves. Requested
    intermediate stops that have never been searched directly fall back to the
    bundled IATA coordinate reference; it never replaces provider coordinates
    already in the archive.
    """
    known = AIRFARE_DATA.airports([normalize_code(code) for code in codes or []])
    return AirportsResponse(
        airports=[
            AirportModel(
                code=airport.code,
                name=airport.name,
                city=airport.city,
                country=airport.country,
                latitude=airport.latitude,
                longitude=airport.longitude,
            )
            for airport in sorted(known.values(), key=lambda a: a.code)
        ]
    )


class AirportMatchModel(BaseModel):
    code: str
    city: str
    country: str
    name: str


class AirportSearchResponse(BaseModel):
    query: str
    matches: list[AirportMatchModel]


@router.get("/airports/search", response_model=AirportSearchResponse)
def search_airports(
    q: str = Query("", description="What has been typed so far"),
    limit: int = Query(airport_search.DEFAULT_LIMIT, ge=1, le=25),
) -> AirportSearchResponse:
    """
    Airports matching what is being typed, best match first.

    Separate from `/airports`, which lists only what the archive has actually
    collected. This one searches every airport with scheduled service, so a
    route can be added to somewhere nobody has watched yet.

    Server-side because the table is 71 kB gzipped: bundling it would roughly
    double the airfare page for a feature most visits never touch, and it
    costs about a kilobyte a keystroke here.
    """
    return AirportSearchResponse(
        query=q,
        matches=[
            AirportMatchModel(
                code=match.code, city=match.city, country=match.country, name=match.name
            )
            for match in airport_search.search(q, limit)
        ],
    )


@router.get("/search", response_model=SearchResponse)
async def search(
    origin: str = Query(..., min_length=3, max_length=3),
    destination: str = Query(..., min_length=3, max_length=3),
    flightDate: str = Query(..., min_length=10, max_length=10),
    returnDate: str | None = Query(None, min_length=10, max_length=10),
    currency: str = Query("USD", min_length=3, max_length=3),
    provider: str = Query(DEFAULT_PROVIDER),
) -> SearchResponse:
    """
    One live look at a route. Nothing is archived.

    Separate from `/collect` on purpose: adding a route to the watchlist should
    be able to show what it costs right now without putting an off-schedule
    point into a series whose whole value is being evenly spaced.
    """
    if provider not in PROVIDERS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown provider {provider!r}")

    query = FareQuery(
        origin=normalize_code(origin),
        destination=normalize_code(destination),
        flight_date=flightDate,
        return_date=returnDate,
        currency=currency.upper(),
    )
    try:
        offers = await fetch_offers(get_client(), query, provider=provider)
    except FareError as error:
        # 404 for "there are no flights", 502 for "the provider let us down".
        # The client renders those differently and cannot if both are 500.
        code = (
            status.HTTP_404_NOT_FOUND if error.code == "no-offers" else status.HTTP_502_BAD_GATEWAY
        )
        raise HTTPException(code, detail={"code": error.code, "message": error.message}) from error

    return SearchResponse(
        origin=query.origin,
        destination=query.destination,
        flightDate=query.flight_date,
        returnDate=query.return_date,
        source=provider,
        offers=[_offer_model(offer) for offer in offers],
    )


@router.post("/collect", response_model=CollectResponse, status_code=status.HTTP_202_ACCEPTED)
async def collect_routes(
    body: CollectBody,
    provider: str = Query(DEFAULT_PROVIDER),
) -> CollectResponse:
    """
    Start collecting the departures inside these watched months that are due.

    **This returns as soon as the pass has started, not when it has finished**
    — 12.210, superseding the synchronous half of 12.90. It answers 202 and a
    `running` document; `GET /collect` is where the rest of the story is. The
    pass itself is unchanged in every respect that touches the upstream: same
    order, same schedule, same one-at-a-time loop at the same gap.

    What it buys is that a pass no longer has to fit inside a browser's
    patience. `MAX_COLLECT_REQUESTS` was forty because five minutes of `fetch`
    divided by six seconds is forty, which made a sixty-two-departure watchlist
    a two-press job for a reason that had nothing to do with fares. There is no
    ceiling here now beyond the request budget.

    **This runs the schedule unless the body says otherwise** — 12.111 for the
    default, `a-press-collects-the-month-it-is-on` for the exception, which
    settles 12.212. With no `force` the pass declines every departure whose last
    look is younger than its own interval and says so on the row, exactly as it
    has since 12.111. With `force`, one route-month's departures are all polled
    whatever the cadence would have said, because a reader who presses has
    decided they do not believe the last look and 21:04 answering `31 not-due`
    after a 14:41 pass is the complaint 12.212 reproduced.

    **What `force` does not buy is a bigger press.** It is refused with anything
    other than exactly one route, so the most it can cost is one month —
    thirty-one board requests, a twentieth of the day. That bound is the reason
    the cost objection in 12.212 does not carry: it was costing a pass over the
    whole watchlist.

    **And it buys nothing against the budget or the lock.** The pass still reads
    the day's ledger before every request and still stops at `over-budget`; it
    still takes the pass lock before it plans and still reports
    `another-pass-is-running` when a scheduled pass holds it. Both come back as
    ordinary skipped reasons the row already renders.

    A press that arrives while a pass is running gets that pass rather than a
    second one, because the gap in `fare_collector` paces a loop and two loops
    would halve it without anyone deciding to. That is also the guard a repeated
    press meets: the second click starts nothing.
    """
    if provider not in PROVIDERS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown provider {provider!r}")
    if not body.routes:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No routes to collect")
    months_per_pair = Counter(
        (normalize_code(route.origin), normalize_code(route.destination)) for route in body.routes
    )
    crowded = [pair for pair, count in months_per_pair.items() if count > MAX_MONTHS_PER_PAIR]
    if crowded:
        origin, destination = crowded[0]
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"{origin}-{destination} names {months_per_pair[(origin, destination)]} months; "
            f"the limit is {MAX_MONTHS_PER_PAIR}, which is every month the "
            f"{MAX_DEPARTURE_HORIZON_DAYS}-day booking horizon reaches",
        )
    # The flat cap on entries is gone with `MAX_COLLECT_MONTHS`: it bounded
    # nothing coherent once one entry stopped meaning one month, and it would
    # have refused over HTTP what `scripts/fares-collect.py` hands the collector
    # by hand every fifteen minutes — the whole watchlist at once.
    if body.force and len(months_per_pair) != 1:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"A forced collection covers one city pair; {len(months_per_pair)} were sent. "
            "Every month of one route may travel in one call — a second route may not.",
        )

    return _pass_model(
        RUNNER.start(
            _watches_from(body.routes),
            provider=provider,
            client=get_client(),
            force=body.force,
        )
    )


@router.get("/collect", response_model=CollectResponse)
def collect_progress() -> CollectResponse:
    """
    How the current pass is getting on, or how the last one ended.

    The same document `POST /collect` answers with, which is the whole point:
    a client that can read the press's answer can read this one, and the
    summary it builds for a finished pass is the function it already had.
    """
    return _current_pass()


def _current_pass() -> CollectResponse:
    """
    The pass document as it stands, for whoever is asking.

    Named because two endpoints now render it — the poll above and the stream
    below — and they must render the same thing. A stream that built its own
    view of a pass would be a second answer to the question `GET /collect`
    already answers, which is the drift the frame docstring is about.
    """
    running = RUNNER.current()
    return IDLE if running is None else _pass_model(running)


# Declared after `GET /collect`, and the two do not collide: both are literal
# paths with no parameter in them, so FastAPI matches `/collect/stream` exactly
# and never reaches the shorter route. See the note above `/calendar/collect`
# for what stops being true the moment anybody adds a parameterised sibling.
@router.get("/collect/stream")
async def stream_collection(request: Request) -> StreamingResponse:
    """
    A collection pass as it unfolds, pushed — `a-pass-is-pushed-not-polled`.

    The same shape as `/api/market/stream` and for the same reasons — 8.19:
    server-sent events rather than a socket, because this direction is the only
    one carrying anything and an `EventSource` reconnects by itself. Nothing in
    a frame names a provider (8.3); `source` is the same word `/collect` has
    always answered with.

    **What replaces what.** `GET /collect` used to be asked every two seconds by
    every row that had pressed. That poll is cheap — it reads memory and reaches
    no upstream — and it stays as the client's fallback, so this is an
    improvement rather than a dependency. What it could never do is the third
    thing: a pass is minutes long, the charts read `GET /history`, and that
    endpoint answers with **every** snapshot for the city pair — measured on this
    archive at 91 snapshots, ~327 kB, plus 1,846 baseline points at ~123 kB, and
    growing without bound. Polling *that* every two seconds to keep a chart fresh
    would trade a frozen page for 21 MB of refetching per four-minute pass, so
    the archive's queries were only ever refreshed when the pass ended — and a
    reader watching four minutes of nothing reloads the page, which is the
    complaint this exists to answer.

    **Two events, and both are documents this API already defines.**

    - `pass` carries `CollectResponse`, byte for byte the thing `GET /collect`
      answers with. The client's summary of a pass, its "whose pass is this"
      check and its progress bar are the functions they already were.
    - `snapshot` carries `SnapshotModel`, byte for byte an element of
      `HistoryResponse.snapshots`. It is sent only for a look that actually
      **wrote**, which on a half-hourly cadence is a minority of looks.

    Both are the existing models rather than thinner cousins, and that is the
    decision rather than an implementation detail. `tick_payload` in the market
    router is the same idea done the other way — a shape invented for the socket
    — and it drifted: the socket emitted an `EXTENDED` market state the browser
    had no branch for, because one question was being answered in two places. A
    frame that is the REST model cannot drift from the REST model.

    The first `pass` frame is sent before anything is waited for, so a tab that
    connects halfway through a pass is caught up rather than left waiting for
    the next departure — and a tab that connects to an idle machine is told so
    at once instead of sitting silent for twenty seconds.
    """

    async def events() -> AsyncIterator[str]:
        # Subscribed *before* the catch-up frame is rendered, so a departure
        # that lands between the two is queued rather than lost. The `with` is
        # what makes that true — see `PassBroadcast.subscribe`, where doing it
        # the other way left a hole exactly one document-render wide.
        with COLLECTION_STREAM.subscribe() as updates:
            yield sse("pass", _current_pass().model_dump(mode="json"))
            # No timeout around this iteration — the broadcast does its own
            # waiting and reports silence as a falsy update. `asyncio.wait_for`
            # around `anext` delivers its cancellation *into* the generator,
            # which runs the `finally`, unsubscribes and ends the response; the
            # market stream paid roughly 150 reconnects an hour for that before
            # it was found.
            async for update in updates:
                if await request.is_disconnected():
                    return
                if not update:
                    yield KEEP_ALIVE
                    continue
                for snapshot in update.items:
                    yield sse("snapshot", _snapshot_model(snapshot).model_dump(mode="json"))
                if update.moved:
                    yield sse("pass", _current_pass().model_dump(mode="json"))

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            # Nginx buffers by default, which would hold a departure until the
            # buffer filled — the exact latency this endpoint exists to remove.
            "X-Accel-Buffering": "no",
        },
    )


# --------------------------------------------------------- collecting a curve --


class CalendarCollectBody(BaseModel):
    """
    One city pair to collect the whole horizon for.

    No month, and that is the difference from `RouteBody` rather than an
    omission: a curve covers every departure date out to the booking horizon in
    one observation, so the month a reader happens to watch is not a key here
    and naming one would suggest it narrowed something.
    """

    origin: str = Field(..., min_length=3, max_length=3)
    destination: str = Field(..., min_length=3, max_length=3)
    #: Absent means USD, matching `RouteBody`. Optional rather than defaulted in
    #: the schema because the caller adding a route may genuinely not have
    #: picked one yet, and `null` says that where `"USD"` would claim it did.
    currency: str | None = None
    #: Collect this pair's curve whether or not the cadence says its turn has
    #: come — `a-press-collects-the-month-it-is-on`, 12.212, reaching the one
    #: cadence it had not.
    #:
    #: **Default `False`, so the endpoint's ordinary behaviour is the schedule**
    #: and this is a second way in rather than a change to the first. The
    #: scheduled script, the command line and every client written before this
    #: field existed reach `collect_calendars` exactly as they did.
    #:
    #: **And it is one city pair by construction, which is why there is no check
    #: beside it.** `CollectBody.force` is refused with anything but one route,
    #: because that body carries a list and the bound 12.212 turns on has to be
    #: the API's rather than one client's habit. This body carries one origin and
    #: one destination, so the same bound is the schema's — a press here cannot
    #: name a second pair to force. The refusal that would catch a caller
    #: crossing it lives in `collect_calendars`, which is the function the
    #: scheduled pass hands a whole watchlist to.
    force: bool = False


class CalendarResultModel(BaseModel):
    """
    What one city pair's curve collection came back with.

    `dates` and `priced` are two figures rather than one because they answer
    different questions: how much of the horizon was answered for at all, and
    how much of it has anything to sell. A year where every day came back
    priceless is a real answer and reads nothing like a year we never reached.
    """

    origin: str
    destination: str
    ok: bool
    #: Whether this look wrote a curve. False when nothing in the year moved,
    #: which on a daily cadence is most looks.
    changed: bool
    dates: int
    priced: int
    cheapest: float | None
    cheapestOn: str | None
    currency: str | None
    #: Upstream requests spent on this pair. Two, unless a window was refused
    #: before the second one was asked for.
    requests: int
    # Present only on a refusal. A pair that failed travels beside the ones
    # that worked and says why — decisions 8.8 and 8.41.
    errorCode: str | None
    errorMessage: str | None


class CalendarCollectResponse(BaseModel):
    """
    A calendar pass, whether or not it has finished.

    Deliberately close to `CollectResponse`, so a client that reads one press's
    answer reads this one the same way — but it counts in its own units and
    that is the one place the two deliberately part. `polling` and its
    `completed` are departures; this pass polls no departures at all. What it
    spends is **requests** and what it achieves is **windows priced**, and
    since 12.245 those are not the same number, because a far window the
    provider refuses is asked for again with a nearer end.

    That distinction is the whole reason the four figures below are four and
    not one. A pass measured live on 2026-08-21 sent three requests over twenty
    seconds to price two windows; a client told only "running" for the whole of
    it cannot tell a retry from a hang.
    """

    #: `idle` before anything has ever run, then `running`, then `finished` or
    #: `failed`. `failed` is the pass falling over, not a provider refusing a
    #: pair — a refused pair travels in `results` with its reason (8.8, 8.41).
    state: str
    #: `null` only while `state` is `idle`.
    startedAt: str | None
    #: `null` until the pass ends.
    finishedAt: str | None
    source: str
    #: What this pass covers, as `"LIM-SCL"`. A press whose own pair is missing
    #: from here was answered with a pass that was already running rather than
    #: served with one of its own, and the control that pressed has no other
    #: way to tell.
    watching: list[str]
    #: How many pairs have come back so far. Equal to `len(results)`, named
    #: because a caller wants a number and not a list length.
    completed: int
    #: How many date windows this pass means to price — the pairs it found due
    #: times the windows the horizon is cut into. `null` until the plan settles,
    #: which is a different fact from zero: zero is every pair already collected
    #: inside its cadence, and a bar drawn at zero for the other one would be
    #: claiming a denominator that does not exist yet. Same contract as
    #: `CollectResponse.polling`, in this pass's own units.
    windows: int | None
    #: Windows that have come back. The numerator for `windows`.
    windowsPriced: int
    #: Upstream requests sent so far. Above `windowsPriced` whenever a window
    #: was refused and walked back.
    requests: int
    #: Departure dates priced so far, across every window that has landed.
    dates: int
    collected: int
    changed: int
    failed: int
    results: list[CalendarResultModel]
    # Pairs deliberately not polled and why — most often `not-due`, because a
    # curve is collected once a day and a route added twice in an afternoon is
    # asking for the second one for nothing. A pass that silently skipped them
    # would read exactly like one that collected them.
    skipped: list[SkippedModel]
    #: Why the pass fell over, when it did.
    error: str | None


#: What `GET /calendar/collect` answers before any curve has ever been
#: collected. Same reasoning as `IDLE` above: never having run is a fact about a
#: fresh install, and 404 would make the client special-case an error to
#: describe it.
CALENDAR_IDLE = CalendarCollectResponse(
    state="idle",
    startedAt=None,
    finishedAt=None,
    source=DEFAULT_PROVIDER,
    watching=[],
    completed=0,
    windows=None,
    windowsPriced=0,
    requests=0,
    dates=0,
    collected=0,
    changed=0,
    failed=0,
    results=[],
    skipped=[],
    error=None,
)


def _calendar_pass_model(running: CalendarPass) -> CalendarCollectResponse:
    report = running.as_report()
    return CalendarCollectResponse(
        state=running.state,
        startedAt=running.started_at,
        finishedAt=running.finished_at,
        source=running.source,
        watching=list(running.watching),
        completed=running.completed,
        windows=running.windows,
        windowsPriced=running.windows_priced,
        requests=running.requests,
        dates=running.dates,
        collected=report.collected,
        changed=report.changed,
        failed=report.failed,
        error=running.error,
        skipped=[SkippedModel(what=what, reason=reason) for what, reason in report.skipped],
        results=[
            CalendarResultModel(
                origin=result.origin,
                destination=result.destination,
                ok=result.ok,
                changed=result.changed,
                dates=result.dates,
                priced=result.priced,
                cheapest=result.cheapest,
                cheapestOn=result.cheapest_on,
                currency=result.currency,
                requests=result.requests,
                errorCode=result.error_code,
                errorMessage=result.error_message,
            )
            for result in report.results
        ],
    )


# Declared after `GET /calendar`, and the two do not collide: both are literal
# paths with no parameter in them, so FastAPI matches `/calendar/collect`
# exactly and never reaches the shorter route. The pair is kept together and
# spelled out here because that stops being true the moment anyone adds a
# `/calendar/{something}` above it — a parameterised route declared first would
# swallow `collect` as its parameter and the failure would be a 422 about a
# route code, not a missing endpoint.
@router.post(
    "/calendar/collect",
    response_model=CalendarCollectResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
async def collect_calendar(
    body: CalendarCollectBody,
    provider: str = Query(DEFAULT_PROVIDER),
) -> CalendarCollectResponse:
    """
    Start collecting this city pair's whole-horizon curve.

    **This returns as soon as the pass has started, not when it has finished.**
    It answers 202 and a `running` document; `GET /calendar/collect` is where
    the rest of the story is. The pass itself is the same one the scheduled
    script runs — same windows, same order, same gap between requests.

    What it is for is the moment a route is added to the watchlist. Until a
    curve exists the eleven months the reader did not pick are blank, and the
    only thing that has ever filled them is a command line on a timer, so the
    chart stayed empty until the next scheduled pass happened to run. This lets
    the press that adds the route ask for its curve.

    **It still runs the schedule rather than bypassing it, with two
    exceptions.** A pair whose curve was collected within
    `CALENDAR_POLL_MINUTES` comes back in `skipped` as `not-due` and no request
    is spent, which is the correct answer to "collect this again" ten minutes
    after collecting it — a fare eleven months out moves by a median 1.7% a day,
    so the second look would cost two requests to confirm the first. The row
    says so instead of the pass quietly doing nothing, so a caller can tell a
    declined press from a broken one.

    **The second exception is `force`**, and it is a caller saying it does not
    believe the curve on disk — `a-press-collects-the-month-it-is-on`, 12.212,
    which `POST /api/fares/collect` has had since it was settled and this one
    had no version of. It is bounded to one city pair by the body itself, which
    carries one origin and one destination; `collect_calendars` refuses it for
    anything wider. What it does *not* get past is the request budget or the
    pass lock, both of which come back as the ordinary skipped reasons a row
    already renders — `over-budget`, `another-pass-is-running`.

    The first exception is a pair with **no curve on disk at all**, which is always
    due. The cadence is measured from the last *look*, not from the last curve,
    and a look that failed counts — so the first collection of a brand-new route
    refusing once left that route with nothing to draw and no second attempt for
    a day, which was observed happening against the live provider the first time
    this endpoint was pointed at it. Deciding it here rather than inside `due`
    is deliberate: the scheduled pass is right to leave a failing route alone
    until tomorrow, because nobody is waiting for it. Here somebody just added
    the route and is looking at the empty chart. Each attempt still costs a
    human pressing "Add route", so this cannot loop.

    A press that arrives while a pass is running gets that pass rather than a
    second one, because the gap in `fare_collector` paces a loop and two loops
    would halve it without anyone deciding to.
    """
    if provider not in PROVIDERS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"Unknown provider {provider!r}")

    watch = FareWatch(
        origin=normalize_code(body.origin),
        destination=normalize_code(body.destination),
        # A calendar pass is keyed by city pair and never reads the month —
        # `collect_calendars` folds every watch on a pair into one collection
        # because one curve already covers every month. Empty rather than
        # today's month, which would be a fact nobody stated and which would
        # read, to anyone debugging, as though the horizon started there.
        # A second watch type carrying only a pair was the alternative and
        # would have bought a class whose sole difference is a field this
        # collector already ignores.
        month="",
        currency=(body.currency or "USD").upper(),
    )
    # Nothing on disk means nothing for the cadence to protect, so the pass is
    # allowed regardless of when we last looked. `due` compares against
    # `every_minutes`, and zero makes every elapsed time long enough.
    nothing_yet = CALENDAR.latest(watch.origin, watch.destination) is None
    return _calendar_pass_model(
        CALENDAR_RUNNER.start(
            [watch],
            provider=provider,
            client=get_client(),
            every_minutes=0 if nothing_yet else CALENDAR_POLL_MINUTES,
            # Kept apart from the line above rather than folded into it, though
            # a `force` would reach the same collection through a zero cadence.
            # The two are different claims: an empty store is a fact about the
            # cadence — there is nothing for it to protect — while `force` is a
            # reader overruling a cadence that is working. Collapsing them would
            # leave the collector unable to say which of the two brought it
            # here, and that is the sentence a log of a busy day needs.
            force=body.force,
        )
    )


@router.get("/calendar/collect", response_model=CalendarCollectResponse)
def collect_calendar_progress() -> CalendarCollectResponse:
    """
    How the current calendar pass is getting on, or how the last one ended.

    The same document `POST /calendar/collect` answers with, for the same
    reason the board pair share theirs: a client that can read the press's
    answer can read this one without knowing which of the two it holds.
    """
    return _current_calendar_pass()


def _current_calendar_pass() -> CalendarCollectResponse:
    """The curve pass as it stands, for both the poll above and the stream below."""
    running = CALENDAR_RUNNER.current()
    return CALENDAR_IDLE if running is None else _calendar_pass_model(running)


@router.get("/calendar/collect/stream")
async def stream_calendar_collection(request: Request) -> StreamingResponse:
    """
    A booking-horizon pass as it unfolds, pushed.

    The board pass's twin, minus the half it has no use for. There is no
    `snapshot` event here and there is nothing missing: a board pass writes a
    file per departure and a chart draws each one as it lands, whereas a
    horizon pass writes **one** curve at the very end of the pair, so the only
    thing to fetch afterwards is the whole of `GET /calendar` — which the row
    already does when the pass stops.

    What did turn out to be missing is the middle. This endpoint used to carry
    only the two moments a pass has by definition, on the argument that a curve
    is one pair and two requests with no halfway point. Measured live on
    2026-08-21 that pass was three requests and twenty seconds, because a far
    window was refused and walked back (12.245) — so the `pass` frames now carry
    windows priced, requests spent and dates so far, and a row watching one can
    draw it rather than print an unchanging sentence for twenty seconds.

    The chart still refreshes from `GET /calendar` when the pass ends, as it
    did: a curve is a few hundred points collected once a day per pair, which is
    nothing like the unbounded `/history` payload that made pushing the board's
    snapshots worth the trouble.
    """

    async def events() -> AsyncIterator[str]:
        with CALENDAR_STREAM.subscribe() as updates:
            yield sse("pass", _current_calendar_pass().model_dump(mode="json"))
            async for update in updates:
                if await request.is_disconnected():
                    return
                if update.moved:
                    yield sse("pass", _current_calendar_pass().model_dump(mode="json"))
                else:
                    yield KEEP_ALIVE

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# ------------------------------------------------------ what the day has cost --


class SpendKindModel(BaseModel):
    """How many of the day's requests one kind of look accounts for."""

    #: `board` or `calendar`, as the ledger wrote it. Passed through rather than
    #: validated against a list: an old file holding a word this build does not
    #: know is a thing to show, not a 500.
    kind: str
    requests: int


class SpendResponse(BaseModel):
    """
    What this address has already sent today — `spend-is-read-back-not-only-written`.

    The ledger has been written since `a-day-is-what-the-budget-bounds` and read
    by nothing but the budget. That was tolerable while a pass was pressed and
    watched; it stops being tolerable the moment a scheduler runs one every
    fifteen minutes, because the first visible sign of a pass spending badly
    would then be Google declining to answer at all — from an address 12.9 says
    cannot be swapped for another.

    **What is left out.** The ledger holds one line per request with a timestamp
    and the route it went on, so a curve of the day and a table per route are
    both available. Neither is here. A per-route table is as long as the
    watchlist and is a second watchlist on a page that already has one; the file
    is where somebody actually tuning a cadence should look, and it says so in
    `RequestLedger.spend`. What survives is the facts a reader can act on — how
    much, out of what and how much is left where anything says so, and when the
    day turns over — plus the split between boards and calendars, which is the
    one breakdown that says *which half* of the collector to go and look at. Two
    of those four went optional when the ceiling did, and the shape did not
    otherwise move.
    """

    #: The day these figures are about, `YYYY-MM-DD`, in **UTC** — the ledger
    #: names its files after the UTC date, so this is not the reader's today
    #: everywhere and must not be rendered as though it were.
    day: str
    #: When the count starts again, as an instant. Derivable from `day` only by
    #: a client that knows the zone; sent rather than left to be guessed.
    resetsAt: str
    #: Requests recorded today, or `null` when the ledger cannot be read.
    #: **`null` is not zero.** A client that renders it as `0` would be drawing a
    #: quiet morning over a collector whose own record of itself is broken —
    #: and, where a `ceiling` is set, over a stopped one, because an unknown day
    #: is treated as fully spent and nothing will collect until it can be read.
    spent: int | None
    #: The day's ceiling, or `null` when there is none — **which is the
    #: default**. Never zero, and `null` must not be rendered as one: no ceiling
    #: means every due departure is polled, the opposite of a day with nothing
    #: left. `config.py` records why a count nobody had measured stopped
    #: bounding a pass, and what does bound one instead.
    ceiling: int | None
    #: What a pass starting now could still spend, or `null` when no ceiling
    #: leaves anything to be left of. Zero on an unreadable ledger under a
    #: ceiling, which is `DailyBudget`'s own answer rather than a second opinion.
    remaining: int | None
    #: The most this address has ever sent in one day, measured. **With no
    #: ceiling this is the only number on the wire a reader can judge `spent`
    #: against**, which is why it is sent unconditionally. It is a high-water
    #: mark and not a limit, and a client drawing it as one — a gauge, a
    #: percentage, a bar that fills towards it — would be reinventing precisely
    #: the unmeasured maximum that was removed.
    busiestOnRecord: int
    #: Requests by kind, largest first. Can sum to less than `spent`: the total
    #: is counted in lines and this is parsed, and a line a crash cut in half is
    #: still a request that left. Empty on a day with no file and on one that
    #: cannot be read.
    kinds: list[SpendKindModel]


@router.get("/spend", response_model=SpendResponse)
def get_spend() -> SpendResponse:
    """
    Today's request spend, for a page that is not otherwise told.

    A poll rather than a frame on `/collect/stream`, and that is the decision
    rather than the easy option. The stream carries a pass, exists only while
    one is running, and in the browser is opened by a row that pressed and
    closed when its pass ends — so the passes it could report are exactly the
    ones somebody was already watching. The passes this endpoint is for are the
    other ninety-six: unattended, on a schedule, with the page shut. A figure
    that only moved while a stream was open would be freshest precisely when it
    mattered least.

    It reads one file of one short line per request sent today and touches no
    upstream, which is what makes asking for it on a timer honest.
    """
    reading = read_spend()
    return SpendResponse(
        day=reading.day.isoformat(),
        resetsAt=reading.resets_at.isoformat(),
        spent=reading.spent,
        ceiling=reading.ceiling,
        remaining=reading.remaining,
        busiestOnRecord=BUSIEST_DAY_ON_RECORD,
        kinds=[SpendKindModel(kind=kind.kind, requests=kind.requests) for kind in reading.kinds],
    )
