"""Discover Tibo's public post links and verify each new post with X oEmbed."""

from __future__ import annotations

import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, timezone
from html.parser import HTMLParser
from typing import Any

import httpx

from app.services.tweet_watcher import TabCaptureError, TimelineHTTPError

HANDLE = "thsottiaux"
REPOSITORY = "PengZoneLab/thsottiaux-Tibo-x-monitor"
LINK = re.compile(
    r"^\s*(?:-\s*)?(link|original link):\s*https://(?:x|twitter)\.com/(\w+)/status/(\d{15,20})\b",
    re.I,
)


@dataclass
class Entry:
    post_id: str
    reply: bool
    parent: str | None = None
    parent_handle: str | None = None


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


class PostText(HTMLParser):
    """Only the post paragraph, excluding X's attribution and date footer."""

    def __init__(self) -> None:
        super().__init__()
        self.paragraph = False
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list) -> None:
        if tag == "p":
            self.paragraph = True
        elif self.paragraph and tag == "br":
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag == "p":
            self.paragraph = False

    def handle_data(self, data: str) -> None:
        if self.paragraph:
            self.parts.append(data)


class PublicArchive:
    def __init__(
        self,
        known_ids: Callable[[], set[str]],
        *,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.known_ids = known_ids
        self.transport = transport

    async def discover(self, client: httpx.AsyncClient) -> dict[str, Entry]:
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
        return found

    async def capture(self, handle: str) -> list[dict[str, Any]]:
        if handle.lower() != HANDLE:
            raise ValueError("Public archive only tracks @thsottiaux")
        rows: list[dict[str, Any]] = []
        source = "archive"
        try:
            async with httpx.AsyncClient(
                transport=self.transport, timeout=15, follow_redirects=True
            ) as client:
                candidates = await self.discover(client)
                known = self.known_ids()
                source = "oembed"
                for item in candidates.values():
                    if item.post_id in known:
                        continue
                    url = f"https://x.com/{HANDLE}/status/{item.post_id}"
                    response = await client.get(
                        "https://publish.twitter.com/oembed",
                        params={"url": url, "omit_script": "true", "hide_thread": "true"},
                    )
                    if response.status_code in (404, 410):
                        continue
                    response.raise_for_status()
                    embed = response.json()
                    if embed["url"].replace("https://twitter.com/", "https://x.com/") != url:
                        raise ValueError("oEmbed returned a different author or post")
                    body = PostText()
                    body.feed(embed["html"])
                    body.close()
                    if not body.parts:
                        raise ValueError("oEmbed returned no post paragraph")
                    # X Snowflake IDs encode the publication time in milliseconds.
                    millis = (int(item.post_id) >> 22) + 1288834974657
                    rows.append(
                        {
                            "id": item.post_id,
                            "date": datetime.fromtimestamp(millis / 1000, UTC).isoformat(),
                            "text": "".join(body.parts),
                            "url": url,
                            "discovery_source": f"https://github.com/{REPOSITORY}",
                            "is_reply": item.reply,
                            "in_reply_to_id": item.parent,
                            "in_reply_to_username": item.parent_handle,
                        }
                    )
        except httpx.HTTPStatusError as exc:
            raise TabCaptureError(
                "feed", TimelineHTTPError(exc.response.status_code, source), rows
            ) from exc
        except (httpx.RequestError, ValueError, KeyError, IndexError, TypeError) as exc:
            raise TabCaptureError("feed", exc, rows) from exc
        return rows
