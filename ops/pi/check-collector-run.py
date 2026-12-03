#!/usr/bin/env python3
"""Check one fresh collector_runs row using the Pi-local secret file only."""

from __future__ import annotations

import argparse
import os
import sys
import time
from datetime import UTC, datetime
from pathlib import Path

from collector_env import read_protected_environment

COLLECTORS = frozenset(
    {"airfare", "airfare-requests", "sentiment", "x-posts", "market", "fx"}
)


def fail(message: str) -> None:
    print(f"edicius collector-run check: {message}", file=sys.stderr)
    raise SystemExit(1)


def neon_run_rows(owner_id: object, collector: str, cutoff: datetime, *, require_complete: bool) -> list[dict]:
    """Read the same fresh owner run from Neon without exposing the connection URL."""
    import psycopg
    from app.services.neon_collector_cloud import NeonCollectorCloud
    from psycopg.rows import dict_row

    cloud = NeonCollectorCloud.from_environment()
    freshness = "started_at" if require_complete else "heartbeat_at"
    query = (
        "SELECT run_id,status,started_at,heartbeat_at,completed_at "
        "FROM public.collector_runs WHERE owner_id=%s::uuid AND collector=%s "
        f"AND {freshness}>=%s::timestamptz ORDER BY started_at DESC LIMIT 1"
    )
    try:
        with psycopg.connect(cloud._database_url, connect_timeout=15, row_factory=dict_row) as conn:
            return list(conn.execute(query, (str(owner_id), collector, cutoff)).fetchall())
    except psycopg.Error:
        fail("Neon collector run query failed")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("collector", choices=sorted(COLLECTORS))
    parser.add_argument("--cutoff", required=True)
    parser.add_argument("--require-complete", action="store_true")
    parser.add_argument("--wait-seconds", type=int, default=60)
    return parser.parse_args()


def is_healthy_status(status: object, *, require_complete: bool) -> bool:
    return status == ("complete" if require_complete else "running")


def main() -> int:
    args = parse_args()
    if not 1 <= args.wait_seconds <= 300:
        fail("wait seconds must be between 1 and 300")
    try:
        cutoff = datetime.fromisoformat(args.cutoff.replace("Z", "+00:00")).astimezone(UTC)
    except ValueError:
        fail("cutoff must be an ISO-8601 UTC timestamp")
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services" / "api"))
    try:
        os.environ.update(read_protected_environment())
        deadline = time.monotonic() + args.wait_seconds
        while True:
            rows = neon_run_rows(
                os.environ["EDICIUS_OWNER_ID"], args.collector, cutoff,
                require_complete=args.require_complete,
            )
            if isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict):
                status = rows[0].get("status")
                if status == "failed":
                    fail("fresh collector run failed")
                if is_healthy_status(status, require_complete=args.require_complete):
                    print(f"fresh collector run: {args.collector} {status}")
                    return 0
            if time.monotonic() >= deadline:
                fail("no healthy fresh collector run was found before timeout")
            time.sleep(2)
    except (ImportError, OSError, ValueError):
        fail("collector run query failed")


if __name__ == "__main__":
    raise SystemExit(main())
