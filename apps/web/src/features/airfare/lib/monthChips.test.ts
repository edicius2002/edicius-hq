import { describe, expect, it } from 'vitest';

import {
  allDeparted,
  beyondHorizon,
  departureMonths,
  MONTHS_PER_ROW,
  shortMonth,
} from '@/features/airfare/lib/monthChips';

/**
 * Today throughout, so the two ends of the strip are fixed: August 2026 is the
 * month the reader is standing in, and 330 days out is 2027-07-14.
 */
const TODAY = '2026-08-18';

describe('departureMonths', () => {
  it('offers the collection horizon while a new route has no calendar', () => {
    const months = departureMonths(TODAY, null);
    expect(months).toHaveLength(12);
    expect(months[0]).toBe('2026-08');
    expect(months.at(-1)).toBe('2027-07');
  });

  it('drops the last departure of a month and admits newly reachable flights as the day changes', () => {
    const calendar = {
      capturedAt: TODAY,
      fromDate: TODAY,
      toDate: '2027-07-15',
      currency: 'USD',
      source: 'test',
      prices: [
        { departureDate: TODAY, price: 120, observedAt: TODAY },
        { departureDate: '2026-09-20', price: null, observedAt: TODAY },
        { departureDate: '2027-07-15', price: 160, observedAt: TODAY },
      ],
    };
    expect(departureMonths(TODAY, calendar)).toEqual(['2026-08']);
    expect(departureMonths('2026-08-19', calendar)).toEqual(['2027-07']);
    expect(departureMonths(TODAY, { ...calendar, prices: [] })).toEqual([]);
  });
});

describe('what a watchlist row draws', () => {
  it('prints three letters and never a year', () => {
    /*
     * The trade-off, pinned so it is a decision and not a regression. `Nov 26`
     * is 55.52px against `Nov`'s 31.76, so four tabs carrying years want 231px
     * of a row that has 135 — showing every month explicitly and showing each
     * one's year are not both available at this width.
     *
     * The year is on every tab's accessible name and on the group's `title`,
     * which is what the row test asserts.
     */
    expect(shortMonth('2026-11')).toBe('Nov');
    expect(shortMonth('2027-11')).toBe('Nov');
    expect(shortMonth('2026-01')).toBe('Jan');
  });

  it('hands back anything that is not a month untouched', () => {
    expect(shortMonth('soon')).toBe('soon');
  });

  it('puts four to a line, which is what the width of a row allows', () => {
    // Measured rather than chosen — see the constant. The stylesheet declares
    // the same four, and `routesScroll.test` is what holds the two together.
    expect(MONTHS_PER_ROW).toBe(4);
  });
});

describe('what the form refuses a whole selection for', () => {
  it('knows when every picked month has gone', () => {
    expect(allDeparted(['2026-01', '2026-02'], TODAY)).toBe(true);
    expect(allDeparted(['2026-01', '2026-09'], TODAY)).toBe(false);
    // An empty selection is not a departed one — it is a different refusal.
    expect(allDeparted([], TODAY)).toBe(false);
  });

  it('names the picked months the horizon cannot reach', () => {
    // Named rather than counted: telling a reader that "some" of their months
    // are past the horizon leaves them to work out which, in a strip where the
    // offending cells are the ones they just pressed.
    expect(beyondHorizon(['2026-09', '2027-08', '2027-09'], TODAY)).toEqual(['2027-08', '2027-09']);
    expect(beyondHorizon(['2026-09'], TODAY)).toEqual([]);
  });
});
