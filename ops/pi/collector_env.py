"""Validate the protected environment shared by the Pi collector units."""

from __future__ import annotations

import sys
from collections.abc import Mapping
from pathlib import Path

ENV_FILE = Path("/etc/edicius-hq/collectors.env")
REQUIRED = {
    "EDICIUS_OWNER_ID",
    "DATABASE_URL",
    "AIRFARE_DATA_BACKEND",
    "AIRFARE_SYNC_ENABLED",
    "COLLECTOR_DATA_BACKEND",
    "AIRFARE_SYNC_BACKEND",
}
ALLOWED = REQUIRED | {"MARKET_LIVE_KEY"}


def validate(values: Mapping[str, str]) -> None:
    missing = sorted(name for name in REQUIRED if not values.get(name))
    if missing:
        raise ValueError(f"collector environment is missing {', '.join(missing)}")
    if values["COLLECTOR_DATA_BACKEND"] != "neon" or values["AIRFARE_SYNC_BACKEND"] != "neon":
        raise ValueError("collectors and Airfare sync require the neon backend")
    if values["AIRFARE_DATA_BACKEND"] != "local":
        raise ValueError("Airfare collection requires the local store")


def read_protected_environment(path: Path = ENV_FILE) -> dict[str, str]:
    if path.is_symlink() or not path.is_file():
        raise ValueError("collector environment file must be a regular file")
    metadata = path.stat()
    if metadata.st_uid != 0 or metadata.st_gid != 0 or metadata.st_mode & 0o777 != 0o600:
        raise ValueError("collector environment file must be owned by root:root with mode 0600")
    values = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        name, separator, value = line.partition("=")
        if not separator or name not in ALLOWED or not value or name in values:
            raise ValueError("collector environment file has an invalid or repeated variable")
        values[name] = value
    validate(values)
    return values


if __name__ == "__main__":
    try:
        read_protected_environment()
    except (OSError, ValueError) as exc:
        print(exc, file=sys.stderr)
        raise SystemExit(1) from None
