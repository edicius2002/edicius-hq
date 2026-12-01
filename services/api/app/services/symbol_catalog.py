"""Build the browser's daily instrument directory independently of interactive requests."""

import asyncio
import base64
import csv
import gzip
import hashlib
import json
import logging
import re

import httpx

from app.adapters import registry
from app.adapters.models import SymbolHit
from app.services.collector_cloud import CollectorCloud
from app.services.market_worker import symbol_hit_wire

LOGGER = logging.getLogger(__name__)
NASDAQ_DIRECTORY = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqtraded.txt"
BINANCE_DIRECTORY = "https://data-api.binance.vision/api/v3/exchangeInfo"
EXCHANGES = {"N": "NYSE", "P": "NYSE Arca", "A": "NYSE American", "Q": "Nasdaq", "Z": "Cboe BZX"}


def listed_securities(text: str) -> list[SymbolHit]:
    lines = text.strip().splitlines()
    if not lines or not lines[-1].startswith("File Creation Time:"):
        raise ValueError("incomplete Nasdaq directory")
    hits = []
    for row in csv.DictReader((line for line in lines[:-1] if line), delimiter="|"):
        symbol = row["Symbol"]
        exchange = EXCHANGES.get(row["Listing Exchange"])
        if row["Nasdaq Traded"] != "Y" or row["Test Issue"] != "N" or not exchange:
            continue
        # A class share like BRK.B trades as BRK-B on Yahoo. Other special
        # suffixes use provider-specific spellings and remain discoverable there.
        if not re.fullmatch(r"[A-Z0-9]+(?:\.[A-Z])?", symbol):
            continue
        name = row["Security Name"].strip()
        if name:
            hits.append(
                SymbolHit(
                    symbol.replace(".", "-"),
                    name,
                    "etf" if row["ETF"] == "Y" else "equity",
                    exchange,
                )
            )
    return hits


async def collect_catalog(client: httpx.AsyncClient) -> tuple[str, str]:
    stocks, crypto = await asyncio.gather(
        client.get(NASDAQ_DIRECTORY),
        client.get(
            BINANCE_DIRECTORY, params={"symbolStatus": "TRADING", "showPermissionSets": "false"}
        ),
    )
    stocks.raise_for_status()
    crypto.raise_for_status()
    # Parsing the directories and compressing the edition must leave the
    # market worker's event loop available for chart and search requests.
    return await asyncio.to_thread(encode_catalog, stocks, crypto)


def encode_catalog(stocks: httpx.Response, crypto: httpx.Response) -> tuple[str, str]:
    listings = listed_securities(stocks.text)
    pairs = [
        SymbolHit(row["symbol"], f"{row['baseAsset']}/{row['quoteAsset']}", "crypto", "Binance")
        for row in crypto.json()["symbols"]
        if row["status"] == "TRADING"
        and row["isSpotTradingAllowed"] is True
        and row["symbol"].isascii()
        and registry.provider_for(row["symbol"]) == "binance"
    ]
    if not listings or not pairs:
        raise ValueError("empty instrument directory")
    instruments = {hit.symbol: hit for hit in (*listings, *pairs)}
    raw = json.dumps(
        [symbol_hit_wire(instruments[s]) for s in sorted(instruments)],
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode()
    return hashlib.sha256(raw).hexdigest(), base64.b64encode(gzip.compress(raw, mtime=0)).decode()


async def maintain_symbol_catalog(cloud: CollectorCloud) -> None:
    while True:
        try:
            async with httpx.AsyncClient(timeout=30, follow_redirects=True) as client:
                version, payload = await collect_catalog(client)
            await asyncio.to_thread(cloud.publish_symbol_catalog, version, payload)
        except Exception as error:  # noqa: BLE001 - retain the previous edition and retry
            LOGGER.warning("market catalog refresh failed (%s)", type(error).__name__)
            await asyncio.sleep(15 * 60)
        else:
            await asyncio.sleep(24 * 60 * 60)
