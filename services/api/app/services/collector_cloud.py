"""The Pi collectors' owner-scoped data operations."""

from __future__ import annotations

import json
import logging
import re
from abc import ABC, abstractmethod
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from threading import RLock
from types import MappingProxyType
from typing import Any
from uuid import UUID

from app.config import collector_data_backend
from app.services.fx.archive_rows import FxKey

LOGGER = logging.getLogger(__name__)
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


def _object(value: object, kind: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise CollectorCloudRejected(f"The database returned an invalid {kind}")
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


class CollectorCloud(ABC):
    """Allowlisted, owner-scoped operations used by the Pi collectors only."""

    _owner_id: UUID

    def document(self, key: str) -> dict[str, Any] | None:
        if not isinstance(key, str) or not key:
            raise CollectorCloudRejected("invalid document key")
        rows = self._document_rows([key])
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
        rows = self._document_rows(requested)
        documents: dict[str, dict[str, Any]] = {}
        for row in rows:
            key = row.get("document_key")
            if key not in requested:
                raise CollectorCloudRejected("The database returned an invalid document key")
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
            raise CollectorCloudRejected("The database returned an invalid collector run") from None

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

    @abstractmethod
    def list_fx(self, *, after: FxKey | None = None, limit: int = 500) -> list[dict[str, Any]]: ...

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
            raise CollectorCloudRejected("The database returned an invalid quote tick count")
        LOGGER.info("collector cloud quote ticks=%d", result)
        return result

    @abstractmethod
    def broadcast_quote_ticks(self, ticks: Sequence[Mapping[str, Any]]) -> int: ...

    @abstractmethod
    def broadcast_live_bars(self, bars: Sequence[Mapping[str, Any]]) -> int: ...

    def upsert_bars(self, row: dict[str, Any]) -> None:
        self._upsert("market_bars", [row], "owner_id,symbol,timeframe,extended")

    def publish_symbol_catalog(self, version: str, payload: str) -> None:
        self._upsert(
            "market_symbol_catalog", [{"version": version, "gzip_base64": payload}], "owner_id"
        )

    @abstractmethod
    def list_cached_bars(self) -> list[dict[str, Any]]: ...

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
            raise CollectorCloudRejected("The database returned an invalid SEACE request") from None
        if request.owner_id != self._owner_id or request.operation != "seace-refresh":
            raise CollectorCloudRejected("The database returned an invalid SEACE request")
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
                raise CollectorCloudRejected("The database returned an invalid collector request")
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
            raise CollectorCloudRejected(
                "The database returned an invalid collector request"
            ) from None
        if request.owner_id != self._owner_id or request.operation not in allowed:
            raise CollectorCloudRejected("The database returned an invalid collector request")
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

    @abstractmethod
    def close(self) -> None: ...

    @abstractmethod
    def _document_rows(self, keys: Sequence[str]) -> list[dict[str, Any]]: ...

    @abstractmethod
    def _insert(self, table: str, row: dict[str, Any]) -> object: ...

    @abstractmethod
    def _upsert(self, table: str, rows: Sequence[dict[str, Any]], conflict: str) -> int: ...

    @abstractmethod
    def _update(self, table: str, run_id: UUID, body: dict[str, Any]) -> None: ...

    @abstractmethod
    def _rpc(self, name: str, body: dict[str, Any]) -> object: ...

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
        raise CollectorCloudRejected(f"The database returned an invalid {kind}")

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
    from app.services.neon_collector_cloud import NeonCollectorCloud

    collector_data_backend()
    return NeonCollectorCloud.from_environment()


def configured_collector_cloud() -> CollectorCloud:
    """Create the process-wide collector cloud client from fail-closed configuration."""
    global _configured_cloud
    with _configured_cloud_lock:
        if _configured_cloud is None:
            _configured_cloud = new_collector_cloud()
        return _configured_cloud
