"""Provider holds shared by scheduled, calendar and manual Pi workers."""

import logging
from time import time

from app.config import fares_dir

logger = logging.getLogger(__name__)
PROVIDER_PAUSED = "provider-paused"
CALENDAR_PAUSED = "calendar-paused"
PROVIDER_HOLD = 6 * 3600
CALENDAR_HOLD = 3600


def _marker(reason: str):
    # An atomic timestamp update is enough. No flight or customer data is stored.
    return fares_dir() / f".{reason}"


def paused(*, calendar: bool = False) -> str | None:
    for reason, duration in (
        (PROVIDER_PAUSED, PROVIDER_HOLD),
        (CALENDAR_PAUSED, CALENDAR_HOLD),
    ):
        if not calendar and reason == CALENDAR_PAUSED:
            continue
        try:
            if time() - _marker(reason).stat().st_mtime < duration:
                return reason
        except FileNotFoundError:
            continue
        except OSError:
            logger.exception("Cannot check fare hold, deferring provider requests")
            return reason
    return None


def record_refusal(code: str | None) -> None:
    if code in {"blocked", "rate-limited"}:
        reason = PROVIDER_PAUSED
    elif code == "calendar-status-13":
        reason = CALENDAR_PAUSED
    else:
        return
    marker = _marker(reason)
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.touch()
    logger.warning("Fare collection %s after %s", reason, code)
