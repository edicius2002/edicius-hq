"""Inspect or replicate the local Airfare archive. Dry-run is the default."""

import argparse
import json
import os
import sys
import time
from dataclasses import asdict
from functools import partial
from pathlib import Path
from typing import Any
from uuid import UUID

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "services" / "api"))

from app.config import airfare_sync_backend  # noqa: E402
from app.services.airfare_errors import AirfareRemoteError  # noqa: E402
from app.services.airfare_sync import (  # noqa: E402
    AirfareSync,
    ManualRequestPending,
    SyncMode,
)
from app.services.neon_airfare import NeonAirfare  # noqa: E402


def _validate_report_target(source: Path, target: Path) -> None:
    """Refuse lexical, junction/symlink, and hardlink aliases of source data."""
    lexical_source = Path(os.path.abspath(source))
    lexical_target = Path(os.path.abspath(target))
    resolved_target = target.resolve()
    roots = {lexical_source / name for name in ("fares", "kv")}
    roots.update(root.resolve() for root in tuple(roots))
    # Consumed files may be below nested junctions outside either root. Their
    # resolved parent directories remain authoritative as well.
    sync = AirfareSync(source)
    roots.update(directory.resolve() for directory in sync.source_directories())
    files = sync.source_files()
    roots.update(path.parent.resolve() for path in files)
    # A source-file link can name a missing target. Compare its prospective
    # resolved file path without treating unrelated siblings as source data.
    if resolved_target in {path.resolve() for path in files}:
        raise ValueError("report target aliases an authoritative Airfare file")
    if any(
        candidate == root or root in candidate.parents
        for root in roots
        for candidate in (lexical_target, resolved_target)
    ):
        raise ValueError("report target overlaps authoritative Airfare files")
    if target.exists():
        identity = target.stat()
        for path in files:
            try:
                source_identity = path.stat()
            except FileNotFoundError:
                # A distinct dangling source link has no identity to compare.
                continue
            if (identity.st_dev, identity.st_ino) == (
                source_identity.st_dev,
                source_identity.st_ino,
            ):
                raise ValueError("report target aliases an authoritative Airfare file")


def _source_label(source: Path) -> str:
    """Return a stable report label without disclosing an external filesystem path."""
    try:
        return source.relative_to(REPO_ROOT.resolve()).as_posix()
    except ValueError:
        return "<external-source>"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group()
    for action in ("dry-run", "apply", "verify"):
        actions.add_argument(f"--{action}", action="store_true")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--full", action="store_true")
    modes.add_argument("--incremental", action="store_true")
    parser.add_argument("--yield-to-manual", action="store_true")
    parser.add_argument(
        "--source", type=Path, default=Path(os.getenv("LOCAL_DATA_DIR", ".local-data"))
    )
    parser.add_argument("--report", type=Path)
    args = parser.parse_args(argv)
    if args.yield_to_manual and not (args.apply and args.incremental):
        parser.error("--yield-to-manual requires --apply --incremental")
    source = REPO_ROOT / args.source
    report_path = REPO_ROOT / args.report if args.report else None
    if report_path is not None:
        try:
            _validate_report_target(source, report_path)
        except (OSError, ValueError):
            parser.error("--report must not overlap or alias authoritative Airfare files")
    source = source.resolve()
    started = time.perf_counter()
    report: dict[str, Any] = {
        "project_ref": None,
        "source_root": _source_label(source),
        "status": "failed",
    }
    exit_code = 1
    try:
        client: NeonAirfare | None = None
        if args.apply or args.verify:
            airfare_sync_backend()
            client = NeonAirfare.from_environment()
            report["project_ref"] = "neon"
        pending = None
        if args.yield_to_manual and isinstance(client, NeonAirfare):
            pending = partial(client.manual_request_pending, UUID(os.environ["EDICIUS_OWNER_ID"]))
        sync = AirfareSync(source, client, manual_request_pending=pending)
        mode: SyncMode = "incremental" if args.incremental else "full"
        if args.apply:
            report.update(asdict(sync.apply(mode, collect_destination_manifest=mode == "full")))
        else:
            manifest = sync.scan(mode)
            report["source"] = asdict(manifest)
            if args.verify:
                result = sync.verify(manifest)
                report.update(asdict(result))
                report["status"] = "complete" if result.matches else "failed"
            else:
                report.update(mode="dry-run", status="complete")
        exit_code = 0 if report["status"] == "complete" else 1
    except ManualRequestPending:
        report["status"] = "deferred"
        exit_code = 75
    except (AirfareRemoteError, OSError, ValueError, KeyError, TypeError):
        # Raw source rows, remote response bodies, and environment values never
        # belong in an operator report, including exception messages.
        report["error"] = "Airfare operation failed; check source files and cloud configuration"
    finally:
        if client is not None:
            client.close()
    report["duration_seconds"] = round(time.perf_counter() - started, 6)
    encoded = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False)
    if report_path is not None:
        try:
            _validate_report_target(source, report_path)
        except (OSError, ValueError):
            parser.error("--report must not overlap or alias authoritative Airfare files")
        report_path.parent.mkdir(parents=True, exist_ok=True)
        report_path.write_text(encoded + "\n", encoding="utf-8")
    print(encoded)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
