"""Receive Tibo's posts directly from the X API v2 filtered stream."""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Awaitable, Callable
from typing import Any

import httpx

from app.services.x_public_archive import HANDLE

LOGGER = logging.getLogger(__name__)
STREAM = "https://api.x.com/2/tweets/search/stream"
RULE = f"from:{HANDLE} -is:retweet"


async def ensure_rule(client: httpx.AsyncClient) -> str:
    """Reuse the exact rule, including one previously created by another client."""
    params = {"max_results": "1000"}
    while True:
        response = await client.get(f"{STREAM}/rules", params=params)
        response.raise_for_status()
        page = response.json()
        for rule in page.get("data", []):
            if rule["value"] == RULE:
                return str(rule["id"])
        token = page.get("meta", {}).get("next_token")
        if not token:
            break
        params["pagination_token"] = token
    response = await client.post(
        f"{STREAM}/rules", json={"add": [{"value": RULE, "tag": "edicius-tibo"}]}
    )
    response.raise_for_status()
    for rule in response.json().get("data", []):
        if rule["value"] == RULE:
            return str(rule["id"])
    raise ValueError("X did not confirm the Tibo stream rule")


def post_from_event(event: dict[str, Any], rule_id: str) -> dict[str, Any] | None:
    if not any(rule["id"] == rule_id for rule in event.get("matching_rules", [])):
        return None
    post = event["data"]
    # A quote of a matching post can match the rule too. Verify the actual author.
    users = {user["id"]: user["username"] for user in event["includes"]["users"]}
    if users.get(post["author_id"], "").lower() != HANDLE:
        return None
    references = post.get("referenced_tweets", [])
    if any(ref["type"] == "retweeted" for ref in references):
        return None
    parent = next((ref["id"] for ref in references if ref["type"] == "replied_to"), None)
    return {
        "id": post["id"],
        "date": post["created_at"],
        "text": (post.get("note_tweet") or post.get("note_post") or {}).get("text") or post["text"],
        "url": f"https://x.com/{HANDLE}/status/{post['id']}",
        "discovery_source": STREAM,
        "is_reply": parent is not None,
        "in_reply_to_id": parent,
        "in_reply_to_username": users.get(post.get("in_reply_to_user_id")),
    }


async def watch_stream(
    token: str,
    receive: Callable[[dict[str, Any]], Awaitable[None]],
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> None:
    params = {
        "tweet.fields": "created_at,author_id,referenced_tweets,in_reply_to_user_id,note_tweet",
        "expansions": "author_id,in_reply_to_user_id",
        "user.fields": "username",
    }
    delay = 5
    async with httpx.AsyncClient(
        headers={"Authorization": f"Bearer {token}"},
        timeout=httpx.Timeout(15, read=90),
        transport=transport,
    ) as client:
        while True:
            try:
                rule_id = await ensure_rule(client)
                async with client.stream("GET", STREAM, params=params) as response:
                    response.raise_for_status()
                    LOGGER.info("Connected to the X filtered stream for @%s", HANDLE)
                    async for line in response.aiter_lines():
                        if not line.strip():
                            delay = 5
                            continue
                        event = json.loads(line)
                        if "data" not in event and ("errors" in event or "title" in event):
                            raise ValueError("X sent a stream error")
                        row = post_from_event(event, rule_id)
                        if row is not None:
                            await receive(row)
                        delay = 5
                LOGGER.warning("X filtered stream disconnected")
            except httpx.HTTPStatusError as error:
                status = error.response.status_code
                if status in (401, 402, 403):
                    delay = 900
                if status == 429:
                    reset = error.response.headers.get("x-rate-limit-reset", "")
                    retry = error.response.headers.get("retry-after", "")
                    delay = max(delay, 60, int(retry) if retry.isdecimal() else 0)
                    if reset.isdecimal():
                        delay = max(delay, int(reset) - int(time.time()) + 1)
                LOGGER.warning("X filtered stream HTTP %d; retrying in %ds", status, delay)
            except (httpx.RequestError, ValueError, KeyError, OSError) as error:
                LOGGER.warning("X filtered stream interrupted (%s)", type(error).__name__)
            await asyncio.sleep(delay)
            delay = min(delay * 2, 300)
