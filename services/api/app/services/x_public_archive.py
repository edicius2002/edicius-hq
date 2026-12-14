"""Collect Tibo's posts from public archives without an X account or API credentials."""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import httpx

from app.services.tweet_sightings import record_sightings
from app.services.tweet_watcher import TabCaptureError

HANDLE = "thsottiaux"
REPOSITORY = "PengZoneLab/thsottiaux-Tibo-x-monitor"
FEED = "https://codex-reset.com/api/feed"
HISTORY = "https://www.codexreset-news.com/api/v1/tibo/history"
POSTS = "https://codexresets.net/api/v1/posts"
GITHUB = f"https://github.com/{REPOSITORY}"
LOGGER = logging.getLogger(__name__)
SOURCE_ERRORS = (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError, AttributeError)
LINK = re.compile(
    r"^\s*(?:-\s*)?(link|original link):\s*https://(?:x|twitter)\.com/(\w+)/status/(\d{15,20})\b",
    re.I,
)


@dataclass
class Entry:
    post_id: str
    reply: bool | None
    parent: str | None = None
    parent_handle: str | None = None
    text: str | None = None
    source: str = GITHUB


def entries(report: str) -> dict[str, Entry]:
    found: dict[str, Entry] = {}
    section: bool | None = None
    kind: bool | None = None
    current: Entry | None = None
    for line in report.splitlines():
        line = line.replace("**", "").strip()
        if line.startswith("#"):
            title = line.lower()
            section = True if "repl" in title else False if "original post" in title else None
            kind, current = section, None
        elif re.match(r"(?:previous |latest |newest )?original post at ", line, re.I):
            kind, current = False, None
        elif re.match(r"(?:previous |latest |newest )?reply at ", line, re.I):
            kind, current = True, None
        elif not line:
            current, kind = None, section
        elif match := LINK.match(line):
            label, author, post_id = match.groups()
            if label.lower() == "original link":
                if current:
                    current.reply = True
                    current.parent, current.parent_handle = post_id, author
            elif author.lower() == HANDLE and kind is not None:
                current = found.setdefault(post_id, Entry(post_id, kind))
            else:
                current = None
    return found


def canonical(post_id: str, url: object) -> bool:
    return bool(re.fullmatch(r"[0-9]{15,20}", post_id)) and url in (
        f"https://x.com/{HANDLE}/status/{post_id}",
        f"https://twitter.com/{HANDLE}/status/{post_id}",
    )


async def json_archive(client: httpx.AsyncClient, source: str) -> tuple[dict[str, Entry], bool]:
    response = await client.get(source)
    response.raise_for_status()
    doc = response.json()
    if source == FEED:
        if doc["profile"]["handle"] != HANDLE or doc["source_scope"] != "timeline":
            raise ValueError("Unexpected feed profile")
        items = [*doc["tweets"], *doc.get("radar_context", [])]
        scanned = doc["fetched_at"]
    elif source == POSTS:
        items = doc["posts"]
        scanned = doc["generatedAt"]
    else:
        if doc["handle"] != HANDLE or not doc["available"]:
            raise ValueError("History unavailable")
        items = doc["items"]
        scanned = doc["generated_at"]
    fresh = not doc.get("stale") and datetime.now(UTC) - datetime.fromisoformat(
        scanned
    ) < timedelta(hours=12)
    found: dict[str, Entry] = {}
    for item in items:
        post_id = str(item.get("id", ""))
        if not canonical(post_id, item.get("sourceUrl" if source == POSTS else "url")):
            continue
        reply = item.get("isReply" if source == POSTS else "is_reply")
        text = item.get("text")
        found.setdefault(
            post_id,
            Entry(
                post_id,
                reply if isinstance(reply, bool) else None,
                item.get("in_reply_to_tweet_id"),
                item.get("replying_to"),
                text if isinstance(text, str) and text.strip() else None,
                source,
            ),
        )
    if not found:
        raise ValueError("No canonical Tibo posts")
    return found, fresh


async def hydrate(client: httpx.AsyncClient, item: Entry) -> bool:
    response = await client.get(f"https://api.vxtwitter.com/{HANDLE}/status/{item.post_id}")
    if response.status_code in (404, 410):
        return False
    response.raise_for_status()
    post = response.json()
    if (
        str(post["tweetID"]) != item.post_id
        or post["user_screen_name"].lower() != HANDLE
        or not canonical(item.post_id, post["tweetURL"])
    ):
        raise ValueError("Mirror returned a different post")
    if not isinstance(post["text"], str) or not post["text"].strip():
        raise ValueError("Missing post text")
    item.text = post["text"]
    item.parent = item.parent or post.get("replyingToID")
    item.parent_handle = item.parent_handle or post.get("replyingTo")
    if item.reply is None:
        item.reply = bool(
            item.parent
            or item.parent_handle
            or post.get("conversationID") not in (None, item.post_id)
        )
    return True


class PublicArchive:
    def __init__(
        self,
        known_ids: Callable[[], set[str]],
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        sightings_path: Path | None = None,
    ) -> None:
        self.known_ids = known_ids
        self.transport = transport
        self.sightings_path = sightings_path
        self._github_checked = float("-inf")
        self._github_entries: dict[str, Entry] = {}

    async def discover(self, client: httpx.AsyncClient) -> dict[str, Entry]:
        if time.monotonic() - self._github_checked < 600:
            return self._github_entries.copy()
        response = await client.get(
            f"https://api.github.com/repos/{REPOSITORY}/commits",
            params={"path": "latest.md", "sha": "master", "per_page": 1},
        )
        response.raise_for_status()
        commit = response.json()[0]
        scan = datetime.fromisoformat(commit["commit"]["committer"]["date"])
        if datetime.now(UTC) - scan > timedelta(hours=12):
            raise ValueError("Public X archive has had no scan in 12 hours")
        revision = commit["sha"]
        if not re.fullmatch("[0-9a-f]{40}", revision):
            raise ValueError("Invalid public archive revision")
        base = f"https://raw.githubusercontent.com/{REPOSITORY}/{revision}"
        report = await client.get(f"{base}/latest.md")
        report.raise_for_status()
        found = entries(report.text)
        scan_day = scan.astimezone(timezone(timedelta(hours=8))).date()
        for day in (scan_day, scan_day - timedelta(days=1)):
            daily = await client.get(f"{base}/logs/{day}.md")
            if daily.status_code == 404:
                continue
            daily.raise_for_status()
            found.update(entries(daily.text))
        if not found:
            raise ValueError("No recognizable post or reply links in public archive")
        self._github_checked = time.monotonic()
        self._github_entries = found
        return found.copy()

    async def capture(self, handle: str) -> list[dict[str, Any]]:
        if handle.lower() != HANDLE:
            raise ValueError("Public archive only tracks @thsottiaux")
        rows: list[dict[str, Any]] = []
        known = self.known_ids()
        candidates: dict[str, Entry] = {}
        fresh = False
        errors: list[str] = []
        poll = datetime.now(UTC)
        sightings: dict[str, set[str]] = {}
        async with httpx.AsyncClient(
            transport=self.transport, timeout=15, follow_redirects=True
        ) as client:

            async def github() -> tuple[dict[str, Entry], bool]:
                return await self.discover(client), True

            sources = (FEED, HISTORY, POSTS, GITHUB)
            feeds = [json_archive(client, source) for source in sources[:-1]]
            feeds.append(github())
            for source, result in zip(
                sources,
                await asyncio.gather(*feeds, return_exceptions=True),
                strict=True,
            ):
                if isinstance(result, BaseException):
                    if not isinstance(result, SOURCE_ERRORS):
                        raise result
                    errors.append(f"{source}: {type(result).__name__}")
                    continue
                entries_by_id, current = result
                fresh |= current
                sightings[source] = set(entries_by_id)
                for post_id, item in entries_by_id.items():
                    if post_id in known:
                        continue
                    previous = candidates.get(post_id)
                    if (
                        previous is None
                        or (previous.reply is None and item.reply is not None)
                        or (not previous.text and item.text)
                    ):
                        candidates[post_id] = item
            if errors:
                LOGGER.warning("Tibo public archive unavailable: %s", ", ".join(errors))
            winners = (
                record_sightings(self.sightings_path, poll, sightings, candidates.keys())
                if self.sightings_path is not None
                else {}
            )
            mirror_failed = False
            mirror_limited = False
            for item in candidates.values():
                try:
                    if (item.reply is None or not item.text) and (
                        mirror_limited or not await hydrate(client, item)
                    ):
                        continue
                except SOURCE_ERRORS as exc:
                    LOGGER.warning(
                        "Tibo mirror failed for %s (%s)", item.post_id, type(exc).__name__
                    )
                    mirror_failed = True
                    # A rate-limited mirror should receive no more requests this pass.
                    if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code == 429:
                        mirror_limited = True
                    continue
                millis = (int(item.post_id) >> 22) + 1288834974657
                rows.append(
                    {
                        "id": item.post_id,
                        "date": datetime.fromtimestamp(millis / 1000, UTC).isoformat(),
                        "text": item.text,
                        "url": f"https://x.com/{HANDLE}/status/{item.post_id}",
                        "discovery_source": item.source,
                        **(
                            {"first_seen_sources": winners[item.post_id]}
                            if item.post_id in winners
                            else {}
                        ),
                        "is_reply": item.reply,
                        "in_reply_to_id": item.parent,
                        "in_reply_to_username": item.parent_handle,
                    }
                )
        if not fresh or mirror_failed:
            raise TabCaptureError(
                "feed", ValueError("Stale public archives or incomplete mirror reads"), rows
            )
        return rows
