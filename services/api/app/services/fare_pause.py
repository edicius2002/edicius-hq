"""Provider holds shared by scheduled, calendar and manual Pi workers."""

import json
import logging
import math
from pathlib import Path
from time import time

from app.config import fares_dir

logger = logging.getLogger(__name__)
PROVIDER_PAUSED = "provider-paused"
CALENDAR_PAUSED = "calendar-paused"
PROVIDER_HOLD = 10 * 60
MAX_PROVIDER_HOLD = 60 * 60
CALENDAR_HOLD = 3600


def _marker(reason: str) -> Path:
    return fares_dir() / f".{reason}"


def _provider_state() -> tuple[float, int]:
    marker = _marker(PROVIDER_PAUSED)
    try:
        raw = marker.read_text(encoding="ascii")
        if not raw:
            # Timestamp-only markers from the previous collector.
            return marker.stat().st_mtime + PROVIDER_HOLD, 0
        state = json.loads(raw)
        until, step = float(state["until"]), int(state["step"])
        if not math.isfinite(until) or not 0 <= step <= 3:
            raise ValueError("Invalid provider hold")
        return until, step
    except FileNotFoundError:
        return 0, 0


def paused(*, calendar: bool = False) -> str | None:
    try:
        if time() < _provider_state()[0]:
            return PROVIDER_PAUSED
        if calendar and time() - _marker(CALENDAR_PAUSED).stat().st_mtime < CALENDAR_HOLD:
            return CALENDAR_PAUSED
    except FileNotFoundError:
        pass
    except (OSError, ValueError, KeyError, TypeError, OverflowError):
        logger.exception("Cannot check fare hold, deferring provider requests")
        return PROVIDER_PAUSED
    return None


def record_success() -> None:
    # An earlier request may finish after a concurrent refusal.
    until, _ = _provider_state()
    if until and time() >= until:
        _marker(PROVIDER_PAUSED).unlink(missing_ok=True)


def record_refusal(code: str | None, retry_after: int = 0) -> None:
    if code == "calendar-status-13":
        marker = _marker(CALENDAR_PAUSED)
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch()
        logger.warning("Fare collection %s after %s", CALENDAR_PAUSED, code)
    elif code in {"blocked", "rate-limited", "degraded"} or retry_after > 0:
        until, step = _provider_state()
        now = time()
        delay = min(MAX_PROVIDER_HOLD, PROVIDER_HOLD * 2**step)
        if until <= now:
            until = now + delay
            step = min(step + 1, 3)
        until = max(until, now + retry_after)
        # Workers already hold the shared collection lock. Replace atomically
        # so readers never see an unfinished deadline.
        marker = _marker(PROVIDER_PAUSED)
        marker.parent.mkdir(parents=True, exist_ok=True)
        tmp = marker.with_suffix(".tmp")
        tmp.write_text(json.dumps({"until": until, "step": step}), encoding="ascii")
        tmp.replace(marker)
        logger.warning("Fare collection %s after %s for %.0fs", PROVIDER_PAUSED, code, until - now)
