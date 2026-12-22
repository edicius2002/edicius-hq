"""Preview and optionally restore absent rows from a trusted SEACE snapshot."""

import argparse
import hashlib
import json
import os
import sys
from collections import Counter
from datetime import UTC, date
from pathlib import Path
from uuid import UUID

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "services/seace"))

from incremental import SOURCES, checkpoint, region_name, source_date
from publish import stable_key

VARIABLES = {kind: variable for _, variable, kind in SOURCES}
INSERT = """
INSERT INTO public.seace_records
(owner_id,kind,record_key,region,year,published_at,payload,last_seen_at)
VALUES (%s,%s,%s,%s,%s,%s,%s::jsonb,%s)
ON CONFLICT (owner_id,kind,record_key) DO NOTHING
"""


def load_snapshot(path, kind, region, year):
    prefix, sep, data = path.read_text(encoding="utf-8").partition("=")
    if not sep or prefix.strip() != f"window.{VARIABLES[kind]}":
        raise ValueError("Unexpected snapshot variable")
    snapshot = json.loads(data.strip().removesuffix(";"))
    seen = checkpoint(snapshot, region, year)
    if not seen or seen.tzinfo is None:
        raise ValueError("Expected timestamp with offset for this region and year")
    return snapshot["records"], seen.astimezone(UTC)


def dated(row, kind):
    return source_date(row.get("signed" if kind == "contracts" else "published"))


def compare(rows, remote, kind, region, start, end):
    def in_range(row):
        stamp = dated(row, kind)
        return bool(stamp and start <= stamp.date() <= end)

    local = {}
    for row in rows:
        if row.get("region") != region:
            continue
        if not dated(row, kind):
            raise ValueError("Invalid snapshot date")
        if not in_range(row):
            continue
        fields = ("entity", "code") if kind == "processes" else ("id",)
        if any(not str(row.get(field) or "").strip() for field in fields):
            raise ValueError("Incomplete snapshot identity")
        key = stable_key(row, kind)
        if key in local:
            raise ValueError("Duplicate snapshot identity")
        local[key] = row

    # The unique key spans every region/year for one owner and kind. A
    # previously mistagged record must not be mistaken for an absent row.
    stored = {}
    outside = set()
    conflicts = set()
    for key, area, year, row in remote:
        if area == region and year == start.year and in_range(row):
            stored[key] = row
        elif area == region and year == start.year:
            outside.add(key)
        if key in local and (key not in stored or row != local[key]):
            conflicts.add(key)
        # Detect legacy rows stored under a different key for the same ID.
        identity = stable_key(row, kind)
        if identity in local and identity != key:
            conflicts.add(identity)

    missing = {key: local[key] for key in sorted(local.keys() - stored.keys() - conflicts)}
    groups = {
        "missing": sorted(missing),
        "db_only": sorted(stored.keys() - local.keys()),
        "conflicts": sorted(conflicts),
        "db_outside_dates": sorted(outside),
    }

    def months(index):
        return dict(
            sorted(Counter(dated(row, kind).strftime("%Y-%m") for row in index.values()).items())
        )

    return missing, groups, {"snapshot": months(local), "database": months(stored)}


def reconcile(conn, args, owner):
    kind, region, year = args.kind, args.region, args.start.year
    rows, seen = load_snapshot(args.snapshot, kind, region, year)
    conn.execute(
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ" + ("" if args.apply else " READ ONLY")
    )
    conn.execute("SET LOCAL statement_timeout = '30s'")
    conn.execute("SET LOCAL lock_timeout = '2s'")
    database = conn.execute("SELECT current_database()").fetchone()[0]
    remote = conn.execute(
        "SELECT record_key,region,year,payload FROM public.seace_records WHERE owner_id=%s AND kind=%s",
        (owner, kind),
    )
    missing, groups, months = compare(rows, remote, kind, region, args.start, args.end)
    plan = [
        database,
        str(owner),
        kind,
        region,
        str(args.start),
        str(args.end),
        seen.isoformat(),
        missing,
    ]
    digest = hashlib.sha256(json.dumps(plan, sort_keys=True, allow_nan=False).encode()).hexdigest()
    report = {
        "database": database,
        "kind": kind,
        "region": region,
        "from": str(args.start),
        "to": str(args.end),
        "monthly": months,
        "counts": {name: len(keys) for name, keys in groups.items()},
        "plan": digest,
        "inserted": 0,
    }
    if args.details:
        report["keys"] = groups
    if args.apply:
        if args.apply != digest:
            raise ValueError("Plan changed. Review a fresh preview before applying")
        for key, row in missing.items():
            published = source_date(row.get("published"))
            result = conn.execute(
                INSERT, (owner, kind, key, region, year, published, json.dumps(row), seen)
            )
            report["inserted"] += result.rowcount
    return report


def main():
    import psycopg

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("--kind", choices=tuple(VARIABLES), required=True)
    parser.add_argument("--region", type=region_name, default="Arequipa")
    parser.add_argument("--start", type=date.fromisoformat, required=True)
    parser.add_argument("--end", type=date.fromisoformat, required=True)
    parser.add_argument("--details", action="store_true", help="Include keys in local output")
    parser.add_argument("--apply", metavar="PLAN_SHA256", help="Insert missing rows after preview")
    args = parser.parse_args()
    if args.start > args.end or args.start.year != args.end.year:
        parser.error("Choose an ordered date range within one year")
    owner = UUID(os.environ["EDICIUS_OWNER_ID"])
    try:
        with psycopg.connect(os.environ["SEACE_RESTORE_DSN"], connect_timeout=10) as conn:
            report = reconcile(conn, args, owner)
    except psycopg.Error as exc:
        raise SystemExit(f"Database operation failed ({exc.sqlstate or 'connection'})") from None
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
