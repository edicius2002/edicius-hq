"""Measure an authenticated Precios PE navigation in a fresh, isolated Chrome session."""

import argparse
import json
import math
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import sync_playwright

OBSERVER = (
    Path(__file__)
    .with_name("precios_paint_observer.js")
    .read_text(encoding="utf-8-sig")
)
LINK = 'a[href="/precios-pe"]:visible'


def relay_path(url, origin):
    parts = urlsplit(url)
    if (parts.scheme, parts.netloc) != origin or parts.path != "/api/precios":
        return None
    path = parse_qs(parts.query).get("path", [""])[0].partition("?")[0]
    if path == "/":
        return "/api/hq-ui/index.html"
    if re.fullmatch(r"/api/offer/\d+(/eventos)?", path):
        return re.sub(r"/\d+", "/:id", path)
    if re.fullmatch(r"/api/[a-z][a-z/.-]*", path):
        return path
    return "(other)"


def summary(samples):
    result = {}
    for mode in ("cold", "warm"):
        group = [s for s in samples if s["mode"] == mode]
        offers = sorted(
            s["visible_ms"]["offer"] for s in group if "offer" in s["visible_ms"]
        )
        first = {
            k: sum(s["first"] == k for s in group)
            for k in ("offer", "empty", "error", "timeout")
        }
        result[mode] = {
            "attempts": len(group),
            "first_outcomes": first,
            "attempts_with_offer": len(offers),
            "attempts_with_http_504": sum(
                any(r["status"] == 504 for r in s["requests"]) for s in group
            ),
            "offer_ms": {
                f"p{p}": offers[math.ceil(p * len(offers) / 100) - 1]
                if offers
                else None
                for p in (50, 95)
            },
        }
    return result


def measure_click(page, mode, window_ms):
    parts = urlsplit(page.url)
    origin = (parts.scheme, parts.netloc)
    records = {}

    def request_started(request):
        path = relay_path(request.url, origin)
        if path:
            records[request] = {
                "path": path,
                "clock_ms": time.time_ns() / 1e6,
                "status": None,
                "state": "pending",
                "ttfb_ms": None,
                "total_ms": None,
            }

    def response_received(response):
        if response.request in records:
            item = records[response.request]
            item["status"] = response.status
            value = response.header_value("x-precios-request-id")
            if value and re.fullmatch(r"[a-fA-F0-9-]{36}", value):
                item["request_id"] = value

    def request_ended(request):
        if request in records:
            records[request]["state"] = "failed" if request.failure else "finished"

    link = page.locator(LINK).first
    link.evaluate(OBSERVER)
    events = {
        "request": request_started,
        "response": response_received,
        "requestfinished": request_ended,
        "requestfailed": request_ended,
    }
    for event, callback in events.items():
        page.on(event, callback)
    try:
        link.click()
        page.wait_for_function("window.__preciosPaint !== null")
        page.evaluate(
            """async (windowMs) => {
          const state = window.__preciosPaint;
          const remaining = state.start + windowMs - (performance.timeOrigin + performance.now());
          await new Promise(done => setTimeout(done, Math.max(0, remaining)));
          state.stopped = true;
        }""",
            window_ms,
        )
        state = page.evaluate("window.__preciosPaint")
        rows = []
        for request, row in records.items():
            timing = request.timing
            observed = row.pop("clock_ms")
            start = timing["startTime"] if timing["startTime"] > 0 else observed
            row["start_ms"] = round(start - state["start"])
            if timing["responseStart"] >= 0:
                row["ttfb_ms"] = round(timing["responseStart"])
            if timing["responseEnd"] >= 0:
                row["total_ms"] = round(timing["responseEnd"])
            rows.append(row)
        marks = {k: v for k, v in state["marks"].items() if v <= window_ms}
        first = min(marks, key=marks.get) if marks else "timeout"
        return {
            "mode": mode,
            "first": first,
            "visible_ms": marks,
            "requests": sorted(rows, key=lambda r: r["start_ms"]),
        }
    finally:
        for event, callback in events.items():
            page.remove_listener(event, callback)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="First visible offer requires a name and current price in the iframe viewport. "
        "The observer also records visible empty/error states through the full window. "
        "Cold clears only this session's browser HTTP cache immediately before the click. "
        "Warm repeats the same HQ navigation with the cache retained. Server cache state "
        "is uncontrolled. Nearest-rank offer percentiles use attempts with a visible offer.",
    )
    parser.add_argument(
        "--start-url", required=True, help="An HQ route with the Precios PE link"
    )
    parser.add_argument("--pairs", type=int, default=1)
    parser.add_argument("--window-ms", type=int, default=32000)
    parser.add_argument("--channel", default="chrome")
    parser.add_argument(
        "--compare",
        action="store_true",
        help="Collect before and after in the same Chrome session; emit one JSON object per phase (JSONL).",
    )
    args = parser.parse_args()
    if args.pairs < 1 or args.window_ms < 1:
        parser.error("pairs and window-ms must be positive")
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(channel=args.channel, headless=False)
        page = browser.new_page(viewport={"width": 1440, "height": 1000})
        page.goto(args.start_url)
        print(
            "Sign in in the new window and leave it on an HQ route other than Precios PE. "
            "Press Enter here when ready.",
            file=sys.stderr,
            flush=True,
        )
        input()
        if urlsplit(page.url).path.rstrip("/") == "/precios-pe":
            parser.error("Start from a different HQ route with the Precios PE link.")
        landing = page.url
        session = page.context.new_cdp_session(page)
        for phase in ("before", "after") if args.compare else ("single",):
            if phase == "after":
                print(
                    "Baseline written. Press Enter when the candidate is available on the "
                    "same HQ origin.",
                    file=sys.stderr,
                    flush=True,
                )
                input()
            started = datetime.now(timezone.utc).isoformat()
            samples = []
            for _ in range(args.pairs):
                for mode in ("cold", "warm"):
                    page.bring_to_front()
                    page.goto(landing, wait_until="domcontentloaded")
                    if mode == "cold":
                        session.send("Network.clearBrowserCache")
                    samples.append(measure_click(page, mode, args.window_ms))
            print(
                json.dumps(
                    {
                        "source": "interactive_browser",
                        "phase": phase,
                        "started_utc": started,
                        "origin": urlsplit(landing).hostname,
                        "browser_version": browser.version,
                        "window_ms": args.window_ms,
                        "viewport": [1440, 1000],
                        "attempts": samples,
                        "summary": summary(samples),
                    }
                ),
                flush=True,
            )
        browser.close()


if __name__ == "__main__":
    main()
