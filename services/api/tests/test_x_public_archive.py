import asyncio
from datetime import UTC, datetime, timedelta

import httpx
import pytest

from app.services.tweet_watcher import TabCaptureError
from app.services.x_public_archive import PublicArchive

POST = "2127647342405054646"
REPLY = "2127649979397525698"
PARENT = "2127428739588108438"
BASE = "https://x.com/thsottiaux/status/"
REPORT = f"""## Today's original posts
**Link**: {BASE}{POST}
## Today's replies to others
**Link**: {BASE}{REPLY}
**Original link**: https://x.com/other/status/{PARENT}
"""


def source(known, *, failed_reply=False, age=0, report=REPORT):
    requests = []

    def respond(request):
        if request.url.host == "api.github.com":
            stamp = datetime.now(UTC) - timedelta(hours=age)
            return httpx.Response(
                200, json=[{"sha": "a" * 40, "commit": {"committer": {"date": stamp.isoformat()}}}]
            )
        if request.url.host == "raw.githubusercontent.com":
            return httpx.Response(200, text=report)
        assert request.url.host == "publish.twitter.com"
        url = request.url.params["url"]
        requests.append(url)
        if failed_reply and url.endswith(REPLY):
            return httpx.Response(429)
        return httpx.Response(
            200,
            json={
                "url": url,
                "html": '<blockquote class="twitter-tweet"><p>Hello &amp; bye<br>again</p>metadata</blockquote>',
            },
        )

    return PublicArchive(lambda: known, transport=httpx.MockTransport(respond)), requests


def test_reads_both_kinds_once_and_skips_archived_ids():
    known = set()
    archive, requests = source(known)
    rows = asyncio.run(archive.capture("thsottiaux"))
    assert [r["id"] for r in rows] == [POST, REPLY]
    assert rows[0]["text"] == "Hello & bye\nagain"
    assert not rows[0]["is_reply"]
    assert rows[1]["is_reply"] and rows[1]["in_reply_to_id"] == PARENT
    assert rows[1]["date"].startswith("2026-12-01T06:24:19")
    known.update([POST, REPLY])
    assert asyncio.run(archive.capture("thsottiaux")) == []
    assert requests == [BASE + POST, BASE + REPLY]


def test_later_failure_preserves_verified_rows_for_retry():
    archive, _ = source(set(), failed_reply=True)
    with pytest.raises(TabCaptureError) as failure:
        asyncio.run(archive.capture("thsottiaux"))
    assert failure.value.failure.source == "oembed"
    assert failure.value.failure.code == "x-http-429"
    assert [r["id"] for r in failure.value.rows] == [POST]


@pytest.mark.parametrize("age, report", [(18, REPORT), (0, "# unexpected format")])
def test_does_not_report_broken_or_stale_discovery_as_a_success(age, report):
    archive, requests = source(set(), age=age, report=report)
    with pytest.raises(TabCaptureError):
        asyncio.run(archive.capture("thsottiaux"))
    assert not requests
