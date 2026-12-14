"""Record the first poll in which each public archive returned a tweet."""

import sqlite3
from collections.abc import Collection, Mapping
from contextlib import closing
from datetime import datetime
from pathlib import Path


def record_sightings(
    path: Path, poll: datetime, sources: Mapping[str, Collection[str]], candidates: Collection[str]
) -> dict[str, list[str]]:
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS baseline (id INTEGER PRIMARY KEY, min_tweet_id TEXT)"
        )
        # The initial backlog cannot tell us which archive saw an old tweet first.
        min_id = (int(poll.timestamp() * 1000) - 1288834974657) << 22
        db.execute("INSERT OR IGNORE INTO baseline VALUES (1, ?)", (str(min_id),))
        cutoff = int(db.execute("SELECT min_tweet_id FROM baseline WHERE id=1").fetchone()[0])
        db.execute(
            "CREATE TABLE IF NOT EXISTS sightings (post_id TEXT, source TEXT, first_poll TEXT, "
            "PRIMARY KEY (post_id, source))"
        )
        db.executemany(
            "INSERT OR IGNORE INTO sightings VALUES (?, ?, ?)",
            (
                (post_id, source, poll.isoformat())
                for source, ids in sources.items()
                for post_id in ids
                if int(post_id) >= cutoff
            ),
        )
        # Also recover the original winners if publication was retried in a later poll.
        winners: dict[str, list[str]] = {}
        for post_id in candidates:
            first = db.execute(
                "SELECT source FROM sightings WHERE post_id=? AND first_poll="
                "(SELECT MIN(first_poll) FROM sightings WHERE post_id=?) ORDER BY source",
                (post_id, post_id),
            ).fetchall()
            if first:
                winners[post_id] = [source for (source,) in first]
        return winners
