"""One pass acquisition independently of cloud availability."""

from __future__ import annotations

import logging
import sqlite3
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from functools import partial
from typing import Any

import httpx

from . import kambista
from .models import HISTORY_START, REFERENCES, SOURCES, Observation
from .providers import ProviderError, fetch, retry_delay
from .retention import should_persist
from .store import Store

LOGGER = logging.getLogger(__name__)
# The minute timer has 2s random delay and 1s accuracy. Leave a wider margin so
# a pass with less delay than the previous one still finds the source due.
_TIMER_MARGIN = timedelta(seconds=5)
_COMMERCIAL_EVERY = timedelta(minutes=1) - _TIMER_MARGIN
_REFERENCE_EVERY = timedelta(hours=4) - _TIMER_MARGIN
# Faster successful acquisition must not accelerate retries of broken HTML.
_MALFORMED_RETRY_EVERY = timedelta(minutes=5)


def _success_interval(source: str) -> timedelta:
    if source in REFERENCES:
        return _REFERENCE_EVERY
    return _COMMERCIAL_EVERY


def drain_outbox(store: Store, cloud: Any) -> int:
    """Acknowledge only complete batches; the permanent archive is untouched."""
    total = 0
    while pending := store.pending():
        before_start = [
            row for row in pending if datetime.fromisoformat(row["effective_at"]) < HISTORY_START
        ]
        if before_start:
            store.acknowledge(before_start)
        pending = [row for row in pending if row not in before_start]
        if not pending:
            continue
        written = cloud.upsert_fx(pending)
        if written != len(pending):
            raise RuntimeError("incomplete FX acknowledgement")
        store.acknowledge(pending)
        total += written
    return total


def collect_once(
    store: Store | None,
    cloud: Any,
    sources: Sequence[str] = SOURCES,
    *,
    now: datetime | None = None,
    clock: Callable[[], datetime] | None = None,
    dry_run: bool = False,
    fetcher: Callable[..., list[Observation]] | None = None,
) -> dict[str, int]:
    # An explicit `now` freezes time for replay/tests unless a clock is supplied.
    fixed_time = now is not None and clock is None
    clock = clock or (lambda: datetime.now(UTC))
    now = now or clock()
    fetcher = fetcher or partial(fetch, response_cache={})
    if not sources or any(s not in SOURCES for s in sources):
        raise ValueError("invalid sources")
    if not dry_run and store is None:
        raise ValueError("durable store required")
    result = dict(seen=0, written=0, failed=0)
    failed_sources: set[str] = set()
    paused = False
    run = None
    if not dry_run and cloud is not None:
        try:
            run = cloud.begin_run("fx")
        except Exception:  # noqa: BLE001 - cloud failure must preserve local acquisition
            LOGGER.warning("FX cloud run unavailable")
    with httpx.Client() as client:
        for source in dict.fromkeys(sources):
            policy = None
            attempted = now
            try:
                if not dry_run and store is not None and not store.due(source, now):
                    continue
                previous = store.status(source) if store is not None else None
                if source == "kambista" and not dry_run and store and previous:
                    policy = kambista.schedule(store.db, store.owner_id, previous)
                    if policy["pause"]:
                        paused = True
                        LOGGER.warning("Kambista suspended: %s", policy["pause"])
                        if policy["pause"] == "invalid-config":
                            failed_sources.add(source)
                            result["failed"] += 1
                        continue
                    attempted = now if fixed_time else max(now, clock())
                    if policy["eligible_at"] and attempted < policy["eligible_at"]:
                        continue
                rows = fetcher(source, client, attempted, None, None)
                result["seen"] += len(rows)
                rows = [row for row in rows if row.effective_at >= HISTORY_START]
                if not dry_run and store is not None:
                    rows = [
                        row
                        for row in rows
                        if should_persist(
                            row,
                            store.latest(
                                source,
                                effective_at=row.effective_at if source in REFERENCES else None,
                            ),
                        )
                    ]
                    interval = kambista.next_interval(policy) if policy else 0
                    store.save(
                        source,
                        rows,
                        attempted
                        + (timedelta(seconds=interval) if policy else _success_interval(source)),
                        attempted_at=attempted,
                        kambista_attempt=(None, interval, policy["success_streak"] + 1, False)
                        if policy
                        else None,
                    )
            except ProviderError as error:
                result["failed"] += 1
                failed_sources.add(source)
                LOGGER.warning(
                    "FX source %s failed: %s status=%s bytes=%s stage=%s cause=%s",
                    source,
                    error.code,
                    error.status,
                    error.body_bytes,
                    error.stage,
                    error.cause,
                )
                if not dry_run and store is not None:
                    fast_retry = (
                        source == "kambista"
                        and error.code
                        in {"missing-quote", "invalid-html", "invalid-rate", "invalid-encoding"}
                        and previous is not None
                        and previous["consecutive_failures"] == 0
                    )
                    failure_now = now if fixed_time else max(now, clock())
                    delay = (
                        int(_MALFORMED_RETRY_EVERY.total_seconds())
                        if fast_retry
                        else retry_delay(
                            error.retry_after,
                            failure_now,
                            maximum=2**31 if policy or source in REFERENCES else 86400,
                        )
                        if error.retry_after is not None
                        else error.delay
                    )
                    if error.code == "forbidden":
                        delay = max(error.delay, delay)
                    attempt = None
                    if policy and previous:
                        interval = kambista.next_interval(policy, error.code)
                        delay = max(
                            interval, kambista.backoff(error.code, error.status, delay, previous)
                        )
                        suspended = error.code == previous["last_error"] == "forbidden"
                        attempt = (error.status, interval, 0, suspended)
                    try:
                        store.save(
                            source,
                            [],
                            failure_now + timedelta(seconds=delay),
                            attempted_at=attempted,
                            error_code=error.code,
                            kambista_attempt=attempt,
                        )
                    except sqlite3.Error:
                        LOGGER.warning("FX source %s local-storage failure", source)
            except sqlite3.Error:
                result["failed"] += 1
                failed_sources.add(source)
                LOGGER.warning("FX source %s local-storage failure", source)
    if not dry_run and store is not None:
        for source in dict.fromkeys(sources):
            if source in failed_sources:
                continue
            try:
                health = store.status(source)
            except sqlite3.Error:
                result["failed"] += 1
                LOGGER.warning("FX source %s local-storage failure", source)
                continue
            if health["last_attempt"] is None:
                continue  # Existing Pi databases warm up as each source becomes due.
            last_success = health["last_success"]
            # Count the rejection on the request that received it. During the
            # mandatory pause keep reporting the gap alongside other fresh rates.
            waiting = health["next_due"] is not None and now < health["next_due"]
            error_code = health["last_error"]
            if source == "kambista":
                deferred = paused or (
                    waiting
                    and error_code in {"forbidden", "http-error", "rate-limited", "transport-error"}
                )
            elif source in REFERENCES:
                deferred = waiting and error_code in {"forbidden", "rate-limited"}
            else:
                deferred = source == "securex" and waiting and error_code == "maintenance"
            if deferred and result["seen"] > 0:
                result["deferred"] = result.get("deferred", 0) + 1
                LOGGER.warning(
                    "FX source %s deferred: last_success=%s next_due=%s error=%s",
                    source,
                    last_success,
                    health["next_due"],
                    health["last_error"],
                )
                continue
            max_age = timedelta(hours=5) if source in REFERENCES else timedelta(minutes=15)
            if last_success is None or now - last_success > max_age:
                result["failed"] += 1
                LOGGER.warning(
                    "FX source %s stale: last_success=%s next_due=%s error=%s",
                    source,
                    last_success,
                    health["next_due"],
                    health["last_error"],
                )
    if not dry_run and store is not None and cloud is not None:
        try:
            result["written"] += drain_outbox(store, cloud)
        except Exception:  # noqa: BLE001 - preserve outbox for replay
            result["failed"] += 1
            LOGGER.warning("FX outbox awaiting cloud replay")
        if run is not None:
            try:
                if result["failed"]:
                    cloud.heartbeat_run(run, result)
                    cloud.fail_run(run, "partial-failure")
                else:
                    cloud.finish_run(run, result)
            except Exception:  # noqa: BLE001 - cloud failure must preserve local acquisition
                LOGGER.warning("FX run acknowledgement unavailable")
    return result
