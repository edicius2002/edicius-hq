"""Kambista scheduling and rolling telemetry. Never make requests from status."""

from __future__ import annotations

import os
import sqlite3
from datetime import UTC, datetime, timedelta
from typing import Any

START = 300
RECOVERY = 600
STEP = 60
WINDOW = 12


def minimum() -> int | None:
    try:
        seconds = int(os.getenv("KAMBISTA_MIN_INTERVAL_SECONDS", str(START)))
    except ValueError:
        return None
    return seconds if 120 <= seconds <= 86400 else None


def schedule(
    db: sqlite3.Connection, owner: str, health: dict[str, Any], *, legacy: bool = False
) -> dict[str, Any]:
    last = (
        None
        if legacy
        else db.execute(
            """select interval_s, streak, suspended, status from kambista_attempts
           where owner=? order by attempted desc limit 1""",
            (owner,),
        ).fetchone()
    )
    floor = minimum()
    attempt = health["last_attempt"]
    due = health["next_due"]
    initial = (
        RECOVERY
        if health["last_error"] in {"forbidden", "rate-limited", "http-error", "transport-error"}
        else START
    )
    interval, streak, suspended, status = last or (initial, 0, False, None)
    if suspended and attempt and os.getenv("KAMBISTA_RESUME_UTC") == attempt.isoformat():
        suspended = False
    if floor is not None and attempt:
        due = max(due or attempt, attempt + timedelta(seconds=floor))
    return {
        "minimum_seconds": floor,
        "interval_seconds": max(interval, floor or START),
        "success_streak": streak,
        "last_http_error_status": status,
        "pause": "invalid-config" if floor is None else "access-review" if suspended else None,
        "eligible_at": None if suspended or floor is None else due,
    }


def next_interval(policy: dict[str, Any], error: str | None = None) -> int:
    current = policy["interval_seconds"]
    if error in {"forbidden", "rate-limited", "http-error", "transport-error"}:
        return max(current, RECOVERY)
    if error:
        return max(current, START)
    if (policy["success_streak"] + 1) % WINDOW == 0:
        return max(policy["minimum_seconds"], current - STEP)
    return current


def backoff(code: str, status: int | None, delay: int, previous: dict[str, Any]) -> int:
    if code == "forbidden":
        return max(21600, delay)
    if code in {"rate-limited", "transport-error"} or (status and status >= 500):
        failures = previous["consecutive_failures"] if previous["last_error"] == code else 0
        return max(delay, min(21600, 900 * 2 ** min(failures, 5)))
    return delay


def monitor(db: sqlite3.Connection, owner: str, health: dict[str, Any]) -> dict[str, Any]:
    legacy = not db.execute(
        "select 1 from sqlite_master where type='table' and name='kambista_attempts'"
    ).fetchone()
    now = datetime.now(UTC)
    policy = schedule(db, owner, health, legacy=legacy)
    due = policy["eligible_at"]
    state = policy["pause"] or (
        "due" if not due or due <= now else "backoff" if health["last_error"] else "waiting"
    )
    if legacy:
        return {**policy, "state": state, "last_24h": None}
    counts = db.execute(
        """select count(*), total(error is null), total(saved), total(status=403),
                  total(status=429), total(status between 500 and 599)
           from kambista_attempts where owner=? and attempted>?""",
        (owner, (now - timedelta(hours=24)).timestamp()),
    ).fetchone()
    keys = ("attempts", "successes", "samples_saved", "http_403", "http_429", "http_5xx")
    success = health["last_success"]
    return {
        **policy,
        "state": state,
        "last_success_age_seconds": int((now - success).total_seconds()) if success else None,
        "last_24h": dict(zip(keys, map(int, counts), strict=True)),
    }
