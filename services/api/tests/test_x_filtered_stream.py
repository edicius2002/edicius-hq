import asyncio
import json
from unittest.mock import AsyncMock

import httpx
import pytest

from app.services.x_filtered_stream import RULE, ensure_rule, post_from_event, watch_stream


def event():
    return {
        "matching_rules": [{"id": "7"}],
        "includes": {
            "users": [{"id": "1", "username": "thsottiaux"}, {"id": "2", "username": "peer"}]
        },
        "data": {
            "id": "2131473806346813510",
            "author_id": "1",
            "text": "preview",
            "note_tweet": {"text": "full post"},
            "created_at": "2026-12-11T19:38:50.958Z",
        },
    }


def test_original_reply_and_foreign_matches():
    message = event()
    row = post_from_event(message, "7")
    assert row and row["text"] == "full post" and not row["is_reply"]
    assert row["url"] == "https://x.com/thsottiaux/status/2131473806346813510"
    assert post_from_event(message, "another-rule") is None
    message["data"].update(
        referenced_tweets=[{"type": "replied_to", "id": "3"}], in_reply_to_user_id="2"
    )
    row = post_from_event(message, "7")
    assert row and row["is_reply"] and row["in_reply_to_id"] == "3"
    assert row["in_reply_to_username"] == "peer"
    message["data"]["referenced_tweets"] = [{"type": "retweeted", "id": "3"}]
    assert post_from_event(message, "7") is None
    message["data"].update(author_id="2", referenced_tweets=[{"type": "quoted", "id": "3"}])
    assert post_from_event(message, "7") is None


def test_reuses_matching_rule_on_later_page():
    def respond(req):
        assert req.method == "GET"
        if "pagination_token" in req.url.params:
            return httpx.Response(200, json={"data": [{"id": "7", "value": RULE}]})
        return httpx.Response(
            200, json={"data": [{"id": "8", "value": "other"}], "meta": {"next_token": "next"}}
        )

    async def scenario():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            assert await ensure_rule(client) == "7"

    asyncio.run(scenario())


def test_reconnects_after_rate_limit_and_delivers_post(monkeypatch):
    attempts = 0
    sleep = AsyncMock()
    monkeypatch.setattr("app.services.x_filtered_stream.asyncio.sleep", sleep)

    def respond(request):
        nonlocal attempts
        assert request.headers["authorization"] == "Bearer test-token"
        if request.url.path.endswith("/rules"):
            if request.method == "POST":
                assert json.loads(request.content)["add"][0]["value"] == RULE
                return httpx.Response(201, json={"data": [{"id": "7", "value": RULE}]})
            return httpx.Response(
                200, json={"data": [] if attempts == 0 else [{"id": "7", "value": RULE}]}
            )
        attempts += 1
        if attempts == 1:
            return httpx.Response(429, headers={"Retry-After": "80"})
        assert "author_id" in request.url.params["expansions"]
        return httpx.Response(200, text="\r\n" + json.dumps(event()) + "\n")

    async def receive(row):
        assert row["id"] == "2131473806346813510"
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(watch_stream("test-token", receive, transport=httpx.MockTransport(respond)))
    assert attempts == 2
    sleep.assert_awaited_once_with(80)
