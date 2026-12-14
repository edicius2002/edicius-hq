import asyncio
import sqlite3
from contextlib import closing
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.services.tweet_watcher import TabCaptureError
from app.services.x_public_archive import FEED, HANDLE, HISTORY, POSTS, PublicArchive

POST = "2131473806346813510"
REPLY = "2132383076655477167"
OTHER = "2132328102026199477"
PARENT = "2132269369128575455"
BASE = f"https://x.com/{HANDLE}/status/"


def item(post_id, **fields):
    return {"id": post_id, "url": BASE + post_id, "text": "archived text", **fields}


def source(
    *,
    feed=None,
    history=None,
    posts=None,
    github=None,
    mirror=None,
    known=None,
    stale=False,
    sightings_path=None,
):
    seen_requests = []
    stamp = (datetime.now(UTC) - timedelta(hours=24 if stale else 0)).isoformat()

    def respond(request):
        assert "authorization" not in request.headers and "cookie" not in request.headers
        url = str(request.url)
        seen_requests.append(url)
        if url == POSTS and posts is not None:
            return httpx.Response(200, json={"generatedAt": stamp, "posts": posts})
        if url == FEED and feed is not None:
            return httpx.Response(
                200,
                json={
                    "profile": {"handle": HANDLE},
                    "source_scope": "timeline",
                    "fetched_at": stamp,
                    "tweets": feed,
                    "stale": stale,
                },
            )
        if url == HISTORY and history is not None:
            return httpx.Response(
                200,
                json={
                    "handle": HANDLE,
                    "available": True,
                    "items": history,
                    "generated_at": stamp,
                    "stale": stale,
                },
            )
        if request.url.host == "api.github.com" and github is not None:
            return httpx.Response(
                200, json=[{"sha": "a" * 40, "commit": {"committer": {"date": stamp}}}]
            )
        if request.url.host == "raw.githubusercontent.com":
            return httpx.Response(200, text=github)
        if request.url.host == "api.vxtwitter.com" and mirror is not None:
            return mirror
        assert request.url.host in {
            "www.codexreset-news.com",
            "codexresets.net",
            "codex-reset.com",
            "api.github.com",
            "api.vxtwitter.com",
        }
        return httpx.Response(503)

    return PublicArchive(
        lambda: known or set(),
        transport=httpx.MockTransport(respond),
        sightings_path=sightings_path,
    ), seen_requests


def test_combines_archives_rejects_foreign_links_and_deduplicates():
    post = item(POST, is_reply=False)
    reply = item(REPLY, is_reply=True, in_reply_to_tweet_id=PARENT, replying_to="peer")
    known = {OTHER}
    archive, urls = source(
        feed=[post, reply, item(OTHER, is_reply=False)],
        history=[post, item(PARENT, url=f"https://x.com/other/status/{PARENT}")],
        known=known,
    )
    rows = asyncio.run(archive.capture(HANDLE))
    assert [r["id"] for r in rows] == [POST, REPLY]
    assert rows[0]["date"].startswith("2026-12-11T19:38:50")
    assert rows[1]["is_reply"] and rows[1]["in_reply_to_id"] == PARENT
    known.update((POST, REPLY))
    assert asyncio.run(archive.capture(HANDLE)) == []
    assert not any("vxtwitter" in url for url in urls)


def test_history_serves_complete_rows_while_other_sources_are_down():
    archive, _ = source(history=[item(POST, is_reply=False)])
    rows = asyncio.run(archive.capture(HANDLE))
    assert [(r["id"], r["text"], r["discovery_source"]) for r in rows] == [
        (POST, "archived text", HISTORY)
    ]


def test_source_race_survives_restart_and_late_arrival_does_not_republish(tmp_path):
    path = tmp_path / "sightings.db"
    post_id = str((int(datetime.now(UTC).timestamp() * 1000) + 60000 - 1288834974657) << 22)
    primary = item(post_id, is_reply=True)
    extra = {"id": post_id, "sourceUrl": BASE + post_id, "isReply": True, "text": "reply"}
    archive, _ = source(posts=[extra, extra], history=[primary], sightings_path=path)
    rows = asyncio.run(archive.capture(HANDLE))
    assert len(rows) == 1 and rows[0]["is_reply"]
    assert rows[0]["first_seen_sources"] == sorted([HISTORY, POSTS])
    archive, _ = source(feed=[primary], known={post_id}, sightings_path=path)
    assert asyncio.run(archive.capture(HANDLE)) == []
    archive, _ = source(feed=[primary], sightings_path=path)
    assert asyncio.run(archive.capture(HANDLE))[0]["first_seen_sources"] == sorted([HISTORY, POSTS])
    with closing(sqlite3.connect(path)) as db:
        times = dict(db.execute("SELECT source, first_poll FROM sightings"))
    assert times[FEED] > times[POSTS] == times[HISTORY]


def test_new_archive_alone_serves_backlog_without_awarding_a_win(tmp_path):
    post = {"id": POST, "sourceUrl": BASE + POST, "isReply": False, "text": "original"}
    archive, _ = source(
        posts=[post, {**post, "id": OTHER}], sightings_path=tmp_path / "sightings.db"
    )
    rows = asyncio.run(archive.capture(HANDLE))
    assert [(r["id"], r["discovery_source"], r["is_reply"]) for r in rows] == [(POST, POSTS, False)]
    assert "first_seen_sources" not in rows[0]


def test_github_backfill_throttles_commit_requests_and_verifies_mirror():
    report = f"## Most recent replies\n**Link**: {BASE}{REPLY}\n**Original link**: https://x.com/peer/status/{PARENT}"
    mirror = httpx.Response(
        200,
        json={
            "tweetID": REPLY,
            "tweetURL": BASE + REPLY,
            "user_screen_name": HANDLE,
            "text": "reply",
        },
    )
    archive, urls = source(github=report, mirror=mirror)
    rows = asyncio.run(archive.capture(HANDLE))
    assert rows[0]["text"] == "reply" and rows[0]["in_reply_to_id"] == PARENT
    asyncio.run(archive.capture(HANDLE))
    assert sum("api.github.com" in url for url in urls) == 1


@pytest.mark.parametrize(
    "mirror",
    [
        httpx.Response(429),
        httpx.Response(
            200,
            json={
                "tweetID": REPLY,
                "tweetURL": BASE + REPLY,
                "user_screen_name": "other",
                "text": "foreign",
            },
        ),
    ],
)
def test_mirror_failure_preserves_later_complete_rows(mirror):
    archive, _ = source(feed=[item(REPLY), item(POST, is_reply=False)], mirror=mirror)
    with pytest.raises(TabCaptureError) as exc:
        asyncio.run(archive.capture(HANDLE))
    assert [r["id"] for r in exc.value.rows] == [POST]


def test_stale_snapshots_preserve_rows_but_do_not_claim_a_healthy_pass():
    archive, _ = source(history=[item(POST, is_reply=False)], stale=True)
    with pytest.raises(TabCaptureError) as exc:
        asyncio.run(archive.capture(HANDLE))
    assert [r["id"] for r in exc.value.rows] == [POST]
