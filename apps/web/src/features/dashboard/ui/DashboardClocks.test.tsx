import { act, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { DashboardClocks } from './DashboardClocks';

afterEach(() => vi.useRealTimers());

it.each([
  [
    '2026-07-01',
    [
      'PST 07:04',
      'PT 08:04',
      'PER 10:04',
      'UTC 0 15:04',
      'ARG 12:04',
      'CHI / EDT 11:04',
      'JST 00:04',
    ],
  ],
  [
    '2026-10-01',
    [
      'PST 07:04',
      'PT 08:04',
      'PER 10:04',
      'EDT 11:04',
      'UTC 0 15:04',
      'ARG / CHI 12:04',
      'JST 00:04',
    ],
  ],
])('groups the clocks by local time on %s', (date, labels) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(`${date}T15:04:00Z`));
  render(<DashboardClocks />);
  expect(screen.getAllByRole('time').map((clock) => clock.getAttribute('aria-label'))).toEqual(
    labels,
  );
});

it('regroups New York and advances the displayed digits when daylight saving ends', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-01T05:59:59Z'));
  const { unmount } = render(<DashboardClocks />);
  expect(screen.getByLabelText('EDT 01:59')).toBeInTheDocument();
  expect(screen.getByLabelText('PER 00:59')).toBeInTheDocument();

  act(() => vi.advanceTimersByTime(1_000));
  const clock = screen.getByLabelText('PER / EST 01:00');
  expect(screen.queryByLabelText(/^EDT /)).not.toBeInTheDocument();
  const digits = clock.querySelectorAll('svg[data-digit]');
  expect(Array.from(digits, (digit) => digit.getAttribute('data-digit')).join('')).toBe('0100');
  expect(clock.querySelector('[data-testid="clock-colon"]')).toHaveAttribute('aria-hidden', 'true');
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
