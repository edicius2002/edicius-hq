import {
  collectableMonths,
  formatFlightDate,
  lastCollectableDay,
  lastCollectableMonth,
  monthHasDeparted,
  monthOf,
  MONTH_NAMES,
} from '@/features/airfare/data/fareRoutes';

import type { CalendarCurve } from '@/shared/api/fares';

/** Offer the collection window until the pair has its first calendar. */
export function departureMonths(today: string, calendar?: CalendarCurve | null): string[] {
  const window = collectableMonths(today);
  if (!calendar) return window;
  const lastDay = lastCollectableDay(today);
  const priced = new Set(
    calendar.prices
      .filter(
        ({ departureDate, price }) =>
          price !== null && departureDate >= today && departureDate <= lastDay,
      )
      .map(({ departureDate }) => monthOf(departureDate)),
  );
  return window.filter((month) => priced.has(month));
}

/** What a refused chip says on hover. The wording is the add form's own, kept. */
export function refusalText(refusal: 'gone' | 'beyond-horizon', today: string): string {
  return refusal === 'gone'
    ? 'That month has gone.'
    : `Fares are only on sale as far ahead as ${formatFlightDate(lastCollectableDay(today))}.`;
}

/**
 * How many month tabs a watchlist row puts on one line.
 *
 * Four, and it is measured rather than chosen. The row has 135.08px between the
 * city pair and the collect control at the panel's floor, and four tabs at
 * three letters each are 136.04 — so four is the most that fits and it fits by
 * nothing. The number lives in `RouteList.module.css` as the grid's track
 * count; this constant is here so the arithmetic in `routesScroll.test` and the
 * stylesheet cannot drift apart.
 */
export const MONTHS_PER_ROW = 4;

/**
 * What one tab prints: `Nov`.
 *
 * **Three letters, and never the year**, which is a real trade-off rather than
 * an oversight. `Nov 26` is 55.52px against `Nov`'s 31.76, so four tabs
 * carrying years would want 231px of a row that has 135 — 26.8rem of column
 * against a 23rem ceiling. Showing every month explicitly and showing the year
 * on each one are not both available at this width, and the owner asked for the
 * first.
 *
 * What carries the year instead: every tab's own accessible name
 * (`November 2026`), the `title` on the group listing all of them in full, and
 * the strip in the editor above, which is per-year by construction. A watch
 * spanning two Novembers is the case that reads ambiguously here, and it reads
 * unambiguously one press away.
 */
export function shortMonth(month: string): string {
  return MONTH_NAMES[Number(month.slice(5, 7)) - 1]?.slice(0, 3) ?? month;
}

/** Whether every month of a selection has been and gone. */
export function allDeparted(selected: readonly string[], today: string): boolean {
  return selected.length > 0 && selected.every((month) => monthHasDeparted(month, today));
}

/**
 * The months of a selection the horizon cannot reach, in order.
 *
 * Named rather than counted, because the refusal names them: telling a reader
 * that "some" of their months are past the horizon leaves them to work out
 * which, in a strip where the offending chips are the ones they just pressed.
 */
export function beyondHorizon(selected: readonly string[], today: string): string[] {
  const lastMonth = lastCollectableMonth(today);
  return selected.filter((month) => month > lastMonth);
}
