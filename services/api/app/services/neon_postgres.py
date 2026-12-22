"""Server-only connection check for the linked Neon Postgres branch."""

import os
from urllib.parse import parse_qsl, urlsplit

import psycopg


def replica_target(database_url: str) -> str:
    """Identify Neon or the isolated Pi cluster without putting credentials in checkpoints."""
    try:
        parsed = urlsplit(database_url)
        host = parsed.hostname or ""
        port = parsed.port
    except ValueError:
        raise ValueError("Invalid collector DATABASE_URL") from None
    if (
        parsed.scheme in {"postgres", "postgresql"}
        and not parsed.fragment
        and not any(
            key.lower() in {"host", "hostaddr", "port", "service", "dbname"}
            for key, _ in parse_qsl(parsed.query, keep_blank_values=True)
        )
    ):
        if host.endswith(".neon.tech") and "," not in host:
            return host
        if host == "127.0.0.1" and port == 5433 and parsed.path.strip("/"):
            return f"{host}:{port}{parsed.path}"
    raise ValueError("DATABASE_URL must target Neon Postgres or the Pi cluster on 127.0.0.1:5433")


def check_connection() -> None:
    database_url = os.getenv("DATABASE_URL", "").strip()
    if not database_url:
        raise ValueError("DATABASE_URL is not configured")

    # The pooled URL is for application traffic. No schema or user data is read.
    with (
        psycopg.connect(database_url, connect_timeout=10) as connection,
        connection.cursor() as cursor,
    ):
        cursor.execute("select 1")
        if cursor.fetchone() != (1,):
            raise RuntimeError("Neon connection check returned an unexpected result")
