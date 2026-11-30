"""Publish available Airfare data after the local pass has been recorded."""

import logging
from typing import Protocol

from app.services.airfare_sync import SyncReport
from app.services.fare_collector import CalendarReport, CollectionReport
from app.services.fare_passes import WANTED_AND_REFUSED

logger = logging.getLogger(__name__)

_DATASETS = (
    "snapshots",
    "baseline",
    "calendar",
    "board_checks",
    "calendar_checks",
    "airports",
    "documents",
)


class _AirfareSyncFacade(Protocol):
    def sync_incremental(self) -> SyncReport: ...


def sync_completed_pass(
    data: _AirfareSyncFacade,
    *reports: CollectionReport | CalendarReport,
    allow_partial: bool = False,
    allow_provider_failures: bool = False,
) -> bool:
    """Scheduled runs can publish successful reads alongside provider failures."""
    if not any(report.collected for report in reports):
        return False
    if not allow_partial and not _can_publish(reports, allow_provider_failures):
        return False
    try:
        sync = data.sync_incremental()
        if sync.status == "complete":
            return True
        logger.warning(
            "Airfare replica sync failed after a completed local pass; uploaded %s",
            _uploaded_counts(sync),
        )
    except Exception as error:  # noqa: BLE001 - sync observability cannot alter a local pass
        logger.warning(
            "Airfare replica sync raised after a completed local pass (%s)", type(error).__name__
        )
    return False


def _can_publish(
    reports: tuple[CollectionReport | CalendarReport, ...], allow_provider_failures: bool
) -> bool:
    for report in reports:
        if any(reason in WANTED_AND_REFUSED for _, reason in report.skipped):
            return False
        if report.failed and not allow_provider_failures:
            return False
        # A calendar can exhaust the budget inside a range request, and a board
        # can run out of time or budget while confirming an empty response.
        if any(
            result.error_code in {"budget-exhausted", "confirmation-unavailable", "write-failed"}
            for result in report.results
        ):
            return False
    return True


def _uploaded_counts(report: SyncReport) -> str:
    """Only fixed dataset names and numeric counts may enter sync failure logs."""
    return ", ".join(f"{name}={report.uploaded.get(name, 0)}" for name in _DATASETS)
