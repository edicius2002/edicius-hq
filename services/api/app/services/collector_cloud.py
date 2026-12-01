"""The Pi collectors' only service-role Supabase Data API boundary."""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from decimal import Decimal
from math import isfinite
from threading import RLock
from types import MappingProxyType
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID

import httpx

from app.config import CollectorConfig, collector_config, collector_data_backend
from app.services.fx.archive_rows import FxKey, normalize_row, row_key
from app.services.fx.models import HISTORY_START, SOURCES

LOGGER = logging.getLogger(__name__)
_PROJECT_HOST = re.compile(r"^[a-z0-9]+\.supabase\.co$")
_ERROR_CODE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_ROUTE_PAIR = re.compile(r"^[A-Z0-9]{3}-[A-Z0-9]{3}$")
_COLLECTORS = frozenset(
    {"airfare", "airfare-requests", "x-posts", "sentiment", "market", "fx", "seace"}
)
_OPERATIONS = frozenset({"market-bars", "market-search", "airfare-route"})
_PROGRESS_STAGES = frozenset({"queued", "collecting", "syncing"})
_TABLES = frozenset(
    {
        "app_documents",
        "collector_runs",
        "tweet_posts",
        "sentiment_snapshots",
        "market_quotes",
        "market_symbol_catalog",
        "fx_observations",
        "market_bars",
        "seace_records",
        "seace_sync_state",
    }
)
_RPCS = frozenset(
    {
        "claim_collector_request",
        "complete_collector_request",
        "fail_collector_request",
        "merge_market_quote_ticks",
        "update_collector_request_progress",
        "claim_seace_refresh_request",
    }
)


class CollectorCloudError(RuntimeError):
    """A sanitized failure at the collector cloud boundary."""


class CollectorCloudUnavailable(CollectorCloudError):
    """A retryable network, rate-limit, or server failure."""


class CollectorCloudRejected(CollectorCloudError):
    """A non-retryable request, response, or state-transition failure."""


@dataclass(frozen=True, slots=True)
class CollectorRequest:
    id: UUID
    owner_id: UUID
    operation: str
    payload: Mapping[str, Any] = field(repr=False)
    expires_at: datetime
    created_at: datetime | None = None
    claimed_at: datetime | None = None


def _project_url(url: str) -> str:
    try:
        parsed = urlsplit(url)
        hostname = parsed.hostname
        port = parsed.port
    except ValueError:
        raise ValueError("Supabase URL must be an HTTPS project host") from None
    if (
        parsed.scheme != "https"
        or not hostname
        or not _PROJECT_HOST.fullmatch(hostname)
        or parsed.username is not None
        or parsed.password is not None
        or port is not None
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
    ):
        raise ValueError("Supabase URL must be an HTTPS project host")
    return url.rstrip("/")


def _object(value: object, kind: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise CollectorCloudRejected(f"Supabase returned an invalid {kind}")
    return value


def _freeze(value: Any) -> Any:
    """Preserve JSON-shaped read access without allowing request mutation."""
    if isinstance(value, dict):
        return MappingProxyType({key: _freeze(child) for key, child in value.items()})
    if isinstance(value, list):
        return tuple(_freeze(child) for child in value)
    return value


def _utc_timestamp() -> str:
    return datetime.now(UTC).isoformat()


class CollectorCloud:
    """Allowlisted, owner-scoped operations used by the Pi collectors only."""

    def __init__(
        self,
        config: CollectorConfig,
        *,
        transport: httpx.BaseTransport | None = None,
    ) -> None:
        project_url = _project_url(config.url)
        if not config.secret_key:
            raise ValueError("Supabase secret key must not be empty")
        if not isfinite(config.timeout_seconds) or config.timeout_seconds <= 0:
            raise ValueError("Supabase timeout must be positive")
        self._owner_id = config.owner_id
        self._project_url = project_url
        self._client = httpx.Client(
            base_url=f"{project_url}/rest/v1/",
            headers={
                "apikey": config.secret_key,
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
            timeout=config.timeout_seconds,
            transport=transport,
            follow_redirects=False,
        )

    def document(self, key: str) -> dict[str, Any] | None:
        if not isinstance(key, str) or not key:
            raise CollectorCloudRejected("invalid document key")
        rows = self._select("app_documents", {"document_key": f"eq.{key}"})
        if not rows:
            return None
        return _object(rows[0].get("payload"), "document payload")

    @property
    def owner_id(self) -> UUID:
        """The configured owner for rows emitted through this boundary."""
        return self._owner_id

    def documents(self, keys: Sequence[str]) -> dict[str, dict[str, Any]]:
        requested = tuple(dict.fromkeys(keys))
        if not requested:
            return {}
        if any(not isinstance(key, str) or not _ERROR_CODE.fullmatch(key) for key in requested):
            raise CollectorCloudRejected("invalid document key")
        rows = self._select(
            "app_documents",
            {
                "select": "document_key,payload",
                "document_key": f"in.({','.join(requested)})",
            },
        )
        documents: dict[str, dict[str, Any]] = {}
        for row in rows:
            key = row.get("document_key")
            if key not in requested:
                raise CollectorCloudRejected("Supabase returned an invalid document key")
            documents[key] = _object(row.get("payload"), "document payload")
        return documents

    def begin_run(self, collector: str) -> UUID:
        if collector not in _COLLECTORS:
            raise CollectorCloudRejected("invalid collector")
        result = self._insert(
            "collector_runs",
            {"owner_id": str(self._owner_id), "collector": collector, "status": "running"},
        )
        row = self._one_row(result, "collector run")
        try:
            return UUID(str(row["run_id"]))
        except (KeyError, ValueError, TypeError):
            raise CollectorCloudRejected("Supabase returned an invalid collector run") from None

    def finish_run(self, run_id: UUID, records: Mapping[str, int]) -> None:
        values = self._record_values(records)
        timestamp = _utc_timestamp()
        self._update(
            "collector_runs",
            run_id,
            {"status": "complete", "heartbeat_at": timestamp, "completed_at": timestamp, **values},
        )

    def heartbeat_run(self, run_id: UUID, records: Mapping[str, int]) -> None:
        """Advance useful-work health without changing the active run state."""
        self._update(
            "collector_runs",
            run_id,
            {"heartbeat_at": _utc_timestamp(), **self._record_values(records)},
        )

    def fail_run(
        self,
        run_id: UUID,
        code: str,
        *,
        records: Mapping[str, int] | None = None,
        failure_details: dict[str, list[dict[str, str]]] | None = None,
    ) -> None:
        self._validate_error_code(code)
        timestamp = _utc_timestamp()
        self._update(
            "collector_runs",
            run_id,
            {
                "status": "failed",
                "error_code": code,
                "heartbeat_at": timestamp,
                "completed_at": timestamp,
                **(self._record_values(records) if records is not None else {}),
                **({"failure_details": failure_details} if failure_details else {}),
            },
        )

    def upsert_fx(self, rows: Sequence[dict[str, Any]]) -> int:
        return self._upsert("fx_observations", rows, "owner_id,source,effective_at,observed_at")

    def list_fx(self, *, after: FxKey | None = None, limit: int = 500) -> list[dict[str, Any]]:
        """Read one validated page of the owner's retained FX replica history."""
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 1000:
            raise CollectorCloudRejected("invalid FX page size")
        params = {
            "select": "owner_id,source,effective_at,observed_at,buy,sell,context",
            "owner_id": f"eq.{self._owner_id}",
            "effective_at": f"gte.{HISTORY_START.isoformat()}",
            "order": "source.asc,effective_at.asc,observed_at.asc",
            "limit": str(limit),
        }
        if after is not None:
            try:
                if (
                    not isinstance(after, tuple)
                    or len(after) != 3
                    or not all(isinstance(value, str) for value in after)
                    or after[0] not in SOURCES
                ):
                    raise ValueError
                source, effective, observed = row_key(
                    dict(source=after[0], effective_at=after[1], observed_at=after[2])
                )
            except (ValueError, TypeError, OverflowError):
                raise CollectorCloudRejected("invalid FX cursor") from None
            params["or"] = (
                f"(source.gt.{source},and(source.eq.{source},effective_at.gt.{effective}),"
                f"and(source.eq.{source},effective_at.eq.{effective},observed_at.gt.{observed}))"
            )
        result = self._request("GET", "fx_observations", params=params, decimal_numbers=True)
        try:
            if not isinstance(result, list) or len(result) > limit:
                raise ValueError
            return [normalize_row(row, self._owner_id) for row in result]
        except (ValueError, TypeError, OverflowError):
            raise CollectorCloudRejected("Supabase returned invalid FX history") from None

    def upsert_tweets(self, rows: Sequence[dict[str, Any]]) -> int:
        return self._upsert("tweet_posts", rows, "owner_id,handle,post_id")

    def upsert_sentiment(self, row: dict[str, Any]) -> None:
        self._upsert("sentiment_snapshots", [row], "owner_id,source,as_of")

    def upsert_quotes(self, rows: Sequence[dict[str, Any]]) -> int:
        return self._upsert("market_quotes", rows, "owner_id,symbol")

    def merge_quote_ticks(self, rows: Sequence[dict[str, Any]]) -> int:
        if not rows:
            return 0
        payload = []
        for row in rows:
            owned = self._owner_row(row)
            payload.append({key: value for key, value in owned.items() if key != "owner_id"})
        result = self._rpc(
            "merge_market_quote_ticks",
            {"p_owner_id": str(self._owner_id), "p_rows": payload},
        )
        if (
            isinstance(result, bool)
            or not isinstance(result, int)
            or not 0 <= result <= len(payload)
        ):
            raise CollectorCloudRejected("Supabase returned an invalid quote tick count")
        LOGGER.info("collector cloud quote ticks=%d", result)
        return result

    def broadcast_quote_ticks(self, ticks: Sequence[Mapping[str, Any]]) -> int:
        if not ticks:
            return 0
        payload = [dict(tick) for tick in ticks]
        self._request(
            "POST",
            f"{self._project_url}/realtime/v1/api/broadcast/"
            f"market-quotes:{self._owner_id}/events/ticks",
            body={"ticks": payload},
            params={"private": "true"},
        )
        LOGGER.info("collector cloud quote broadcasts=%d", len(payload))
        return len(payload)

    def broadcast_live_bars(self, bars: Sequence[Mapping[str, Any]]) -> int:
        if not bars:
            return 0
        payload = [dict(bar) for bar in bars]
        self._request(
            "POST",
            f"{self._project_url}/realtime/v1/api/broadcast/"
            f"market-quotes:{self._owner_id}/events/bars",
            body={"bars": payload},
            params={"private": "true"},
        )
        LOGGER.info("collector cloud live bar broadcasts=%d", len(payload))
        return len(payload)

    def upsert_bars(self, row: dict[str, Any]) -> None:
        self._upsert("market_bars", [row], "owner_id,symbol,timeframe,extended")

    def publish_symbol_catalog(self, version: str, payload: str) -> None:
        self._upsert(
            "market_symbol_catalog", [{"version": version, "gzip_base64": payload}], "owner_id"
        )

    def list_cached_bars(self) -> list[dict[str, Any]]:
        """Read only cache metadata so the market worker can refresh due series."""
        rows: list[dict[str, Any]] = []
        while True:
            result = self._request(
                "GET",
                "market_bars",
                params={
                    "select": "symbol,timeframe,extended,fetched_at,expires_at",
                    "owner_id": f"eq.{self._owner_id}",
                    "order": "expires_at.asc,symbol.asc,timeframe.asc,extended.asc",
                    "limit": "1000",
                    "offset": str(len(rows)),
                },
            )
            if not isinstance(result, list) or any(not isinstance(row, dict) for row in result):
                raise CollectorCloudRejected("Supabase returned invalid market bar metadata")
            rows.extend(result)
            if len(result) < 1000:
                return rows

    def upsert_seace_records(self, rows: Sequence[dict[str, Any]]) -> int:
        return self._upsert("seace_records", rows, "owner_id,kind,record_key")

    def upsert_seace_sync_state(self, row: dict[str, Any]) -> None:
        self._upsert("seace_sync_state", [row], "owner_id,region,year,kind")

    def claim_seace_refresh_request(self) -> CollectorRequest | None:
        result = self._rpc("claim_seace_refresh_request", {"p_owner_id": str(self._owner_id)})
        if result is None or (isinstance(result, dict) and result.get("request_id") is None):
            return None
        row = self._one_row(result, "SEACE request")
        try:
            request = CollectorRequest(
                id=UUID(str(row["request_id"])),
                owner_id=UUID(str(row["owner_id"])),
                operation=str(row["operation"]),
                payload=_freeze(_object(row["payload"], "SEACE request payload")),
                expires_at=datetime.fromisoformat(str(row["expires_at"]).replace("Z", "+00:00")),
            )
        except (KeyError, TypeError, ValueError):
            raise CollectorCloudRejected("Supabase returned an invalid SEACE request") from None
        if request.owner_id != self._owner_id or request.operation != "seace-refresh":
            raise CollectorCloudRejected("Supabase returned an invalid SEACE request")
        return request

    def claim_request(
        self, operations: Collection[str], *, exclude_pairs: Collection[str] | None = None
    ) -> CollectorRequest | None:
        requested = tuple(operations)
        if (
            not requested
            or len(set(requested)) != len(requested)
            or any(operation not in _OPERATIONS for operation in requested)
        ):
            raise CollectorCloudRejected("invalid collector request operations")
        excluded = tuple(exclude_pairs) if exclude_pairs is not None else None
        if excluded is not None and (
            requested != ("airfare-route",)
            or any(
                not isinstance(pair, str) or not _ROUTE_PAIR.fullmatch(pair) for pair in excluded
            )
        ):
            raise CollectorCloudRejected("invalid excluded Airfare pairs")
        allowed = frozenset(requested)
        arguments: dict[str, Any] = {
            "p_owner_id": str(self._owner_id),
            "p_operations": list(requested),
        }
        if excluded is not None:
            arguments["p_excluded_pairs"] = list(excluded)
        result = self._rpc(
            "claim_collector_request",
            arguments,
        )
        if result is None:
            return None
        row = self._one_row(result, "collector request")
        if row.get("request_id") is None:
            if any(value is not None for value in row.values()):
                raise CollectorCloudRejected("Supabase returned an invalid collector request")
            return None
        try:
            owner_id = UUID(str(row["owner_id"]))
            request = CollectorRequest(
                id=UUID(str(row["request_id"])),
                owner_id=owner_id,
                operation=str(row["operation"]),
                payload=_freeze(_object(row["payload"], "collector request payload")),
                expires_at=datetime.fromisoformat(str(row["expires_at"]).replace("Z", "+00:00")),
                created_at=(
                    datetime.fromisoformat(str(row["created_at"]).replace("Z", "+00:00"))
                    if row.get("created_at") is not None
                    else None
                ),
                claimed_at=(
                    datetime.fromisoformat(str(row["claimed_at"]).replace("Z", "+00:00"))
                    if row.get("claimed_at") is not None
                    else None
                ),
            )
        except (KeyError, TypeError, ValueError):
            raise CollectorCloudRejected("Supabase returned an invalid collector request") from None
        if request.owner_id != self._owner_id or request.operation not in allowed:
            raise CollectorCloudRejected("Supabase returned an invalid collector request")
        return request

    def update_request_progress(self, request_id: UUID, progress: Mapping[str, Any]) -> None:
        value = self._progress(progress)
        self._rpc(
            "update_collector_request_progress",
            {"p_request_id": str(self._uuid(request_id)), "p_progress": value},
        )

    def complete_request(self, request_id: UUID, result: Mapping[str, Any]) -> None:
        self._rpc(
            "complete_collector_request",
            {"p_request_id": str(self._uuid(request_id)), "p_result": self._result(result)},
        )

    def fail_request(self, request_id: UUID, code: str) -> None:
        self._validate_error_code(code)
        self._rpc(
            "fail_collector_request",
            {"p_request_id": str(self._uuid(request_id)), "p_error_code": code},
        )

    def close(self) -> None:
        self._client.close()

    def _select(self, table: str, filters: Mapping[str, str]) -> list[dict[str, Any]]:
        result = self._request(
            "GET",
            table,
            params={"select": "payload", "owner_id": f"eq.{self._owner_id}", **filters},
        )
        if not isinstance(result, list) or any(not isinstance(row, dict) for row in result):
            raise CollectorCloudRejected("Supabase returned an invalid selection")
        return result

    def _insert(self, table: str, row: dict[str, Any]) -> object:
        return self._request("POST", table, body=row, headers={"Prefer": "return=representation"})

    def _upsert(self, table: str, rows: Sequence[dict[str, Any]], conflict: str) -> int:
        if table not in _TABLES or not rows:
            if not rows:
                return 0
            raise CollectorCloudRejected("invalid collector table")
        payload = [self._owner_row(row) for row in rows]
        self._request(
            "POST",
            table,
            body=payload,
            params={"on_conflict": conflict},
            headers={"Prefer": "resolution=merge-duplicates"},
        )
        LOGGER.info("collector cloud rows=%d", len(payload))
        return len(payload)

    def _update(self, table: str, run_id: UUID, body: dict[str, Any]) -> None:
        self._request(
            "PATCH",
            table,
            body=body,
            params={
                "run_id": f"eq.{self._uuid(run_id)}",
                "owner_id": f"eq.{self._owner_id}",
                "status": "eq.running",
            },
        )

    def _rpc(self, name: str, body: dict[str, Any]) -> object:
        if name not in _RPCS:
            raise CollectorCloudRejected("invalid collector RPC")
        return self._request("POST", f"rpc/{name}", body=body)

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: object = None,
        params: Mapping[str, str] | None = None,
        headers: Mapping[str, str] | None = None,
        decimal_numbers: bool = False,
    ) -> object:
        try:
            response = self._client.request(method, path, json=body, params=params, headers=headers)
        except (httpx.TimeoutException, httpx.RequestError):
            raise CollectorCloudUnavailable("Supabase request is unavailable") from None
        if 300 <= response.status_code < 400:
            raise CollectorCloudRejected("Supabase returned an unexpected redirect")
        if response.status_code == 429 or response.status_code >= 500:
            raise CollectorCloudUnavailable(f"Supabase is unavailable ({response.status_code})")
        if response.status_code >= 400:
            raise CollectorCloudRejected(f"Supabase rejected the request ({response.status_code})")
        if not response.content:
            return None
        try:
            return response.json(parse_float=Decimal) if decimal_numbers else response.json()
        except ValueError:
            raise CollectorCloudRejected("Supabase returned invalid JSON") from None

    def _owner_row(self, row: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(row, dict):
            raise CollectorCloudRejected("invalid collector row")
        owner = row.get("owner_id")
        if owner is not None and str(owner) != str(self._owner_id):
            raise CollectorCloudRejected("collector row has a different owner")
        return {**row, "owner_id": str(self._owner_id)}

    @staticmethod
    def _one_row(value: object, kind: str) -> dict[str, Any]:
        if isinstance(value, list) and len(value) == 1:
            return _object(value[0], kind)
        if isinstance(value, dict):
            return value
        raise CollectorCloudRejected(f"Supabase returned an invalid {kind}")

    @staticmethod
    def _uuid(value: UUID) -> UUID:
        if not isinstance(value, UUID):
            raise CollectorCloudRejected("invalid collector identifier")
        return value

    @staticmethod
    def _record_values(records: Mapping[str, int]) -> dict[str, int]:
        try:
            values: dict[str, int] = {
                "records_seen": records["seen"],
                "records_written": records["written"],
                "records_failed": records["failed"],
            }
        except (KeyError, TypeError):
            raise CollectorCloudRejected("invalid collector records") from None
        if any(
            isinstance(value, bool) or not isinstance(value, int) or value < 0
            for value in values.values()
        ):
            raise CollectorCloudRejected("invalid collector records")
        return values

    @staticmethod
    def _validate_error_code(code: str) -> None:
        if not isinstance(code, str) or not _ERROR_CODE.fullmatch(code):
            raise CollectorCloudRejected("invalid collector error code")

    @staticmethod
    def _progress(progress: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(progress, Mapping) or set(progress) != {"stage", "completed", "total"}:
            raise CollectorCloudRejected("invalid collector progress")
        stage = progress["stage"]
        completed = progress["completed"]
        total = progress["total"]
        if (
            stage not in _PROGRESS_STAGES
            or isinstance(completed, bool)
            or not isinstance(completed, int)
            or completed < 0
            or (
                total is not None
                and (isinstance(total, bool) or not isinstance(total, int) or total < completed)
            )
        ):
            raise CollectorCloudRejected("invalid collector progress")
        return {"stage": stage, "completed": completed, "total": total}

    @staticmethod
    def _result(result: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(result, Mapping) or not all(isinstance(key, str) for key in result):
            raise CollectorCloudRejected("invalid collector result")
        try:
            copied = dict(result)
            json.dumps(copied)
        except (TypeError, ValueError):
            raise CollectorCloudRejected("invalid collector result") from None
        return copied


_configured_cloud: CollectorCloud | None = None
_configured_cloud_lock = RLock()


def new_collector_cloud() -> CollectorCloud:
    backend = collector_data_backend()
    if backend == "neon":
        from app.services.neon_collector_cloud import NeonCollectorCloud

        return NeonCollectorCloud.from_environment()
    if backend == "supabase":
        return CollectorCloud(collector_config())
    raise AssertionError("unreachable collector backend")


def configured_collector_cloud() -> CollectorCloud:
    """Create the process-wide collector cloud client from fail-closed configuration."""
    global _configured_cloud
    with _configured_cloud_lock:
        if _configured_cloud is None:
            _configured_cloud = new_collector_cloud()
        return _configured_cloud
