import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('./hooks/useFarePreload', () => ({ useFarePreload: () => {} }));
import type { FareMonthProjection } from './data/fareProjections';
import { routeId, type FareRoute } from './data/fareRoutes';
import type { Airport, FareSnapshot } from '@/shared/api/fares';
import type { RouteMap } from './ui/RouteMap';
import { AirfarePage } from './AirfarePage';

const state = vi.hoisted(() => ({
  fetchMonth: vi.fn(),
  fetchHistory: vi.fn(),
  mapRenders: 0,
  routes: [
    { origin: 'ARI', destination: 'SCL', months: ['2027-03', '2027-04'], currency: 'USD' },
  ] as FareRoute[],
  empty: [],
  airports: new Map<string, Pick<Airport, 'code' | 'latitude' | 'longitude'>>(),
  retry: () => {},
  curve: {
    capturedAt: '2026-09-20T10:00:00Z',
    source: 'google-flights',
    currency: 'USD',
    fromDate: '2027-03-01',
    toDate: '2027-04-30',
    prices: [
      { departureDate: '2027-03-01', price: 100, observedAt: '2026-09-20T10:00:00Z' },
      { departureDate: '2027-04-01', price: 110, observedAt: '2026-09-20T10:00:00Z' },
    ],
  },
}));
vi.mock('./data/airfare', () => ({
  fetchAirports: async (codes: string[]) => ({
    airports: [...state.airports.values()].filter((airport) => codes.includes(airport.code)),
  }),
  fetchFareMonthProjection: state.fetchMonth,
  fetchFareHistory: state.fetchHistory,
}));
vi.mock('./hooks/useFareRoutes', () => ({
  useFareRoutes: () => ({ routes: state.routes, saveState: 'saved', retrySave: state.retry }),
}));
vi.mock('./hooks/useRouteCollection', () => ({
  useRouteCollection: () => ({
    collecting: state.empty,
    notices: state.empty,
    progress: new Map(),
  }),
}));
vi.mock('./hooks/useFareCalendar', () => ({
  useFareCalendar: () => ({
    data: { origin: 'ARI', destination: 'SCL', horizon: state.curve },
    isPending: false,
    error: null,
  }),
}));
// Count the map boundary without loading globe geometry; navigation and queries are real.
vi.mock('./ui/RouteMap', () => ({
  RouteMap: ({
    flightFocus,
    stopRoutes,
    showDirect,
    routes,
    selectedId,
  }: React.ComponentProps<typeof RouteMap>) => {
    state.mapRenders += 1;
    return (
      <div
        data-testid="map"
        data-focus={flightFocus}
        data-direct={showDirect}
        data-selected-pair={routes.find((route) => route.leading === selectedId)?.id}
        data-stops={JSON.stringify(stopRoutes?.map((route) => route.viaPoints))}
      />
    );
  },
}));
vi.mock('./ui/RouteList', () => ({
  RouteList: ({
    onOpenMonth,
    activeMonth,
    routes,
    lowestMonths,
  }: {
    onOpenMonth: (id: string, month: string) => void;
    activeMonth: string | null;
    routes: FareRoute[];
    lowestMonths?: ReadonlyMap<string, number>;
  }) => (
    <div aria-label="Watched routes">
      {routes[0].months.map((month) => (
        <button
          key={month}
          aria-current={activeMonth === month ? 'true' : undefined}
          data-lowest={lowestMonths?.get(month)}
          onClick={() => onOpenMonth(routeId(routes[0]), month)}
        >
          {month === '2027-04' ? 'Open April' : month}
        </button>
      ))}
    </div>
  ),
}));

function board(month: string): FareSnapshot {
  return {
    origin: 'ARI',
    destination: 'SCL',
    flightDate: `${month}-01`,
    returnDate: null,
    capturedAt: '2026-09-20T10:00:00Z',
    currency: 'USD',
    source: 'google-flights',
    insights: null,
    offers: [
      {
        airline: 'JA',
        airlineName: 'JetSMART',
        flightNumber: '100',
        departureAt: `${month}-01T07:15`,
        arrivalAt: null,
        transfers: 0,
        durationMinutes: 80,
        price: 100,
        currency: 'USD',
      },
    ],
  };
}

function projection(month: string, latestBoards: FareSnapshot[] = []): FareMonthProjection {
  return {
    origin: 'ARI',
    destination: 'SCL',
    month,
    revision: '1',
    latestCapture: '2026-09-20T10:00:00Z',
    latestBoards,
    currentBoards: latestBoards,
    departureChecks: [],
    availabilityKnown: true,
    viaSequences: [],
    priceDays: latestBoards.length
      ? [{ key: '2026-09-20', label: '09-20', low: 100, high: 100, middle: 100, count: 1 }]
      : [],
    providerDays: [],
    unsoldDays: [],
    health: { lastCheckedAt: null, checks: 0, changes: 0, errors: 0 },
    pairReference: null,
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function openDeparture() {
  fireEvent.click(screen.getByRole('button', { name: 'How the price moved' }));
}
function openHistory() {
  fireEvent.click(screen.getByRole('button', { name: 'Flights seen' }));
}
function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AirfarePage />
    </QueryClientProvider>,
  );
  // The page starts without a selection; these navigation cases open March first.
  fireEvent.click(screen.getByRole('button', { name: '2027-03' }));
  return client;
}
beforeEach(() => {
  state.airports.clear();
  state.fetchHistory.mockReset();
  state.routes = [
    { origin: 'ARI', destination: 'SCL', months: ['2027-03', '2027-04'], currency: 'USD' },
  ];
  state.curve.fromDate = '2027-03-01';
  state.curve.toDate = '2027-04-30';
  state.mapRenders = 0;
  state.fetchMonth
    .mockReset()
    .mockImplementation((_from, _to, month: string) => Promise.resolve(projection(month)));
});

it('moves the lowest fare marker as current offers change and removes it when offers disappear', async () => {
  vi.setSystemTime(new Date('2027-02-01T12:00:00Z'));
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    Promise.resolve(projection(month, [board(month)])),
  );
  const client = renderPage();
  const march = screen.getByRole('button', { name: '2027-03' });
  const april = screen.getByRole('button', { name: 'Open April' });
  await waitFor(() => expect(april).toHaveAttribute('data-lowest', '100'));
  expect(march).toHaveAttribute('data-lowest', '100');
  function update(month: string, price: number | null) {
    const current = board(month);
    current.offers[0].price = price;
    act(() => {
      client.setQueryData(
        ['fares', 'projection', 'ARI', 'SCL', month],
        projection(month, [current]),
      );
    });
  }
  update('2027-04', 75);
  await waitFor(() => expect(april).toHaveAttribute('data-lowest', '75'));
  expect(march).not.toHaveAttribute('data-lowest');
  expect(march).toHaveAttribute('aria-current', 'true');
  update('2027-04', null);
  await waitFor(() => expect(march).toHaveAttribute('data-lowest', '100'));
  update('2027-03', null);
  await waitFor(() => expect(march).not.toHaveAttribute('data-lowest'));
  expect(april).not.toHaveAttribute('data-lowest');
});

it('draws the selected LIM–MDE pair from reference coordinates before its first collection', async () => {
  state.routes = [
    { origin: 'LIM', destination: 'MDE', months: ['2027-03'], currency: 'USD' },
    { origin: 'MDE', destination: 'LIM', months: ['2027-03'], currency: 'USD' },
  ];
  state.airports.set('LIM', { code: 'LIM', latitude: -12.0219, longitude: -77.114305 });
  state.airports.set('MDE', { code: 'MDE', latitude: 6.16454, longitude: -75.4231 });
  state.fetchMonth.mockResolvedValue(null);
  state.fetchHistory.mockResolvedValue({ snapshots: [], baseline: [] });
  renderPage();
  expect(screen.queryByText(/routes? not drawn yet/i)).not.toBeInTheDocument();
  const map = screen.getByTestId('map');
  await waitFor(() => expect(map).toHaveAttribute('data-selected-pair', 'LIM~MDE'));
  await waitFor(() => expect(map).toHaveAttribute('data-direct', 'true'));
});

it('keeps the selected pair visible while fares load and after a collection with no offers', async () => {
  const pending = deferred<FareMonthProjection>();
  state.routes = [{ origin: 'JFK', destination: 'PBI', months: ['2027-03'], currency: 'USD' }];
  state.airports.set('JFK', { code: 'JFK', latitude: 40.64, longitude: -73.78 });
  state.airports.set('PBI', { code: 'PBI', latitude: 26.683201, longitude: -80.095596 });
  state.fetchMonth.mockReturnValue(pending.promise);
  const client = renderPage();
  const map = screen.getByTestId('map');
  await waitFor(() => expect(map).toHaveAttribute('data-selected-pair', 'JFK~PBI'));
  expect(map).toHaveAttribute('data-direct', 'true');
  const month = { ...projection('2027-03'), origin: 'JFK', destination: 'PBI' };
  await act(async () => pending.resolve(month));
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(map).toHaveAttribute('data-direct', 'true');
  expect(screen.queryByText(/routes? not drawn yet/i)).not.toBeInTheDocument();
});

it('keeps the full price history while Flights seen and the current offer follow the filter', async () => {
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  const current = board('2027-03');
  current.insights = { typical: 500, usualLow: 400, usualHigh: 600 };
  current.offers[0].price = 120;
  const connection = {
    ...current,
    flightDate: '2027-03-02',
    insights: { typical: 100, usualLow: 85, usualHigh: 115 },
    offers: [
      {
        ...current.offers[0],
        departureAt: '2027-03-02T07:15',
        price: 80,
        transfers: 2,
        flightNumber: '102',
      },
    ],
  };
  state.fetchMonth.mockResolvedValue(projection('2027-03', [current, connection]));
  renderPage();
  openDeparture();
  const dots = await screen.findByTestId('flight-dots');
  expect(dots.querySelectorAll('circle')).toHaveLength(2);
  expect(state.fetchHistory).not.toHaveBeenCalled();
  const cycle = (from: string) =>
    fireEvent.click(screen.getByRole('button', { name: `Flight type: ${from}` }));
  const detail = screen.getByRole('region', { name: 'Flight details' });
  expect(screen.getByLabelText('Watched routes').parentElement?.lastElementChild).toBe(detail);
  const range = screen.getByRole('group', { name: 'Usual fare range for all flights' });
  for (const [from, to, amount, percent] of [
    ['All', 'Direct', '$120.00', '+20.0%'],
    ['Direct', 'Steps', '$80.00', '-20.0%'],
  ]) {
    cycle(from);
    expect(detail).toHaveTextContent(`Cheapest now${amount}`);
    expect(detail).toHaveTextContent(percent);
    expect(range).toHaveTextContent('Usual $100.00');
    expect(range).not.toHaveTextContent(percent);
    expect(range.querySelector('[data-range-marker="current"]')).not.toBeInTheDocument();
    expect(screen.getByTestId('pair-reference-price').textContent).toBe('$100.00');
    expect(screen.getByTestId('flight-dots').querySelectorAll('circle')).toHaveLength(1);
    openHistory();
    expect(screen.queryByRole('button', { name: /Flight type:/ })).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Cheapest fare/ })).toHaveTextContent('09-20: $100.00');
    openDeparture();
    expect(screen.getByRole('button', { name: `Flight type: ${to}` })).toBeInTheDocument();
  }
  cycle('Steps');
  expect(screen.getByTestId('flight-dots').querySelectorAll('circle')).toHaveLength(2);
  expect(state.fetchHistory).not.toHaveBeenCalled();
});

it('compares to All with one filtered observation and clears the percentage with no matching fare', async () => {
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  const current = board('2027-03');
  current.insights = { typical: 500, usualLow: 400, usualHigh: 600 };
  state.fetchMonth.mockResolvedValue({
    ...projection('2027-03', [current]),
    archiveSnapshots: [current],
  });
  renderPage();
  openDeparture();
  await screen.findByTestId('flight-dots');
  fireEvent.click(screen.getByRole('button', { name: 'Flight type: All' }));
  const detail = screen.getByRole('region', { name: 'Flight details' });
  expect(detail).toHaveTextContent('Usual $500.00');
  expect(detail).toHaveTextContent('-80.0%');
  expect(screen.getByTestId('pair-reference-price')).toHaveTextContent('$500.00');
  fireEvent.click(screen.getByRole('button', { name: 'Flight type: Direct' }));
  expect(screen.getByTestId('flight-dots').querySelectorAll('circle')).toHaveLength(0);
  expect(detail).not.toHaveTextContent('$100.00');
  expect(detail).toHaveTextContent('Cheapest now—');
  expect(screen.getByLabelText('Variation unavailable')).toBeInTheDocument();
  openHistory();
  expect(screen.getByRole('img', { name: /Cheapest fare/ })).toHaveTextContent('09-20: $100.00');
  expect(state.fetchHistory).not.toHaveBeenCalled();
});

it('leaves the usual fare empty when All has no provider reference', async () => {
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  const current = board('2027-03');
  const prior = {
    ...current,
    capturedAt: '2026-09-19T10:00:00Z',
    offers: [{ ...current.offers[0], price: 140 }],
  };
  state.fetchMonth.mockResolvedValue({
    ...projection('2027-03', [current]),
    pairReference: { value: 160, dates: 3 },
    archiveSnapshots: [prior, current],
  });
  renderPage();
  openDeparture();
  await screen.findByTestId('flight-dots');
  fireEvent.click(screen.getByRole('button', { name: 'Flight type: All' }));
  await waitFor(() =>
    expect(screen.getByRole('region', { name: 'Flight details' })).toHaveTextContent('Usual —'),
  );
  expect(screen.getByLabelText('Variation unavailable')).toBeInTheDocument();
  expect(screen.queryByTestId('pair-reference-price')).not.toBeInTheDocument();
});

it('maps only the right-clicked itinerary until its chart pin is released', async () => {
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  const march = board('2027-03');
  march.offers.push({
    ...march.offers[0],
    flightNumber: '101',
    price: 150,
    transfers: 2,
    viaPoints: ['LIM', 'CUZ'],
  });
  march.offers.push({ ...march.offers[0], flightNumber: '102', price: 200, transfers: 1 });
  for (const code of ['ARI', 'SCL', 'LIM', 'CUZ', 'AQP']) {
    state.airports.set(code, { code, latitude: 0, longitude: 0 });
  }
  state.fetchMonth.mockResolvedValue({
    ...projection('2027-03', [march]),
    viaSequences: [['AQP'], ['LIM', 'CUZ']],
  });
  renderPage();
  openDeparture();
  const dots = (await screen.findByTestId('flight-dots')).querySelectorAll('circle');
  expect(dots).toHaveLength(3);
  const svg = dots[0].ownerSVGElement!;
  vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 760, 308));
  const pin = (index: number) =>
    fireEvent.contextMenu(svg, {
      clientX: Number(dots[index].getAttribute('cx')),
      clientY: Number(dots[index].getAttribute('cy')),
    });
  const map = screen.getByTestId('map');
  pin(1);
  expect(map).toHaveAttribute('data-focus', 'connection');
  await waitFor(() => expect(map).toHaveAttribute('data-stops', '[["LIM","CUZ"]]'));
  pin(0);
  expect(map).toHaveAttribute('data-focus', 'direct');
  expect(map).toHaveAttribute('data-stops', '[]');
  pin(2);
  expect(map).toHaveAttribute('data-focus', 'connection');
  expect(map).toHaveAttribute('data-stops', '[]');
  expect(screen.getByText('Stop locations unavailable for this flight.')).toBeInTheDocument();
  pin(2);
  expect(map).not.toHaveAttribute('data-focus');
  expect(map).toHaveAttribute('data-stops', '[["LIM","CUZ"]]');
  expect(map).toHaveAttribute('data-direct', 'true');
  pin(1);
  fireEvent.click(screen.getByRole('button', { name: 'Flight type: All' }));
  expect(map).not.toHaveAttribute('data-focus');
  expect(map).toHaveAttribute('data-direct', 'true');
  expect(map).toHaveAttribute('data-stops', '[]');
  fireEvent.click(screen.getByRole('button', { name: 'Flight type: Direct' }));
  expect(map).toHaveAttribute('data-direct', 'false');
  expect(map).toHaveAttribute('data-stops', '[["LIM","CUZ"]]');
});

it('does not invent a direct arc for a month with only connecting flights', async () => {
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  const march = board('2027-03');
  march.offers[0] = { ...march.offers[0], transfers: 1, viaPoints: ['LIM'] };
  for (const code of ['ARI', 'SCL', 'LIM']) {
    state.airports.set(code, { code, latitude: 0, longitude: 0 });
  }
  state.fetchMonth.mockResolvedValue(projection('2027-03', [march]));
  renderPage();
  openDeparture();
  await screen.findByTestId('flight-dots');
  const map = screen.getByTestId('map');
  await waitFor(() => expect(map).toHaveAttribute('data-stops', '[["LIM"]]'));
  expect(map).toHaveAttribute('data-direct', 'false');
  fireEvent.click(screen.getByRole('button', { name: 'Flight type: All' }));
  expect(map).toHaveAttribute('data-direct', 'false');
  expect(map).toHaveAttribute('data-stops', '[]');
});

it.each([true, false])(
  'draws known stops without a fare price (current availability known: %s)',
  async (availabilityKnown) => {
    const march = board('2027-03');
    march.offers[0] = { ...march.offers[0], price: null, transfers: 1, viaPoints: ['LIM'] };
    const month = projection('2027-03', [march]);
    state.fetchMonth.mockResolvedValue({
      ...month,
      availabilityKnown,
      currentBoards: availabilityKnown ? [march] : [],
    });
    for (const code of ['ARI', 'LIM', 'SCL']) {
      state.airports.set(code, { code, latitude: 0, longitude: 0 });
    }
    renderPage();
    const map = screen.getByTestId('map');
    await waitFor(() => expect(map).toHaveAttribute('data-stops', '[["LIM"]]'));
    expect(map).toHaveAttribute('data-direct', 'false');
  },
);

it('follows the next collected watched month into the selected tab and price history', async () => {
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    Promise.resolve(projection(month, [board(month)])),
  );
  const client = renderPage();
  await waitFor(() => expect(state.fetchMonth).toHaveBeenCalledTimes(2));
  await act(async () =>
    Promise.all(
      state.fetchMonth.mock.results.map((result) => result.value as Promise<FareMonthProjection>),
    ),
  );
  // Resolved is not yet rendered: under a loaded suite the click could land
  // before April's board reached the page, which is the "not collected" case.
  await waitFor(() => expect(client.isFetching()).toBe(0));

  openDeparture();
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Open April' })).toHaveAttribute(
      'aria-current',
      'true',
    ),
  );
  openHistory();
  expect(
    await screen.findByRole('heading', { name: 'ARI → SCL · April 2027' }),
  ).toBeInTheDocument();
  expect(screen.getByRole('img', { name: /Cheapest fare for/ })).toHaveAccessibleName(/April 2027/);
});

it('changes the selected month and price history from the price-chart arrows', async () => {
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    Promise.resolve(projection(month, [board(month)])),
  );
  renderPage();
  const next = await screen.findByRole('button', { name: 'Next fetched month' });
  fireEvent.click(next);

  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Open April' })).toHaveAttribute(
      'aria-current',
      'true',
    ),
  );
  expect(screen.getByRole('img', { name: /Cheapest fare for/ })).toHaveAccessibleName(/April 2027/);
  expect(screen.getByRole('heading', { name: 'ARI → SCL · April 2027' })).toBeInTheDocument();
});

it('keeps the reading month when the next watched month has no saved board', async () => {
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    Promise.resolve(projection(month, month === '2027-03' ? [board(month)] : [])),
  );
  renderPage();
  await waitFor(() => expect(state.fetchMonth).toHaveBeenCalledTimes(2));
  await act(async () =>
    Promise.all(
      state.fetchMonth.mock.results.map((result) => result.value as Promise<FareMonthProjection>),
    ),
  );

  openDeparture();
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  openHistory();
  expect(screen.getByRole('button', { name: '2027-03' })).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('heading', { name: 'ARI → SCL · March 2027' })).toBeInTheDocument();
  expect(screen.getByRole('img', { name: /Cheapest fare for/ })).toHaveAccessibleName(/March 2027/);
});

it('keeps confirmed empty dates blank until a later successful fetch restores current offers', async () => {
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  const old = board('2027-03');
  const empty = projection('2027-03', [old]);
  empty.currentBoards = [];
  empty.departureChecks = [
    {
      flightDate: '2027-03-01',
      checkedAt: '2026-10-20T10:00:00Z',
      outcome: 'no-offers',
      lastAttemptAt: '2026-10-20T10:00:00Z',
      lastErrorCode: null,
    },
  ];
  state.fetchMonth.mockResolvedValueOnce(empty).mockResolvedValueOnce({
    ...empty,
    currentBoards: [{ ...old, capturedAt: '2026-10-21T10:00:00Z' }],
    departureChecks: [
      { ...empty.departureChecks[0], outcome: 'changed', checkedAt: '2026-10-21T10:00:00Z' },
    ],
  });
  const client = renderPage();
  openDeparture();
  await screen.findByLabelText('Variation unavailable');
  const detail = screen.getByRole('region', { name: 'Flight details' });
  expect(detail).toHaveTextContent('Cheapest now—');
  expect(screen.queryByRole('region', { name: 'Current fetch status' })).not.toBeInTheDocument();
  expect(screen.getByTestId('flight-dots').querySelectorAll('circle')).toHaveLength(0);

  await act(async () => {
    await client.invalidateQueries({ queryKey: ['fares', 'projection', 'ARI', 'SCL', '2027-03'] });
  });
  await waitFor(() =>
    expect(screen.getByTestId('flight-dots').querySelectorAll('circle')).toHaveLength(1),
  );
  expect(detail).toHaveTextContent('Cheapest now$100.00');
});

it('shows an adjacent valid offer while the confirmed empty date stays historical', async () => {
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  const old = board('2027-03');
  const next = {
    ...old,
    flightDate: '2027-03-02',
    offers: [{ ...old.offers[0], departureAt: '2027-03-02T07:15', price: 80 }],
  };
  const month = projection('2027-03', [old, next]);
  month.currentBoards = [next];
  month.departureChecks = [
    {
      flightDate: '2027-03-01',
      checkedAt: '2026-10-20T10:00:00Z',
      outcome: 'no-offers',
      lastAttemptAt: '2026-10-20T10:00:00Z',
      lastErrorCode: null,
    },
    {
      flightDate: '2027-03-02',
      checkedAt: '2026-10-20T10:00:00Z',
      outcome: 'changed',
      lastAttemptAt: '2026-10-20T10:00:00Z',
      lastErrorCode: null,
    },
  ];
  state.fetchMonth.mockResolvedValue(month);
  renderPage();
  openDeparture();

  await waitFor(() =>
    expect(screen.getByTestId('flight-dots').querySelectorAll('circle')).toHaveLength(1),
  );
  expect(screen.queryByRole('region', { name: 'Current fetch status' })).not.toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Flight details' })).toHaveTextContent(
    'Cheapest now$80.00',
  );
});

it.each(['legacy projection', 'archive fallback'])(
  'does not present unverified historical flight rows as current in the %s',
  async (source) => {
    state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
    const old = board('2027-03');
    const month = projection('2027-03', [old]);
    month.currentBoards = [];
    month.departureChecks = [];
    month.availabilityKnown = false;
    if (source === 'archive fallback') {
      month.revision = 'archive';
      month.archiveSnapshots = [old];
    }
    state.fetchMonth.mockResolvedValue(month);
    renderPage();

    await screen.findByLabelText('Variation unavailable');
    expect(screen.getByRole('region', { name: 'Flight details' })).toHaveTextContent(
      'Cheapest now—',
    );
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('img', { name: /Cheapest fare for/ })).toBeInTheDocument();
  },
);

it('does not select a watched month whose projection is still unavailable', async () => {
  const april = deferred<FareMonthProjection>();
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    month === '2027-04' ? april.promise : Promise.resolve(projection(month, [board(month)])),
  );
  renderPage();
  await waitFor(() => expect(state.fetchMonth).toHaveBeenCalledTimes(2));

  openDeparture();
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  openHistory();
  expect(screen.getByRole('button', { name: '2027-03' })).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('heading', { name: 'ARI → SCL · March 2027' })).toBeInTheDocument();
  await act(async () => april.resolve(projection('2027-04', [board('2027-04')])));
});

it('uses the start of a week to choose its month when changing granularity', async () => {
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    Promise.resolve(projection(month, [board(month)])),
  );
  renderPage();
  await waitFor(() => expect(state.fetchMonth).toHaveBeenCalledTimes(2));
  await act(async () =>
    Promise.all(
      state.fetchMonth.mock.results.map((result) => result.value as Promise<FareMonthProjection>),
    ),
  );

  fireEvent.click(screen.getByRole('button', { name: 'Open April' }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Open April' })).toHaveAttribute(
      'aria-current',
      'true',
    ),
  );
  openDeparture();
  fireEvent.click(screen.getByRole('button', { name: 'Week' }));

  // April 1 belongs to the week beginning March 29; the board on April 1
  // does not turn that week into an April reading.
  openHistory();
  expect(screen.getByRole('button', { name: '2027-03' })).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('heading', { name: 'ARI → SCL · March 2027' })).toBeInTheDocument();
});

it('keeps the reading month when the next frame is not watched', async () => {
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    Promise.resolve(projection(month, [board(month)])),
  );
  renderPage();
  openDeparture();
  await screen.findByRole('img', { name: /What each departure/ });

  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  openHistory();
  expect(screen.getByRole('button', { name: '2027-03' })).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('heading', { name: 'ARI → SCL · March 2027' })).toBeInTheDocument();
});

it('does not show another route’s calendar when the selected pair changes', async () => {
  state.routes = [{ ...state.routes[0], origin: 'JFK', destination: 'PBI' }];
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    Promise.resolve({ ...projection(month), origin: 'JFK', destination: 'PBI' }),
  );
  renderPage();
  openDeparture();
  await screen.findByRole('img', { name: /What each departure date costs for JFK/ });
  expect(screen.queryByText(/Latest calendar capture/)).not.toBeInTheDocument();
});

it('chart month navigation skips the unrelated map render', async () => {
  renderPage();
  openDeparture();
  await screen.findByRole('img', { name: /What each departure/ });
  expect(screen.getByText(/Latest calendar capture/)).toBeInTheDocument();
  const before = state.mapRenders;
  const departure = screen.getByRole('img', { name: /What each departure date costs/ });
  const frame = departure.getAttribute('aria-label');
  fireEvent.click(screen.getByRole('button', { name: 'Next month' }));
  await waitFor(() => expect(departure.getAttribute('aria-label')).not.toBe(frame));
  expect(departure).toHaveAccessibleName(/01\/04\/2027/);
  expect(state.mapRenders).toBe(before);
});

it('keeps the displayed month until its replacement arrives', async () => {
  const month = deferred<FareMonthProjection>();
  state.fetchMonth.mockImplementation((_from, _to, requested: string) =>
    requested === '2027-04'
      ? month.promise
      : Promise.resolve(projection(requested, [board(requested)])),
  );
  renderPage();
  await screen.findByRole('img', { name: /Cheapest fare for/ });
  fireEvent.click(screen.getByRole('button', { name: 'Open April' }));
  expect(screen.getByRole('heading', { name: 'ARI → SCL · March 2027' })).toBeInTheDocument();
  await act(async () => month.resolve(projection('2027-04')));
  expect(
    await screen.findByRole('heading', { name: 'ARI → SCL · April 2027' }),
  ).toBeInTheDocument();
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
});

it('keeps skeletons for a failed first history read until the automatic retry succeeds', async () => {
  const response = deferred<FareMonthProjection>();
  state.routes = [{ ...state.routes[0], months: ['2027-03'] }];
  state.fetchMonth.mockRejectedValueOnce(new Error('offline')).mockReturnValue(response.promise);
  const client = renderPage();
  await waitFor(() =>
    expect(client.getQueryState(['fares', 'projection', 'ARI', 'SCL', '2027-03'])?.status).toBe(
      'error',
    ),
  );
  expect(screen.getByTestId('analysis-plot-skeleton')).toBeInTheDocument();
  expect(screen.getByText('Loading fares')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(
    screen.queryByText('Current availability has not been verified yet.'),
  ).not.toBeInTheDocument();

  await waitFor(() => expect(state.fetchMonth).toHaveBeenCalledTimes(2), { timeout: 5000 });
  await act(async () => response.resolve(projection('2027-03', [board('2027-03')])));
  expect(await screen.findByRole('img', { name: /Cheapest fare for/ })).toBeInTheDocument();
  expect(screen.queryByText('Loading fares')).not.toBeInTheDocument();
  expect(screen.queryByTestId('analysis-plot-skeleton')).not.toBeInTheDocument();
});

it('keeps departure navigation usable after a replacement month fails', async () => {
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    month === '2027-04' ? Promise.reject(new Error('offline')) : Promise.resolve(projection(month)),
  );
  const client = renderPage();
  openDeparture();
  await screen.findByRole('img', { name: /What each departure/ });
  fireEvent.click(screen.getByRole('button', { name: 'Open April' }));
  await waitFor(() =>
    expect(client.getQueryState(['fares', 'projection', 'ARI', 'SCL', '2027-04'])?.status).toBe(
      'error',
    ),
  );
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByTestId('analysis-plot-skeleton')).toBeInTheDocument();
  const arrows = screen
    .getAllByRole('button')
    .filter(
      (button) =>
        /previous month|next month/i.test(button.getAttribute('aria-label') ?? '') &&
        !button.hasAttribute('disabled'),
    );
  expect(arrows.length).toBeGreaterThan(0);
  fireEvent.click(arrows[0]);
  expect(
    await screen.findByRole('img', { name: /What each departure date costs/ }),
  ).toBeInTheDocument();
});

it('distinguishes unread departure months from confirmed empty boards', async () => {
  const april = deferred<FareMonthProjection>();
  state.fetchMonth.mockImplementation((_from, _to, month: string) =>
    month === '2027-04' ? april.promise : Promise.resolve(projection(month)),
  );
  renderPage();
  openDeparture();
  await screen.findByRole('img', { name: /What each departure/ });
  fireEvent.click(screen.getByRole('button', { name: 'Open April' }));
  expect(
    screen.getByRole('status', { name: /Updating saved fares for April 2027/ }),
  ).toBeInTheDocument();
  expect(screen.getByTestId('analysis-plot-skeleton')).toBeInTheDocument();
  expect(screen.queryAllByTestId('day-unanswered')).toHaveLength(0);
  await act(async () => april.resolve(projection('2027-04')));
  await waitFor(() =>
    expect(screen.getByRole('img', { name: /0 flights departing/ })).toBeInTheDocument(),
  );
  expect(
    screen.queryByRole('status', { name: /Updating saved fares for April 2027/ }),
  ).not.toBeInTheDocument();
});
