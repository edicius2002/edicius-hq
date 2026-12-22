"""Read only collector data files. Run as edicius-collector, never as root."""

import os
import sqlite3
import sys
import tarfile
import tempfile
from contextlib import closing
from pathlib import Path


def snapshot(root, stream):
    count = 0
    with tempfile.TemporaryDirectory() as tmp, tarfile.open(fileobj=stream, mode="w|gz") as tar:
        for name in ("kv", "fares", "fx", "bars", "sentiment", "seace", "tweets"):
            folder = root / name
            if folder.is_symlink() or not folder.is_dir():
                continue
            for path in sorted(folder.rglob("*")):
                if (
                    path.is_symlink()
                    or not path.is_file()
                    or not path.resolve().is_relative_to(folder)
                ):
                    continue
                rel = str(path.relative_to(root))
                suffix = path.suffix.lower()
                if suffix in {".sqlite", ".sqlite3", ".db"}:
                    target = Path(tmp) / "snapshot.sqlite"
                    with (
                        closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db,
                        closing(sqlite3.connect(target)) as out,
                    ):
                        db.backup(out, pages=256)
                        if out.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                            raise RuntimeError("SQLite integrity check failed")
                    tar.add(target, arcname=rel, recursive=False)
                    target.unlink()
                elif (
                    suffix in {".json", ".jsonl", ".csv", ".parquet", ".ndjson"}
                    or rel.endswith((".json.gz", ".jsonl.gz"))
                    or (
                        path.parent == root / "seace"
                        and path.name in {"data.js", "minor-data.js", "minor-notices.js"}
                    )
                ):
                    tar.add(path, arcname=rel, recursive=False)
                else:
                    continue
                count += 1
    if not count:
        raise RuntimeError("No collector data found")


if __name__ == "__main__":
    import pwd

    if pwd.getpwuid(os.getuid()).pw_name != "edicius-collector":
        raise SystemExit("Use the collector service account")
    snapshot(Path("/var/lib/edicius-hq"), sys.stdout.buffer)
