import os
from dataclasses import dataclass, field
from math import isfinite
from pathlib import Path
from typing import Literal, cast
from uuid import UUID

# Path A user-state keys (expand as features land).
ALLOWED_KV_KEYS = frozenset(
    {
        "prefs",
        "watchlist",
        "portfolio",
        "alert-rules",
        "greenlight",
        "drawings",
        "indicators",
        "chart-views",
        "airfare-routes",
        "greenlight-projector",
    }
)

CORS_ORIGINS = [
    origin.strip()
    for origin in os.getenv(
        "CORS_ORIGINS",
        "http://localhost:5173,http://127.0.0.1:5173",
    ).split(",")
    if origin.strip()
]


@dataclass(frozen=True, slots=True)
class AirfareSupabaseConfig:
    url: str
    secret_key: str = field(repr=False)
    timeout_seconds: float
    batch_size: int


@dataclass(frozen=True, slots=True)
class SupabaseJwtConfig:
    issuer: str
    jwks_url: str
    audience: str
    algorithms: tuple[str, ...] = ("ES256", "RS256")


@dataclass(frozen=True, slots=True)
class CollectorConfig:
    """The Pi-only configuration for service-role collector writes."""

    url: str
    secret_key: str = field(repr=False)
    owner_id: UUID
    timeout_seconds: float = 15.0


def _required(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value:
        raise ValueError(f"{name} must be configured")
    return value


def _positive_float(name: str, default: float) -> float:
    try:
        value = float(os.getenv(name, str(default)))
    except ValueError:
        raise ValueError(f"{name} must be positive") from None
    if not isfinite(value) or value <= 0:
        raise ValueError(f"{name} must be positive")
    return value


def collector_config() -> CollectorConfig:
    """Read the mandatory, fail-closed configuration for Pi collectors."""
    try:
        owner_id = UUID(_required("EDICIUS_OWNER_ID"))
    except ValueError:
        raise ValueError("EDICIUS_OWNER_ID must be a UUID") from None
    return CollectorConfig(
        url=_required("SUPABASE_URL").rstrip("/"),
        secret_key=_required("SUPABASE_SECRET_KEY"),
        owner_id=owner_id,
        timeout_seconds=_positive_float("COLLECTOR_SUPABASE_TIMEOUT_SECONDS", 15.0),
    )


def supabase_jwt_config() -> SupabaseJwtConfig:
    """Return the one Supabase issuer FastAPI is allowed to trust."""
    try:
        url = os.environ["SUPABASE_URL"].rstrip("/")
    except KeyError:
        raise ValueError("SUPABASE_URL must be configured for Supabase JWT verification") from None
    if url != "https://abndifkxpfppmllgxfnu.supabase.co":
        raise ValueError("SUPABASE_URL must name the edicius-hq HTTPS project host")
    issuer = f"{url}/auth/v1"
    return SupabaseJwtConfig(
        issuer=issuer,
        jwks_url=f"{issuer}/.well-known/jwks.json",
        audience="authenticated",
    )


def api_jwt_config() -> SupabaseJwtConfig:
    """Select one trusted issuer for private API routes at process startup."""
    backend = os.getenv("API_AUTH_BACKEND", "").strip().casefold()
    if backend == "supabase":
        return supabase_jwt_config()
    if backend == "neon":
        origin = "https://edicius-hq-web.vercel.app"
        return SupabaseJwtConfig(
            issuer=origin,
            audience=origin,
            jwks_url=f"{origin}/api/auth/jwks",
            algorithms=("ES256",),
        )
    raise ValueError("API_AUTH_BACKEND must be explicitly set to 'supabase' or 'neon'")


def airfare_data_backend() -> Literal["local", "supabase"]:
    """The durable Airfare read store; local remains the one-restart rollback."""
    backend = os.getenv("AIRFARE_DATA_BACKEND", "local").strip().casefold()
    if backend not in {"local", "supabase"}:
        raise ValueError("AIRFARE_DATA_BACKEND must be 'local' or 'supabase'")
    return cast(Literal["local", "supabase"], backend)


def airfare_sync_enabled() -> bool:
    """Whether completed local Airfare passes may replicate to Supabase."""
    raw = os.getenv("AIRFARE_SYNC_ENABLED", "false").strip().casefold()
    if raw in {"1", "true", "yes", "on"}:
        return True
    if raw in {"", "0", "false", "no", "off"}:
        return False
    raise ValueError("AIRFARE_SYNC_ENABLED must be a boolean")


def airfare_sync_backend() -> Literal["supabase", "neon"]:
    """Select the server-side destination for Airfare replication."""
    backend = os.getenv("AIRFARE_SYNC_BACKEND", "").strip().casefold()
    if backend not in {"supabase", "neon"}:
        raise ValueError("AIRFARE_SYNC_BACKEND must be explicitly set to 'supabase' or 'neon'")
    return cast(Literal["supabase", "neon"], backend)


def collector_data_backend() -> Literal["supabase", "neon"]:
    """Require an explicit destination before any collector opens a client."""
    backend = os.getenv("COLLECTOR_DATA_BACKEND", "").strip().casefold()
    if backend not in {"supabase", "neon"}:
        raise ValueError("COLLECTOR_DATA_BACKEND must be explicitly set to 'supabase' or 'neon'")
    return cast(Literal["supabase", "neon"], backend)


def airfare_supabase_config() -> AirfareSupabaseConfig | None:
    """Return cloud configuration only when a cloud Airfare feature is enabled."""
    if airfare_sync_backend() == "neon":
        if airfare_data_backend() == "supabase":
            raise ValueError("Supabase Airfare reads cannot use a Neon sync destination")
        return None
    if airfare_data_backend() == "local" and not airfare_sync_enabled():
        return None

    url = os.getenv("SUPABASE_URL", "").strip()
    secret_key = os.getenv("SUPABASE_SECRET_KEY", "").strip()
    missing = [
        name
        for name, value in (("SUPABASE_URL", url), ("SUPABASE_SECRET_KEY", secret_key))
        if not value
    ]
    if missing:
        raise ValueError(f"{', '.join(missing)} must be configured for cloud Airfare features")

    try:
        timeout_seconds = float(os.getenv("AIRFARE_SUPABASE_TIMEOUT_SECONDS", "15"))
    except ValueError:
        raise ValueError("AIRFARE_SUPABASE_TIMEOUT_SECONDS must be positive") from None
    if not isfinite(timeout_seconds) or timeout_seconds <= 0:
        raise ValueError("AIRFARE_SUPABASE_TIMEOUT_SECONDS must be positive")

    try:
        batch_size = int(os.getenv("AIRFARE_SUPABASE_BATCH_SIZE", "250"))
    except ValueError:
        raise ValueError("AIRFARE_SUPABASE_BATCH_SIZE must be between 1 and 500") from None
    if not 1 <= batch_size <= 500:
        raise ValueError("AIRFARE_SUPABASE_BATCH_SIZE must be between 1 and 500")

    return AirfareSupabaseConfig(
        url=url,
        secret_key=secret_key,
        timeout_seconds=timeout_seconds,
        batch_size=batch_size,
    )


def sky_official_lookup_enabled() -> bool:
    """Whether the opt-in, fail-closed official SKY booking lookup may run."""
    return os.getenv("SKY_OFFICIAL_LOOKUP_ENABLED", "").strip().casefold() in {
        "1",
        "true",
        "yes",
        "on",
    }


def tweet_watch_on_start_enabled() -> bool:
    """Legacy API watcher switch; absent and empty deliberately leave X to the worker."""
    return os.getenv("X_TWEET_WATCH_ON_START", "false").strip().casefold() not in {
        "0",
        "false",
        "no",
    }


def local_data_dir() -> Path:
    return Path(os.getenv("LOCAL_DATA_DIR", ".local-data")).resolve()


def tweets_dir() -> Path:
    """Captured X timelines; an archive distinct from disposable market caches."""
    return local_data_dir() / "tweets"


def kv_dir() -> Path:
    return local_data_dir() / "kv"


def bars_dir() -> Path:
    """Path B: a cache of public market data, never user state."""
    return local_data_dir() / "bars"


def sentiment_dir() -> Path:
    """Path B: the last normalized sentiment snapshot, safe to discard."""
    return local_data_dir() / "sentiment"


def codex_resets_dir() -> Path:
    """Path B: a disposable copy of the public Codex Resets feed."""
    return local_data_dir() / "codex-resets"


def fares_dir() -> Path:
    """
    Path B as well, but an archive rather than a cache.

    Bars can always be refetched, so `bars_dir` may be deleted at any time. A
    fare snapshot cannot: the price on a given day exists nowhere else once the
    day passes, which is the whole point of collecting them. Same data plane,
    different disposability, so a separate directory — nothing that prunes the
    cache should ever find this.
    """
    return local_data_dir() / "fares"


# How many symbols one quote request may carry. Upstream is asked per symbol,
# so this bounds the fan-out as much as the payload — see the cache note below.
MAX_BATCH_SYMBOLS = 48


class Timeframe:
    """
    One row of the timeframe table.

    `yahoo_range` is the window asked for, and the caps are not arbitrary: an
    uncapped `range=max` fetch returns decades of intraday bars and exhausts
    memory, while Yahoo simply stops serving 60m data beyond about two years.
    Both numbers were paid for by the legacy — see `js/investing/config.js`.
    """

    __slots__ = ("binance_interval", "key", "limit", "ttl", "yahoo_interval", "yahoo_range")

    def __init__(
        self,
        key: str,
        yahoo_interval: str,
        yahoo_range: str,
        binance_interval: str,
        limit: int,
        ttl: float,
    ) -> None:
        self.key = key
        self.yahoo_interval = yahoo_interval
        self.yahoo_range = yahoo_range
        self.binance_interval = binance_interval
        self.limit = limit
        self.ttl = ttl


# TTLs track how long a bar of that size stays interesting: polling faster than
# roughly a tenth of the bar period spends requests without showing anything new.
TIMEFRAMES: dict[str, Timeframe] = {
    tf.key: tf
    for tf in (
        Timeframe("1m", "1m", "7d", "1m", 1500, 10.0),
        Timeframe("5m", "5m", "60d", "5m", 1500, 20.0),
        # Yahoo documents/implements 60 days as the intraday retention edge,
        # but `range=60d` can round its start just beyond that edge and answer
        # 422. Leave one day of headroom; losing at most one session is better
        # than making this timeframe intermittently unavailable.
        Timeframe("15m", "15m", "59d", "15m", 1500, 30.0),
        Timeframe("1h", "60m", "1y", "1h", 1500, 60.0),
        Timeframe("1d", "1d", "2y", "1d", 1825, 300.0),
        Timeframe("1w", "1wk", "10y", "1w", 520, 600.0),
        Timeframe("1M", "1mo", "30y", "1M", 360, 1800.0),
    )
}

DEFAULT_TIMEFRAME = "1d"

# A quote is a price now, so it goes stale in seconds. Bars are cached far
# longer, per timeframe above.
QUOTE_TTL_SECONDS = 15.0

# Upstream is unofficial and occasionally slow; a hung request must not hold a
# page open forever.
UPSTREAM_TIMEOUT_SECONDS = 12.0

# A short provider outage must not blank a chart that was already loaded. The
# fallback is explicitly reported as stale on the wire, and one week also
# carries a Friday close across a long weekend without preserving old market
# data indefinitely.
MAX_STALE_BARS_SECONDS = 7 * 24 * 60 * 60

# CNN publishes daily market observations and the captured provider timestamp
# settles near the end of a market day. Four hours bounds an active API process
# to six refreshes a day without leaving a newly published close hidden for a
# full day. The same one-week stale window as bars carries a Friday value over
# a long weekend while still refusing to fossilise the upstream indefinitely.
SENTIMENT_TTL_SECONDS = 4 * 60 * 60
MAX_STALE_SENTIMENT_SECONDS = 7 * 24 * 60 * 60

# The upstream explicitly publishes max-age=60. Matching it means a busy
# Dashboard does not turn into a second poller while still surfacing a reset
# within the source's own freshness window.
CODEX_RESETS_TTL_SECONDS = 60


# --------------------------------------------------------------- airfare ----
#
# Every bound below was measured on 2026-08-18 against the live endpoint rather
# than assumed, except the request budget, which is explicitly a judgement.

# How far ahead Google will answer at all. +330 days returned 23 itineraries;
# +340, +348, +355 and +370 all answered `upstream-error`. A watched departure
# beyond this is not a slow route, it is a route that can never collect.
MAX_DEPARTURE_HORIZON_DAYS = 330

# The free daily history thins out long before the booking horizon does: 61
# points at +200 days, 52 at +280, none at all by +330. Past this, expect to
# start a series from scratch.
HISTORY_HORIZON_DAYS = 200

# Polling floor. Not a machine limit — a data one. Two snapshots 23 seconds
# apart were identical, and so were two 8 minutes apart; the first change
# appeared across 11.5 hours. Below half an hour the marginal information is
# close to zero, and 15 minutes is the point past which we would only be
# spending the one budget that matters.
AIRFARE_NEAR_PILOT = os.getenv("AIRFARE_NEAR_PILOT") == "1"
AIRFARE_CADENCE_STAGE = os.getenv("AIRFARE_CADENCE_STAGE") if AIRFARE_NEAR_PILOT else None
MIN_POLL_MINUTES = 10 if AIRFARE_NEAR_PILOT else 15

# Polling ceiling. Slower than daily puts us below the resolution of the
# history Google gives away for free, which is already one point per day.
MAX_POLL_MINUTES = 24 * 60

# How many upstream requests one day may spend, and **by default there is no
# such number**. `None` is the ceiling being off, not a ceiling of zero.
#
# There was one and it was 600, sized against the owner's watchlist at 442
# requests a day and against the busiest day this address has ever actually sent
# — 329, which is the only measured figure in the pair and survives below as
# `BUSIEST_DAY_ON_RECORD`. What settled it now is the sentence that has been at
# the top of this note the whole time: the endpoint is unmetered, so the real
# limit is how much traffic this address can send before Google stops answering,
# and that number is unknown and deliberately unprobed. 600 was never that
# number. It was a guess wearing the shape of one — and on 2026-08-22 a day
# reached it, at which point the collector stopped, not because anything
# upstream had objected but because we had agreed with ourselves in advance that
# it would.
#
# So a bound nobody has measured no longer stops a pass. What still does is
# real and is untouched: `REQUEST_GAP_SECONDS` paces request starts, while
# `PassLock` allows one board pass and one calendar pass on this address
# at a time, and the cadence table above is what decides that a far month is
# looked at daily rather than half-hourly. Those bound the *rate*, which is what
# an unmetered endpoint actually notices; the ceiling bounded a *count*, which
# it never saw.
#
# **The ledger is not what was removed.** `fare_budget` still writes one line
# per request before it leaves and `GET /api/fares/spend` still reads it back,
# so the day's spend is as visible as it was — see `BUSIEST_DAY_ON_RECORD`. What
# is gone is the refusal, not the record, which is the half that can tell us
# what a busy day now costs. If a day's figure ever wants a stop put back on it,
# `FARES_DAILY_REQUEST_BUDGET` takes a number and the whole enforcement returns
# with it, by then sized against a day somebody has watched rather than against
# this note.
DEFAULT_DAILY_REQUEST_BUDGET: int | None = None

# How long the day files under `fares/spend/` are kept. A day file is one short
# line per request — about 60 bytes, so a 600-request day is 36 KB — and nothing
# reads one after its own day, so what accumulates is a directory, not a disk
# problem: 365 files a year, forever, none of them ever opened again. It used to
# be bounded by the ceiling above; with no ceiling it is bounded by the cadence
# table and the configured gap, which permits about 1.7 million lines in the
# pathological case of nonstop starts at 0.05 seconds, roughly 100 MB. Still a directory
# problem rather than a disk one.
#
# **Ninety days, and this is the one bound in the airfare feature that is
# neither measured nor a judgement about the upstream — it is a judgement about
# us.** The two questions an old day file can answer are "what did a day's
# requests go on", which is asked when tuning the cadence table or the calendar
# windows, and "how much did this address send on the day something went wrong".
# Both are questions about recent behaviour: the cadence table was settled on
# four days of evidence and the 2.43 requests-per-pair figure on one, so a
# quarter is more history than any decision here has ever wanted.
#
# What it costs is real and is why it is not shorter. Deleting a day file
# deletes the only per-request record of that day. The mitigation is that it is
# not the only record of the day at all: `fares/checks/` keeps one heartbeat per
# *look* forever and is never pruned, so the shape of an old day survives to
# within the look-to-request multiplier — exactly 1 for a board, the measured
# 2.43 for a calendar. The archive proper (`fares/history/`, `fares/checks/`)
# stays append-only, because those record what the world cost and cannot be
# collected again once the day passes; this records what we sent.
#
# **It bounds `fares/passes/` too, and that is one decision rather than two.**
# The pass ledger is a line per pass — about 96 lines and 15 KB a day — and its
# lines carry the `passId` that the spend lines join on. Two retention numbers
# would mean spend lines whose pass had already been swept, or the reverse, and
# the join would rot at whichever boundary came first. The sweep itself is the
# same function on a different directory (`fare_budget.prune_day_files`), run at
# the same moment: when a day file is created.
SPEND_RETENTION_DAYS = 90

# The most this address has ever sent in one day, counted from 494 heartbeat
# lines across four days. It was the measured number standing beside a chosen
# one; with the chosen one gone it is **the only figure a reader has to judge
# today's spend against**, which makes it more load-bearing than it was, not
# less. `GET /api/fares/spend` puts it on the wire and the header prints it: 600
# sent today means nothing on its own, and means something the moment it sits
# next to the busiest day anybody has actually observed.
#
# It is a high-water mark and not a limit, and the page has to keep saying so.
# The track that used to draw a fill against the ceiling is gone with the
# ceiling — a bar needs an end, an unbounded day has none, and scaling one to
# this number instead would turn the single measured fact on the strip into
# exactly the invented maximum the ceiling stopped being.
#
# **Stale on purpose until somebody re-counts it.** It is dated evidence — four
# days in August 2026, under a watchlist and a cadence table that have both
# moved since — and the moment a day passes it without incident it is wrong.
# Raising it is a measurement, not an edit: count the heartbeats.
BUSIEST_DAY_ON_RECORD = 329

# How often the scheduled collector fires, in minutes, and therefore how long
# one invocation has.
#
# Not a preference. It is the interval of the Windows task "\Edicius airfare",
# created 2026-08-22, whose command line is recorded in
# `scripts/fares-collect.py`. The task is `MultipleInstances = IgnoreNew`, so an
# invocation that runs past this makes the next firing disappear with no error,
# no log and no missing data that looks unlike a quiet market — `fare_passes`
# carries the measurement, and the reason that ledger exists at all.
#
# Written here rather than described in a comment because a pass now has to fit
# inside it: `collect_due` takes a deadline from this and reports what it ran
# out of window for as `pass-window-full`, the way it already reports what it
# ran out of budget for. A watch holding several months is what made that worth
# building — the first scheduled pass after a month is added polls every day of
# it, because a brand-new month has no heartbeats and nothing in it is
# `not-due`.
SCHEDULER_INTERVAL_MINUTES = 10 if AIRFARE_NEAR_PILOT else 15

# Cadence against how far away the departure is, as (days out, minutes between
# polls). The shape follows the measurement: at 14 days out a fare moved on 27%
# of days with a median jump of 14%, while at 150 days it moved on 22% of days
# by 1.7% — the same frequency carrying a twentieth of the news.
DEFAULT_CADENCE_MINUTES: tuple[tuple[int, int], ...] = (
    (14, 10 if AIRFARE_NEAR_PILOT else 30),
    (45, 30 if AIRFARE_CADENCE_STAGE in {"2", "3"} else 60),
    (120, 120 if AIRFARE_CADENCE_STAGE == "3" else 240),
    (MAX_DEPARTURE_HORIZON_DAYS, 24 * 60),
)


# How often a route's whole-horizon calendar is refreshed. One number, where
# the boards above get a table, because a calendar curve spans every distance
# from today to the horizon in one answer and so has no `days_out` to look up.
#
# Daily is the floor `MAX_POLL_MINUTES` already sets, and the measurement behind
# the table is what says it is enough: the months this covers are the far ones,
# which moved on 22% of days by a median 1.7%, while the near month the reader
# is actually watching is already collected board by board every half hour.
# Measured 2026-08-19, this costs **2.43 requests per city pair per day** — two
# windows, because the whole horizon in one request is refused, plus the
# walk-back 12.245 added when a far end is refused too. The
# 2.43 rather than 2 is why the ledger counts requests and not looks: what a
# calendar pass costs is not what it planned.
CALENDAR_POLL_MINUTES = 24 * 60

# What one city pair's calendar actually costs a day, measured rather than
# planned. Two windows are what a pass asks for; 12.245's walk-back is what it
# sometimes pays, because the provider's far edge is a calendar date that moves
# a day closer every day and a refused window is asked for again with a nearer
# end. This is the figure to cost a watchlist with — the ledger counts what was
# sent, and a plan of 2 against a bill of 2.43 is how a budget quietly slips.
CALENDAR_REQUESTS_PER_PAIR = 2.43


#: What `FARES_DAILY_REQUEST_BUDGET` may be set to in order to say "no ceiling"
#: out loud. `None` is already the default, so these exist for the environment
#: that has a number in it and wants to turn it off without deleting the line —
#: a `.env` under version control, a service unit, a scheduled task's argument
#: list. `0` is here for the same reason and means the same thing: nobody sets a
#: daily ceiling of zero, and reading it as one would silently stop a collector
#: that was being asked to stop being stopped.
NO_DAILY_REQUEST_BUDGET = frozenset({"0", "none", "off", "no", "unlimited", "-1"})


def daily_request_budget() -> int | None:
    """
    How many upstream requests a day may spend, or `None` for no ceiling.

    **`None` is the default and is not zero.** Every caller has to say which it
    has: `DailyBudget.remaining` answers `None` rather than a number, and the
    one thing no reader may do is treat that as an exhausted day. The type is
    what enforces it, which is why this returns `int | None` rather than a very
    large `int` — a sentinel of 10**9 would make every comparison below quietly
    keep working and every one of them quietly meaningless.

    A ceiling and not a counter: what has been spent lives in
    `app.services.fare_budget`, on disk, because the collector is a command a
    scheduler invokes fresh and anything held in memory here would start every
    pass at zero. That ledger is written whether or not there is a ceiling over
    it — the count is the useful half and it always was.

    An environment that sets a number gets the whole of the old enforcement
    back, floor of 1: a positive ceiling that a pass can never fit under is
    still a coherent instruction — poll nothing — where a ceiling of zero read
    off a stray `0` is a collector stopped by a typo, so `0` is spelled in
    `NO_DAILY_REQUEST_BUDGET` and means off. Anything unparseable falls back to
    the default rather than guessing at a number, which is the same rule the
    rest of this module follows.
    """
    raw = os.getenv("FARES_DAILY_REQUEST_BUDGET", "").strip()
    if not raw:
        return DEFAULT_DAILY_REQUEST_BUDGET
    if raw.casefold() in NO_DAILY_REQUEST_BUDGET:
        return None
    try:
        return max(1, int(raw))
    except ValueError:
        return DEFAULT_DAILY_REQUEST_BUDGET
