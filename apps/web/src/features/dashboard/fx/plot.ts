import type { History } from './types';

export type PlotBounds = {
  timeline: ReturnType<typeof chartTimeline>;
  lo: number;
  hi: number;
  left: number;
  width: number;
  top: number;
  bottom: number;
};

// The archived series starts in 2026. Lima stays on UTC−05 year-round.
export const limaDayNumber = (timestamp: number) =>
  Math.floor((timestamp - 5 * 3600_000) / 86400_000);

export function chartTimeline(histories: History[]) {
  const intraday = histories.some((history) => history.aggregation === 'observations');
  const instants = new Map<number, boolean>();
  for (const history of histories) {
    for (const point of history.points) {
      const at = Date.parse(point.effective_at);
      instants.set(at, history.aggregation === 'observations' || instants.get(at) === true);
    }
  }
  const times = [...instants.keys()].sort((a, b) => a - b);
  const offsets = new Map<number, number>();
  let extent = 0;
  let previous = times[0];
  for (const at of times) {
    const sameDay = limaDayNumber(at) === limaDayNumber(previous);
    if (at !== previous) {
      // Daily closes share a column per published day. In intraday views keep
      // elapsed time inside sessions and leave a short visual break at a close.
      if (!intraday) extent += sameDay ? 0 : 1;
      else if (sameDay && instants.get(previous) && instants.get(at)) extent += at - previous;
      else extent += 15 * 60_000;
    }
    offsets.set(at, extent);
    previous = at;
  }
  const position = (at: number) => (extent ? offsets.get(at)! / extent : 0.5);
  const middle = times.find((at) => position(at) >= 0.5);
  const ticks = new Map<number, number>();
  if (times.length) {
    for (const at of [times[0], middle ?? times[0], times[times.length - 1]])
      ticks.set(position(at), at);
  }
  return { position, ticks: [...ticks.values()], first: times[0], last: times.at(-1)! };
}

export function plotX(timestamp: number, { left, width, timeline }: PlotBounds) {
  return left + timeline.position(timestamp) * width;
}

export function plotY(value: number, { bottom, top, lo, hi }: PlotBounds) {
  return bottom - ((value - lo) / (hi - lo)) * (bottom - top);
}

const extents = new WeakMap<History, { low: number; high: number }>();
export function priceExtent(history: History) {
  let extent = extents.get(history);
  if (!extent) {
    extent = { low: Infinity, high: -Infinity };
    for (const { buy, sell } of history.points) {
      extent.low = Math.min(extent.low, buy);
      extent.high = Math.max(extent.high, sell);
    }
    extents.set(history, extent);
  }
  return extent;
}
