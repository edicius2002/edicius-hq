import {
  fetchAirports as fetchNeonAirports,
  fetchFareCalendar as fetchNeonFareCalendar,
  fetchFareHistory as fetchNeonFareHistory,
  searchAirports as searchNeonAirports,
} from '@/features/airfare/data/airfare';

/**
 * Airfare prices — Path B, and the same rule as `market.ts`: which upstream
 * answered is the API's business. Nothing here names a provider, and nothing
 * that imports it can tell one from another except by reading `source` back.
 */

export type FareOffer = {
  /** Marketing carrier, IATA. */
  airline: string;
  airlineName: string | null;
  flightNumber: string | null;
  /**
   * Local wall clock at the airport, ISO 8601 with no zone.
   *
   * Deliberately not a UTC instant: the provider reports what the departure
   * board says and no offset, so attaching one would be an invention that
   * later arithmetic would take seriously. Render it as text, never through
   * `new Date()`, which would read it in the browser's zone.
   */
  departureAt: string;
  arrivalAt: string | null;
  transfers: number;
  durationMinutes: number | null;
  price: number | null;
  currency: string;
  /** Intermediate airports in itinerary order; absent from older snapshots. */
  viaPoints?: string[] | null;
};

/**
 * Where an IATA code actually is.
 *
 * Collected free with every search — the provider ships coordinates, city and
 * country for the airports in the query. Without this the app would need a
 * bundled airport table larger than the map library that consumes it.
 */
export type Airport = {
  code: string;
  name: string | null;
  city: string | null;
  country: string | null;
  latitude: number;
  longitude: number;
};

/** What the provider says this search usually costs. Context, not measurement. */
export type FareInsights = {
  typical: number | null;
  usualLow: number | null;
  usualHigh: number | null;
};

/**
 * One day of the provider's own history.
 *
 * Rounded to the whole unit and cheapest-only, with no airline and no
 * departure time — so it belongs behind our own series as context, never on
 * the same line as it.
 *
 * `flightDate` is which departure the figure priced. A watched month brings
 * back one of these series per day of it, so `date` alone is not a key: the
 * same observation date arrives thirty-one times with thirty-one prices. The
 * pair is also the only thing a lead-time axis can be drawn from — the whole
 * days between the two are how far ahead of the flight that price was seen.
 */
export type FarePricePoint = {
  /** `YYYY-MM-DD`. The departure this figure priced. */
  flightDate: string;
  /** `YYYY-MM-DD`. When it was priced. */
  date: string;
  price: number;
};

/**
 * Whether the collector has been looking, separately from what it found.
 *
 * A stretch of archive with no snapshots means either no price movement or no
 * collector. These counts come from the heartbeat written on every poll, and
 * they are what makes the difference visible.
 */
export type WatchHealth = {
  lastCheckedAt: string | null;
  checks: number;
  changes: number;
  errors: number;
};

export type FareSnapshot = {
  /** When the price was observed. The axis of the whole feature. */
  capturedAt: string;
  source: string;
  origin: string;
  destination: string;
  flightDate: string;
  returnDate: string | null;
  currency: string;
  insights: FareInsights | null;
  offers: FareOffer[];
};

/** Server-computed whole-pair median summary, independent of snapshot bounds. */
export type FarePairReference = {
  value: number;
  dates: number;
};

export type FareHistoryResponse = {
  origin: string;
  destination: string;
  snapshots: FareSnapshot[];
  baseline: FarePricePoint[];
  health: WatchHealth;
  /** Only this route's two ends. The map asks for the rest separately. */
  airports: Airport[];
  pairReference: FarePairReference | null;
  priceDays?: { key: string; low: number; high: number; middle: number; count: number }[] | null;
  providerDays?: { key: string; low: number; high: number; middle: number; count: number }[] | null;
  unsoldDays?: { key: string; count: number }[] | null;
  retention?: { cutoff: string | null; detailExpired: boolean } | null;
};

/**
 * One departure date, what the cheapest seat on it costs, and when that was seen.
 *
 * `price` is `null` when the provider answered about the date and had nothing
 * to sell. A date absent from the list altogether was never answered for. Those
 * are two different facts — 12.154 — and the curve's `fromDate`/`toDate` are
 * what tell them apart, which is why they travel together below.
 *
 * `observedAt` is the third fact and the newest one. The horizon below is
 * assembled from every curve the server has stored, so two prices side by side
 * can be days apart in age — `a-curve-fills-what-newer-lost`.
 */
export type CalendarPoint = {
  departureDate: string;
  price: number | null;
  /**
   * When this date's price was collected. Equal to the horizon's `capturedAt`
   * for a price collected on the newest pass, and older for one inherited from
   * a curve that reached further than the newest one did.
   */
  observedAt: string;
};

/**
 * The whole booking horizon: a cheapest fare per departure date, out to the day
 * the provider stops answering.
 *
 * One number a day and nothing else — no carrier, no times, no itineraries —
 * so it is not a board and cannot be drawn on the same axis as one.
 *
 * **Not one collection.** It is assembled server-side from every curve stored
 * for the pair, because a curve can be shorter than the one before it and
 * serving the newest alone dropped months the archive still held. Each price
 * therefore carries its own `observedAt` and this object's `capturedAt` speaks
 * only for the freshest of them.
 */
export type CalendarCurve = {
  /**
   * The freshest observation in `prices`, and only that.
   *
   * It is not the age of the curve as a whole, because the curve as a whole has
   * no single age. A reader that spreads this over every point is claiming a
   * freshness most of the window may not have — compare `point.observedAt`.
   */
  capturedAt: string;
  source: string;
  currency: string;
  /**
   * The window this answer covers: the newest curve's near end, and the far end
   * of whichever stored curve reached furthest. A date inside it and missing
   * from `prices` was answered for by no collection at all.
   */
  fromDate: string;
  toDate: string;
  prices: CalendarPoint[];
};

export type FareCalendarResponse = {
  origin: string;
  destination: string;
  /**
   * Every departure date any stored curve answered for, or null where this pair
   * has never been collected.
   *
   * This was `latest` and held the newest curve alone. The name went with the
   * behaviour: calling a merged answer "latest" would tell a reader every price
   * in it is the newest, which is the one belief this change exists to remove.
   */
  horizon: CalendarCurve | null;
  health: WatchHealth;
};

export function fetchFareHistory(
  origin: string,
  destination: string,
  options: {
    departure?: string;
    snapshotMonths?: readonly string[];
    since?: string;
    until?: string;
    signal?: AbortSignal;
  } = {},
): Promise<FareHistoryResponse> {
  return fetchNeonFareHistory(origin, destination, options);
}

/**
 * The whole booking horizon for one city pair, as last collected.
 *
 * A separate call from `fetchFareHistory` because the server keeps them
 * separate on purpose: one is a series of boards for the month somebody
 * watches, the other is one number a day for all eleven they do not. There is
 * no `departure` narrowing here — a curve spans every month at once, which is
 * the whole of what it is for.
 */
export function fetchFareCalendar(
  origin: string,
  destination: string,
  options: { signal?: AbortSignal } = {},
): Promise<FareCalendarResponse> {
  return fetchNeonFareCalendar(origin, destination, options.signal);
}

/**
 * Every airport the archive knows, plus requested waypoint fallbacks, for
 * drawing every watched route at once.
 *
 * Separate from the history call because that one only knows about its own two
 * ends, and the map needs both ends of all of them.
 */
export function fetchAirports(
  codes: readonly string[] = [],
  options: { signal?: AbortSignal } = {},
): Promise<{ airports: Airport[] }> {
  return fetchNeonAirports(codes, options);
}

/** One airport a search box can offer. */
export type AirportMatch = {
  code: string;
  city: string;
  country: string;
  name: string;
};

/**
 * Airports matching what is being typed, best match first.
 *
 * Distinct from `fetchAirports`, which lists the collected coordinate map and
 * resolves only explicitly requested missing waypoints. This one searches
 * every airport with scheduled service, so a route can be added to somewhere
 * nobody has watched yet.
 *
 * The table lives on the server: 4,162 airports is 71 kB gzipped, which would
 * have roughly doubled this page's download for a feature most visits never
 * touch. A keystroke costs about a kilobyte against localhost instead.
 */
export function searchAirports(
  query: string,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<{ query: string; matches: AirportMatch[] }> {
  return searchNeonAirports(query, options);
}
