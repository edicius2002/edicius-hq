import type { Quote } from '@/shared/api/market';
import { ticksFromPayload, liveBarsFromPayload } from '@/features/investing/data/market';
import type { LiveBarUpdate } from './liveBars';

/** What the API sends: deliberately thinner than a quote. */
export type Tick = {
  symbol: string;
  price: number;
  marketState: string | null;
  /**
   * Whether this price came from a pre- or post-market session.
   *
   * Sent rather than inferred here. The REST path already computed it on the
   * server, so deriving it in the browser from `marketState` meant one question
   * answered in two places — and the two vocabularies drifted, with the socket
   * emitting an `EXTENDED` that this file had no branch for at all.
   */
  extended: boolean;
  changePercent: number | null;
  time: number | null;
};

/**
 * A tick laid over the quote the sweep produced.
 *
 * The change is recomputed from the previous close rather than taken from the
 * tick, so the percentage keeps the one meaning decision 8.16 gave it — how it
 * is doing today — whichever path the price arrived by. A tick that carried its
 * own percentage would quietly answer a different question during extended
 * hours, and the two would disagree on screen.
 */
export function mergeTick(quote: Quote, tick: Tick): Quote {
  const previousClose = quote.previousClose;
  const change = previousClose === null || previousClose === 0 ? null : tick.price - previousClose;

  return {
    ...quote,
    price: tick.price,
    marketState: tick.marketState ?? quote.marketState,
    extended: tick.extended,
    change,
    changePercent:
      change === null || previousClose === null ? null : (change / previousClose) * 100,
  };
}

/** Applies a batch to a map of quotes, leaving symbols the sweep has not seen. */
export function applyTicks(quotes: Map<string, Quote>, ticks: Tick[]): Map<string, Quote> {
  let changed = false;
  const next = new Map(quotes);

  // A reconnect can replay an older frame after a newer one. Keep one reading
  // per symbol and let its exchange timestamp decide which is current; when an
  // upstream has no timestamp, stream arrival order is the best ordering
  // it gave us.
  const latest = new Map<string, Tick>();
  for (const tick of ticks) {
    const previous = latest.get(tick.symbol);
    if (!previous || isNewerTick(tick, previous)) latest.set(tick.symbol, tick);
  }

  for (const tick of latest.values()) {
    const quote = next.get(tick.symbol);
    // A tick for a symbol the sweep has not delivered yet is dropped rather
    // than invented into a row: there is no previous close to measure it
    // against, and half a row is worse than none.
    if (!quote || sameReading(quote, tick)) continue;
    next.set(tick.symbol, mergeTick(quote, tick));
    changed = true;
  }

  return changed ? next : quotes;
}

function isNewerTick(next: Tick, previous: Tick): boolean {
  if (next.time !== null && previous.time !== null) return next.time >= previous.time;
  return true;
}

function sameReading(quote: Quote, tick: Tick): boolean {
  return (
    quote.price === tick.price &&
    quote.marketState === (tick.marketState ?? quote.marketState) &&
    quote.extended === tick.extended
  );
}

export type QuoteStreamOptions = {
  focus?: { symbol: string; timeframe: string };
  onTicks: (ticks: Tick[]) => void;
  onBars?: (bars: LiveBarUpdate[]) => void;
  onOpen?: () => void;
  onError?: () => void;
};

function readEvent(event: MessageEvent<unknown>): unknown {
  if (typeof event.data !== 'string') return null;
  try {
    return JSON.parse(event.data) as unknown;
  } catch {
    return null;
  }
}

export function openQuoteStream(symbols: string[], options: QuoteStreamOptions): () => void {
  if (!symbols.length || import.meta.env.VITE_MARKET_LIVE_ENABLED !== 'true') return () => {};
  const sources: EventSource[] = [];
  const ready = new Set<EventSource>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  const close = () => {
    clearTimeout(retry);
    ready.clear();
    for (const source of sources.splice(0)) source.close();
  };
  const connect = () => {
    close();
    if (document.visibilityState !== 'visible') return;
    for (let i = 0; i < symbols.length; i += 64) {
      const batch = symbols.slice(i, i + 64);
      const params = new URLSearchParams({ symbols: batch.join(',') });
      if (options.focus && batch.includes(options.focus.symbol)) {
        params.set('symbol', options.focus.symbol);
        params.set('frame', options.focus.timeframe);
      }
      const source = new EventSource('/api/market/live?' + params.toString());
      sources.push(source);
      source.addEventListener('ready', () => {
        if (!sources.includes(source)) return;
        ready.add(source);
        if (ready.size === sources.length) {
          attempts = 0;
          options.onOpen?.();
        }
      });
      source.addEventListener('ticks', (event) => {
        if (!sources.includes(source)) return;
        const ticks = ticksFromPayload({ ticks: readEvent(event) });
        if (ticks.length) options.onTicks(ticks);
      });
      source.addEventListener('bars', (event) => {
        if (!sources.includes(source)) return;
        const bars = liveBarsFromPayload({ bars: readEvent(event) });
        if (bars.length) options.onBars?.(bars);
      });
      source.onerror = () => {
        if (!sources.includes(source)) return;
        close();
        options.onError?.();
        retry = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 30_000));
      };
    }
  };
  const visibility = () => {
    options.onError?.();
    connect();
  };
  document.addEventListener('visibilitychange', visibility);
  connect();
  return () => {
    document.removeEventListener('visibilitychange', visibility);
    close();
  };
}
