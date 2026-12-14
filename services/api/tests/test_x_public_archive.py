import asyncio
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.services.tweet_watcher import TabCaptureError
from app.services.x_public_archive import FEED, HANDLE, HISTORY, PublicArchive

POST = "2131473806346813510"
REPLY = "2132383076655477167"
OTHER = "2132328102026199477"
PARENT = "2132269369128575455"
BASE = f"https://x.com/{HANDLE}/status/"


def item(post_id, **fields):
    return {"id": post_id, "url": BASE + post_id, "text": "archived text", **fields}


def source(*, feed=None, history=None, github=None, mirror=None, known=None, stale=False):
    seen_requests = []
    stamp = (datetime.now(UTC) - timedelta(hours=24 if stale else 0)).isoformat()

    def respond(request):
        assert "authorization" not in request.headers and "cookie" not in request.headers
        url = str(request.url)
        seen_requests.append(url)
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
            "codex-reset.com",
            "api.github.com",
            "api.vxtwitter.com",
        }
        return httpx.Response(503)

    return PublicArchive(
        lambda: known or set(), transport=httpx.MockTransport(respond)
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
