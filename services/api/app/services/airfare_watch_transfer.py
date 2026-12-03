"""Read and write portable airfare watch bundles and their snapshot history."""

import gzip
import json
import logging
from collections import deque
from collections.abc import Callable, Iterator

from pydantic import BaseModel

from app.adapters.fares.models import FareSnapshot
from app.services.fare_history import route_stem, snapshot_from_row, snapshot_row

logger = logging.getLogger(__name__)

WATCH_TRANSFER_APP = "edicius-hq"
WATCH_TRANSFER_KIND = "airfare-watch"
WATCH_TRANSFER_VERSION = 1


class WatchRouteModel(BaseModel):
    origin: str
    destination: str
    months: list[str]
    currency: str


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


def parse_routes_document(value: object) -> list[WatchRouteModel]:
    if (
        not isinstance(value, dict)
        or value.get("version") != 1
        or not isinstance(value.get("routes"), list)
    ):
        raise ValueError("The watched-routes document is invalid")
    return [_watch_route_from(route) for route in value["routes"]]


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


def encode_watch(
    routes: list[WatchRouteModel],
    exported_at: str,
    iter_snapshots: Callable[[str, str], Iterator[FareSnapshot]],
) -> Iterator[bytes]:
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
            "routes": [route.model_dump() for route in routes],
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
                for snapshot in iter_snapshots(route.origin, route.destination):
                    if not first_snapshot:
                        yield from write(",")
                    first_snapshot = False
                    yield from write(
                        json.dumps(
                            snapshot_row(snapshot),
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


def decode_watch(raw: bytes) -> tuple[list[WatchRouteModel], dict[str, list[FareSnapshot]], int]:
    try:
        content = gzip.decompress(raw) if raw.startswith(b"\x1f\x8b") else raw
        value = json.loads(content.decode("utf-8"))
    except (OSError, EOFError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError("Invalid watch transfer file") from error

    if not isinstance(value, dict):
        raise ValueError("Invalid watch transfer envelope")
    if (
        value.get("app") != WATCH_TRANSFER_APP
        or value.get("kind") != WATCH_TRANSFER_KIND
        or value.get("version") != WATCH_TRANSFER_VERSION
        or not isinstance(value.get("exportedAt"), str)
        or not isinstance(value.get("routes"), list)
        or not isinstance(value.get("history"), dict)
    ):
        raise ValueError("Unsupported watch transfer envelope")
    routes = [_watch_route_from(route) for route in value["routes"]]

    allowed_stems = {route_stem(route.origin, route.destination) for route in routes}
    history: dict[str, list[FareSnapshot]] = {}
    invalid_rows = 0
    for stem, rows in value["history"].items():
        if not isinstance(stem, str) or stem not in allowed_stems or not isinstance(rows, list):
            raise ValueError("Invalid watch transfer history")
        snapshots: list[FareSnapshot] = []
        for row in rows:
            snapshot = snapshot_from_row(row)
            if snapshot is None or route_stem(snapshot.origin, snapshot.destination) != stem:
                invalid_rows += 1
                continue
            snapshots.append(snapshot)
        history[stem] = snapshots
    return routes, history, invalid_rows
