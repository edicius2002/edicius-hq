import { describe, expect, it } from 'vitest';

import { flightKey, stopsLabel, variation } from '@/features/airfare/lib/flights';
import type { FareOffer } from '@/shared/api/fares';

function offer(overrides: Partial<FareOffer> = {}): FareOffer {
  return {
    airline: 'JA',
    airlineName: 'JetSMART',
    flightNumber: '7029',
    departureAt: '2026-10-17T19:55',
    arrivalAt: null,
    transfers: 0,
    durationMinutes: 80,
    price: 59.82,
    currency: 'USD',
    ...overrides,
  };
}

describe('flightKey', () => {
  it('tells two departures of the same carrier apart', () => {
    expect(flightKey(offer())).not.toBe(flightKey(offer({ departureAt: '2026-10-17T06:00' })));
  });

  it('survives a missing flight number rather than collapsing every such flight into one', () => {
    expect(flightKey(offer({ flightNumber: null }))).toBe('JA||2026-10-17T19:55|');
  });

  it('tells two connections behind one first leg apart', () => {
    // A real LIM-MAD board offers AV 50 to Bogota twice, continuing on two
    // different flights to Madrid five hours apart. Without the arrival they
    // are one row whose price history alternates between two journeys.
    const via182 = offer({ airline: 'AV', flightNumber: '50', arrivalAt: '2026-10-16T09:05' });
    const via10 = offer({ airline: 'AV', flightNumber: '50', arrivalAt: '2026-10-16T14:05' });
    expect(flightKey(via182)).not.toBe(flightKey(via10));
  });
});

describe('variation', () => {
  it('reads a real move as a percentage', () => {
    expect(variation(96, 87)).toBeCloseTo(-9.375);
    expect(variation(200, 227)).toBeCloseTo(13.5);
  });

  it('is null when there is nothing to compare against', () => {
    // Not zero: "did not move" and "seen once" are different facts, and 0%
    // would claim a stability nobody observed.
    expect(variation(null, 87)).toBeNull();
    expect(variation(0, 87)).toBeNull();
  });
});

it.each([
  [-1, 'Direct'],
  [0, 'Direct'],
  [1, '1 stop'],
  [2, '2 stops'],
] as const)('labels %i transfers as %s', (transfers, label) =>
  expect(stopsLabel(transfers)).toBe(label),
);
