import asyncio
import base64
import gzip
import hashlib
import json

import httpx
import pytest

from app.services.symbol_catalog import NASDAQ_DIRECTORY, collect_catalog

HEADER = "Nasdaq Traded|Symbol|Security Name|Listing Exchange|ETF|Test Issue"
LISTINGS = [
    "Y|BRK.B|Berkshire Hathaway|N|N|N",
    "Y|SPY|SPDR S&P 500|P|Y|N",
    "Y|TEST|Test stock|Q|N|Y",
]
FOOTER = "File Creation Time: 1201202611:02|||||"


def collect(lines, symbols):
    def respond(request):
        if str(request.url) == NASDAQ_DIRECTORY:
            return httpx.Response(200, text="\n".join([HEADER, *lines]))
        return httpx.Response(200, json={"symbols": symbols})

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            return await collect_catalog(client)

    return asyncio.run(run())


PAIR = {
    "symbol": "BTCUSDT",
    "baseAsset": "BTC",
    "quoteAsset": "USDT",
    "status": "TRADING",
    "isSpotTradingAllowed": True,
}


def test_versioned_catalog_contains_only_routable_instruments_in_stable_order():
    symbols = [PAIR, {**PAIR, "symbol": "ETHBTC"}, {**PAIR, "symbol": "ABCUSDT", "status": "BREAK"}]
    version, payload = collect([*LISTINGS, FOOTER], symbols)
    assert collect([*reversed(LISTINGS), FOOTER], symbols) == (version, payload)
    raw = gzip.decompress(base64.b64decode(payload))
    assert hashlib.sha256(raw).hexdigest() == version
    assert [(row["symbol"], row["kind"]) for row in json.loads(raw)] == [
        ("BRK-B", "equity"),
        ("BTCUSDT", "crypto"),
        ("SPY", "etf"),
    ]


@pytest.mark.parametrize(("listings", "pairs"), [(LISTINGS, [PAIR]), ([*LISTINGS, FOOTER], [])])
def test_partial_source_cannot_replace_the_last_complete_edition(listings, pairs):
    with pytest.raises(ValueError):
        collect(listings, pairs)
