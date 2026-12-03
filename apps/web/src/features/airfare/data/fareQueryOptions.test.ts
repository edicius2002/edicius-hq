import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { fareCalendarOptions, fareProjectionOptions } from './fareQueryOptions';

const remote = vi.hoisted(() => ({
  month: vi.fn(),
  history: vi.fn(),
  calendar: vi.fn(),
}));
vi.mock('./airfare', () => ({
  fetchFareMonthProjection: remote.month,
}));
vi.mock('@/shared/api/fares', () => ({
  fetchFareHistory: remote.history,
  fetchFareCalendar: remote.calendar,
}));
afterEach(() => vi.resetAllMocks());

it('shares a pending projection with its visible observer and reuses the fresh result', async () => {
  const client = new QueryClient();
  let finish!: (value: unknown) => void;
  remote.month.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const options = fareProjectionOptions('AQP', 'LIM', '2027-01');
  const pending = client.fetchQuery(options);
  const observer = new QueryObserver(client, options);
  const stop = observer.subscribe(() => {});
  const data = { month: '2027-01', priceDays: [] };
  finish(data);
  await pending;
  expect(observer.getCurrentResult().data).toEqual(data);
  await expect(client.fetchQuery(options)).resolves.toEqual(data);
  expect(remote.month).toHaveBeenCalledTimes(1);
  stop();
  client.clear();
});

it('keeps inverse routes and months separate while sharing a route calendar', async () => {
  const client = new QueryClient();
  remote.month.mockImplementation((origin, destination, month) => ({ origin, destination, month }));
  remote.calendar.mockResolvedValue({ horizon: null });
  const requests = [
    fareProjectionOptions('AQP', 'LIM', '2027-01'),
    fareProjectionOptions('LIM', 'AQP', '2027-01'),
    fareProjectionOptions('AQP', 'LIM', '2027-02'),
  ];
  for (const options of requests) {
    const data = await client.fetchQuery(options);
    expect(data).toMatchObject({
      origin: options.queryKey[2],
      destination: options.queryKey[3],
      month: options.queryKey[4],
    });
  }
  await client.fetchQuery(fareCalendarOptions('AQP', 'LIM'));
  await client.fetchQuery(fareCalendarOptions('AQP', 'LIM'));
  expect(remote.month).toHaveBeenCalledTimes(3);
  expect(remote.calendar).toHaveBeenCalledTimes(1);
  client.clear();
});

it('falls back only for a missing projection and retains departed numeric history', async () => {
  const client = new QueryClient();
  remote.month.mockResolvedValue(null);
  remote.history.mockResolvedValue({
    snapshots: [],
    baseline: [],
    health: {},
    pairReference: null,
    priceDays: [{ key: '2026-10-01', low: 10, high: 20, middle: 15, count: 2 }],
    retention: { cutoff: '2026-11-01', detailExpired: true },
  });
  const data = await client.fetchQuery(fareProjectionOptions('AQP', 'LIM', '2026-10'));
  expect(data.revision).toBe('archive');
  expect(data.priceDays[0]).toMatchObject({ label: '10-01', middle: 15 });
  expect(data.retention?.detailExpired).toBe(true);
  remote.month.mockRejectedValue(new Error('offline'));
  await expect(client.fetchQuery(fareProjectionOptions('AQP', 'LIM', '2026-12'))).rejects.toThrow(
    'offline',
  );
  expect(remote.history).toHaveBeenCalledTimes(1);
  client.clear();
});
