import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { RouteDetail } from './RouteDetail';
import type { FareInsights, FareSnapshot, WatchHealth } from '@/shared/api/fares';

const route = { origin: 'AEP', destination: 'SCL', months: ['2027-03'], currency: 'USD' };
const snapshot: FareSnapshot = {
  capturedAt: '2026-10-02T16:27:00',
  source: 'google-flights',
  origin: 'AEP',
  destination: 'SCL',
  flightDate: '2027-03-09',
  returnDate: null,
  currency: 'USD',
  offers: [
    {
      airline: 'JA',
      airlineName: 'JetSMART',
      flightNumber: '7015',
      departureAt: '2027-03-09T05:45',
      arrivalAt: '2027-03-09T07:15',
      transfers: 0,
      durationMinutes: 90,
      price: 122.84,
      currency: 'USD',
    },
  ],
} as FareSnapshot;
const insights: FareInsights = { typical: 118, usualLow: 110, usualHigh: 155 };
const health: WatchHealth = {
  checks: 1,
  changes: 1,
  errors: 0,
  lastCheckedAt: '2026-10-02T16:27:00+00:00',
};

function show(overrides: Partial<React.ComponentProps<typeof RouteDetail>> = {}) {
  return render(
    <RouteDetail
      route={route}
      latest={snapshot}
      insights={insights}
      health={health}
      {...overrides}
    />,
  );
}

describe('RouteDetail', () => {
  it('explains expired flight detail while keeping the route selected', () => {
    show({ latest: null, insights: null, detailExpired: true, availabilityKnown: true });
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(
      screen.getByText('Flight details have expired. Price history is still available.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('No confirmed current offer.')).not.toBeInTheDocument();
  });
  it('shows the loading state without duplicating the route header', () => {
    show({ latest: null, insights: null, health: null, loading: true });
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading fares');
    expect(screen.queryByText(/reading the archive/i)).not.toBeInTheDocument();
  });

  it('shows a hidden skeleton in each figure slot', () => {
    const { container } = show({ latest: null, insights: null, health: null, loading: true });
    expect(container.querySelectorAll('[aria-hidden="true"]')).toHaveLength(4);
    expect(screen.getByRole('status')).toHaveTextContent('Loading fares');
    expect(screen.queryByText(/nothing observed yet/i)).not.toBeInTheDocument();
  });

  it('puts the big price beside the comparison and airline', () => {
    show();
    expect(screen.getByText('Cheapest now')).toBeInTheDocument();
    expect(screen.getByText('$122.84')).toBeInTheDocument();
    expect(screen.getByText('+4.1%')).toBeInTheDocument();
    expect(screen.getByText('JetSMART')).toBeInTheDocument();
    expect(screen.queryByText('Cheapest on')).not.toBeInTheDocument();
    expect(screen.queryByText('Vs usual')).not.toBeInTheDocument();
  });

  it('keeps a long airline name in the comparison slot', () => {
    const airlineName = 'Aerolineas Argentinas';
    show({
      latest: { ...snapshot, offers: [{ ...snapshot.offers[0], airlineName }] },
    });
    const airline = screen.getByText(airlineName).closest('span');
    expect(airline).toHaveAttribute('title', airlineName);
    expect(airline?.parentElement).toHaveClass(/meta/);
  });

  it.each([
    { price: 100, text: '-15.3%', tone: 'cheap' },
    { price: 122.84, text: '+4.1%', tone: 'neutral' },
    { price: 140, text: '+18.6%', tone: 'dear' },
  ])('uses the $tone comparison tone', ({ price, text, tone }) => {
    show({ latest: { ...snapshot, offers: [{ ...snapshot.offers[0], price }] } });
    expect(screen.getByText(text).className).toContain(tone);
  });

  it('marks the current and usual positions with no range title', () => {
    const { container } = show();
    expect(screen.queryByText('Usual range')).not.toBeInTheDocument();
    expect(screen.getByText('Usual')).toHaveStyle({ left: `${(8 / 45) * 100}%` });
    expect(screen.queryByText('now', { exact: true })).not.toBeInTheDocument();
    const marker = container.querySelector<HTMLElement>('[data-range-marker="current"]');
    expect(parseFloat(marker?.style.left ?? '')).toBeCloseTo(28.5333, 3);
    expect(screen.getByText('$110.00')).toBeInTheDocument();
    expect(screen.getByText('$155.00')).toBeInTheDocument();
  });

  it.each([
    { price: 50, side: '0%' },
    { price: 200, side: '100%' },
  ])('clamps a price outside the range to $side', ({ price, side }) => {
    const { container } = show({
      latest: { ...snapshot, offers: [{ ...snapshot.offers[0], price }] },
    });
    expect(container.querySelector('[data-range-marker="current"]')).toHaveStyle({ left: side });
  });

  it('keeps the range footprint without markers if insights are missing', () => {
    const { container } = show({ insights: null });
    expect(
      Array.from(container.querySelectorAll('[class*="ends"] span'), (end) => end.textContent),
    ).toEqual([]);
    expect(container.querySelectorAll('[data-range-marker]')).toHaveLength(0);
  });

  it('shows the usual price on the track and the last check beside the airline', () => {
    show();
    expect(screen.getByText('$118.00').closest('[class*="track"]')).toBeInTheDocument();
    expect(screen.queryByText('Usually')).not.toBeInTheDocument();
    expect(screen.getByText(/Last look/)).toHaveTextContent('02/10/2026 11:27');
  });

  it('still shows the usual amount when the provider omits the range', () => {
    const { container } = show({ insights: { typical: 118, usualLow: null, usualHigh: null } });
    expect(screen.getByText('$118.00')).toBeInTheDocument();
    expect(container.querySelector('[data-range-marker]')).not.toBeInTheDocument();
  });

  it('keeps the instruction for an open route without offers', () => {
    show({ latest: null, insights: null });
    expect(screen.getByText('Nothing observed yet. Run a collection pass.')).toBeInTheDocument();
  });

  it('keeps the detail layout with placeholder values before a route is selected', () => {
    const { container } = show({ route: null });
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.getByText('Cheapest now')).toBeInTheDocument();
    expect(screen.queryByText('$122.84')).not.toBeInTheDocument();
    expect(screen.queryByText('$118.00')).not.toBeInTheDocument();
    expect(screen.queryByText(/Last look/)).not.toBeInTheDocument();
    expect(container.querySelector('[data-range-bar]')).toBeInTheDocument();
    expect(container.querySelectorAll('[data-range-marker]')).toHaveLength(0);
  });
});
