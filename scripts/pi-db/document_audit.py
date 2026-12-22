"""Compare two owner-scoped, read-only PostgreSQL snapshots without exporting payloads."""

import json
import os
from collections import Counter
from uuid import UUID

TABLES = ("finance_documents", "app_documents")


def snapshot(connect, dsn, owner):
    records = {}
    with connect(
        dsn, connect_timeout=10, options="-c default_transaction_read_only=on"
    ) as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        db.execute("SET LOCAL statement_timeout = '15s'")
        if (
            db.execute(
                "SELECT 1 FROM public.edicius_owners WHERE owner_id=%s", (owner,)
            ).fetchone()
            is None
        ):
            raise ValueError("Owner missing or inaccessible")
        for table in TABLES:
            rows = db.execute(
                f"SELECT document_key, revision, updated_at, "
                f"sha256(convert_to(payload::jsonb::text,'UTF8')) "
                f"FROM public.{table} WHERE owner_id=%s",
                (owner,),
            )
            records[table] = {
                key: (revision, stamp, digest) for key, revision, stamp, digest in rows
            }
    return records


def classify(pi, neon):
    if not pi:
        return "neon_only"
    if not neon:
        return "pi_only"
    if pi == neon:
        return "identical"
    if pi[2] == neon[2]:
        return "same_content_metadata_changed"
    if pi[0] > neon[0] and pi[1] >= neon[1]:
        return "pi_ahead"
    if neon[0] > pi[0] and neon[1] >= pi[1]:
        return "neon_ahead"
    return "conflict"


def compare(pi, neon):
    result = {}
    for table in TABLES:
        left, right = pi[table], neon[table]
        result[table] = dict(
            Counter(
                classify(left.get(key), right.get(key))
                for key in left.keys() | right.keys()
            )
        )
    return result


def main():
    import psycopg

    try:
        owner = UUID(os.environ["EDICIUS_OWNER_ID"])
        pi, neon = (
            os.environ["PI_AUDIT_DSN"].strip(),
            os.environ["NEON_AUDIT_DSN"].strip(),
        )
        if not pi or not neon or pi == neon:
            raise ValueError("Distinct sources required")
        print(
            json.dumps(
                compare(
                    snapshot(psycopg.connect, pi, owner),
                    snapshot(psycopg.connect, neon, owner),
                ),
                sort_keys=True,
            )
        )
    except (KeyError, ValueError, psycopg.Error, TypeError):
        raise SystemExit(
            "Audit unavailable. Check owner, read permissions, quota and connections."
        ) from None


if __name__ == "__main__":
    main()
