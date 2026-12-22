import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
const data = vi.hoisted(() => ({
  fetchLatest: vi.fn(),
  fetchHistory: vi.fn(),
}));
vi.mock('./data', () => data);
vi.mock('@/shared/auth/neonAuth', () => ({
  subscribeToAuth: (callback: (event: string, session: { user: { id: string } }) => void) => {
    callback('INITIAL_SESSION', { user: { id: 'owner' } });
    return () => {};
  },
}));
import { UsdPenGadget } from './UsdPenGadget';
import { ranges, sources } from './sources';

it('compares buy and sell for each source in every range, including daily singletons', async () => {
  data.fetchHistory.mockImplementation(async (source) => ({
    points: [{ ...row, source }],
    aggregation: ['bcrp', 'sbs'].includes(source) ? 'daily' : 'observations',
  }));
  const user = userEvent.setup();
  mount();
  await user.click(screen.getByRole('button', { name: 'Compare sources' }));
  for (const range of ranges) {
    await user.click(screen.getByRole('button', { name: range === 'ALL' ? 'All' : range }));
    const chart = await screen.findByRole('region', { name: 'All sources USD/PEN history' });
    await waitFor(() => {
      for (const { id } of sources) {
        expect(data.fetchHistory).toHaveBeenCalledWith(id, range, expect.any(AbortSignal));
        const series = chart.querySelector(`g[data-source="${id}"]`);
        expect(series?.querySelectorAll('path')).toHaveLength(2);
        expect(series?.querySelector('circle')).toBeTruthy();
        expect(series?.querySelector('rect')).toBeTruthy();
      }
    });
  }
});
it('reserves a compact quote pane and gives remaining desktop space to the chart', async () => {
  const { readFileSync } = await vi.importActual<{
    readFileSync: (path: string, encoding: string) => string;
  }>('node:fs');
  const css = readFileSync('src/features/dashboard/fx/UsdPenGadget.module.css', 'utf8');
  const bodyRule = css.match(/\.body\s*\{([^}]*)\}/)?.[1];
  expect(bodyRule).toMatch(
    /grid-template-columns:\s*var\(--quotes-pane-width,\s*\d+px\)\s+minmax\(0,\s*1fr\)/,
  );
});
const now = Date.parse('2026-09-29T15:00:00Z');
const row = {
  owner_id: 'owner',
  source: 'kambista',
  buy: 3.71,
  sell: 3.73,
  observed_at: '2026-09-29T14:50:00Z',
  effective_at: '2026-09-29T14:50:00Z',
  context: {},
};
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <UsdPenGadget now={new Date(now)} />
    </QueryClientProvider>,
  );
  return client;
}
beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  data.fetchLatest.mockResolvedValue([row]);
  data.fetchHistory.mockResolvedValue({
    points: [row, { ...row, effective_at: '2026-09-29T14:55:00Z', buy: 3.715 }],
    aggregation: 'observations',
  });
});
it('shows prices, three columns, and keyboard point details', async () => {
  mount();
  expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Select Kambista' })).toBeVisible();
  await screen.findByText('3.710');
  expect(screen.getByText('3.730')).toBeVisible();
  expect(screen.getAllByText('Best')).toHaveLength(2);
  expect(within(screen.getByRole('table')).getAllByRole('columnheader')).toHaveLength(3);
  expect(screen.queryByRole('columnheader', { name: 'Age' })).not.toBeInTheDocument();
  expect(await screen.findByRole('region', { name: 'Kambista USD/PEN history' })).toBeVisible();
  expect(within(screen.getByRole('table')).queryByRole('link')).not.toBeInTheDocument();
  const chart = await screen.findByRole('slider', { name: 'History point' });
  fireEvent.focus(chart);
  fireEvent.keyDown(chart, { key: 'Home' });
  expect(screen.getByTestId('fx-buy-label')).toHaveTextContent('3.71');
  fireEvent.keyDown(chart, { key: 'ArrowRight' });
  expect(screen.getByTestId('fx-buy-label')).toHaveTextContent('3.715');
});
it('switches sources and ranges without mislabeling cached history', async () => {
  const user = userEvent.setup();
  mount();
  await screen.findByRole('slider');
  data.fetchHistory.mockImplementation(() => new Promise(() => {}));
  await user.click(screen.getByRole('button', { name: 'Select SBS reference' }));
  expect(screen.queryByRole('slider')).not.toBeInTheDocument();
  const pending = screen.getByRole('status', { name: 'Loading history' });
  expect(pending?.querySelectorAll('[data-skeleton-line]')).toHaveLength(2);
  await user.click(screen.getByRole('button', { name: '1M' }));
  expect(JSON.parse(localStorage.getItem('edicius.fx.preferences')!)).toMatchObject({
    source: 'sbs',
    range: '1M',
    favorites: [],
  });
});

it('selects a source when clicking the row background or a quote cell', async () => {
  const user = userEvent.setup();
  mount();
  expect(await screen.findByRole('region', { name: 'Kambista USD/PEN history' })).toBeVisible();

  const sbsRow = screen.getByRole('button', { name: 'Select SBS reference' }).closest('tr')!;
  await user.click(sbsRow);
  expect(
    await screen.findByRole('region', { name: 'SBS reference USD/PEN history' }),
  ).toBeVisible();
  expect(sbsRow).toHaveAttribute('data-selected', 'true');

  const tuCambistaRow = screen.getByRole('button', { name: 'Select Tu Cambista' }).closest('tr')!;
  await user.click(within(tuCambistaRow).getAllByRole('cell')[2]);
  expect(await screen.findByRole('region', { name: 'Tu Cambista USD/PEN history' })).toBeVisible();
  expect(tuCambistaRow).toHaveAttribute('data-selected', 'true');
});

it('keeps source order despite saved favorites and names the selected chart', async () => {
  localStorage.setItem(
    'edicius.fx.preferences',
    JSON.stringify({ source: 'kambista', range: '7D', favorites: ['sbs'] }),
  );
  const user = userEvent.setup();
  mount();
  expect(
    within(screen.getByRole('table'))
      .getAllByRole('button', { name: /^Select / })
      .map((button) => button.getAttribute('aria-label')),
  ).toEqual([
    'Select Kambista',
    'Select Tu Cambista',
    'Select Securex',
    'Select Cambio Seguro',
    'Select DollarHouse',
    'Select Rextie',
    'Select TKambio',
    'Select BCRP interbank',
    'Select SBS reference',
  ]);
  expect(await screen.findByRole('region', { name: 'Kambista USD/PEN history' })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Select SBS reference' }));
  expect(
    await screen.findByRole('region', { name: 'SBS reference USD/PEN history' }),
  ).toBeVisible();
  expect(screen.getByRole('button', { name: 'Select SBS reference' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(
    screen.queryByRole('button', { name: /favorite|expand|collapse/i }),
  ).not.toBeInTheDocument();
  expect(JSON.parse(localStorage.getItem('edicius.fx.preferences')!)).toMatchObject({
    source: 'sbs',
    favorites: ['sbs'],
  });
});
it('shows the history skeleton for an empty range and excludes stale quotes from ranking', async () => {
  data.fetchLatest.mockResolvedValue([{ ...row, observed_at: '2026-09-20T00:00:00Z' }]);
  data.fetchHistory.mockResolvedValue({ points: [], aggregation: 'daily' });
  mount();
  const staleRow = (await screen.findByText('Stale')).closest('tr')!;
  expect(staleRow).toHaveAttribute('data-stale', 'true');
  expect(within(staleRow).getByText('Stale')).toBeInTheDocument();
  expect(within(staleRow).getAllByRole('cell')).toHaveLength(3);
  expect(screen.queryByText('Best')).not.toBeInTheDocument();
  expect(screen.queryByText('No capture')).not.toBeInTheDocument();
  for (const sourceRow of within(screen.getByRole('table')).getAllByRole('row').slice(2)) {
    for (const cell of within(sourceRow).getAllByRole('cell').slice(1))
      expect(cell).toBeEmptyDOMElement();
  }
  expect(screen.getByRole('status', { name: 'Loading history' })).toBeVisible();
  expect(screen.queryByText(/No observations in this range/)).not.toBeInTheDocument();
});

it('shows published Lima hours for all providers and identifies the two daily references', async () => {
  const user = userEvent.setup();
  mount();
  await user.click(screen.getByText('Source hours · Lima'));
  const hours = screen.getByText('Source hours · Lima').closest('details')!;
  expect(hours.open).toBe(true);
  for (const source of sources) {
    const link = within(hours).getByRole('link', { name: source.name });
    expect(link).toHaveAttribute('href', source.url);
    expect(within(link.closest('div')!).getByText(source.hours)).toBeVisible();
  }
});

it('keeps dated prior references and failed histories distinguishable beside valid series', async () => {
  const user = userEvent.setup();
  data.fetchLatest.mockResolvedValue([
    row,
    { ...row, source: 'sbs', effective_at: '2026-09-25T05:00:00Z' },
  ]);
  data.fetchHistory.mockImplementation(async (source) => {
    if (source === 'bcrp') throw new Error('offline');
    return { points: source === 'sbs' ? [] : [{ ...row, source }], aggregation: 'observations' };
  });
  mount();
  await user.click(screen.getByRole('button', { name: 'Compare sources' }));
  await user.click(screen.getByRole('button', { name: '1D' }));
  const chart = await screen.findByRole('region', { name: 'All sources USD/PEN history' });
  const sbs = screen.getByRole('button', { name: 'Select SBS reference' }).closest('tr')!;
  expect(await within(sbs).findByText('Latest · Sep 25, 2026')).toBeVisible();
  expect(within(sbs).getByText('3.710')).toBeVisible();
  const bcrp = screen.getByRole('button', { name: /Select BCRP/ }).closest('tr')!;
  expect(within(bcrp).getByRole('status', { name: 'Loading history' })).toBeVisible();
  expect(screen.queryByText(/History unavailable/i)).not.toBeInTheDocument();
  expect(chart.querySelectorAll('g[data-source]')).toHaveLength(7);
  await user.click(screen.getByRole('button', { name: 'Select Rextie' }));
  expect(await screen.findByRole('slider', { name: 'Rextie history point' })).toBeVisible();
});
it('retains same-source data on refresh failure without a retry button', async () => {
  const client = mount();
  await screen.findByRole('slider');
  data.fetchHistory.mockRejectedValue(new Error('offline'));
  await client.invalidateQueries({ queryKey: ['fx', 'owner', 'history'] });
  expect(screen.queryByText(/Refresh failed|Could not refresh history/i)).not.toBeInTheDocument();
  expect(screen.getByRole('slider')).toBeVisible();
  expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
});
it('keeps the history skeleton through failed reads until an automatic retry succeeds', async () => {
  vi.useFakeTimers();
  let client: QueryClient | undefined;
  try {
    data.fetchHistory
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(new Error('offline'));
    client = mount();
    for (const delay of [10, 500]) {
      await act(() => vi.advanceTimersByTimeAsync(delay));
      const loading = screen.getByRole('status', { name: 'Loading history' });
      expect(loading.querySelectorAll('[data-skeleton-line]')).toHaveLength(2);
      expect(screen.queryByText(/History unavailable/i)).not.toBeInTheDocument();
    }
    await act(() => vi.advanceTimersByTimeAsync(1_010));
    expect(data.fetchHistory).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('region', { name: 'Kambista USD/PEN history' })).toBeVisible();
    expect(screen.queryByRole('status', { name: 'Loading history' })).not.toBeInTheDocument();
  } finally {
    cleanup();
    client?.clear();
    vi.useRealTimers();
  }
});
it('replaces the indefinite skeleton after a rejected request', async () => {
  const error = Object.assign(new Error('bad query'), { status: 400 });
  data.fetchLatest.mockRejectedValueOnce(error);
  data.fetchHistory.mockRejectedValueOnce(error);
  mount();
  expect(await screen.findByText(/USD\/PEN unavailable .*400/)).toBeVisible();
  expect(screen.queryByRole('status', { name: 'Loading history' })).not.toBeInTheDocument();
  await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(data.fetchHistory).toHaveBeenCalledTimes(2));
});

it('keeps failed reads quiet and leaves missing prices empty', async () => {
  data.fetchLatest.mockRejectedValue(new Error('offline'));
  data.fetchHistory.mockRejectedValue(new Error('offline'));
  mount();
  expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'true');
  expect(screen.getAllByTestId('fx-quote-skeleton')).toHaveLength(18);
  await waitFor(() => expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'false'));
  expect(screen.queryByText(/Could not load/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  expect(within(screen.getByRole('table')).queryByText('3.710')).not.toBeInTheDocument();
});
it('stays minimal: every source in one list, no category toggle or explanatory copy', async () => {
  mount();
  await screen.findByText('3.710');
  expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(10);
  expect(screen.queryByRole('navigation', { name: 'Source category' })).not.toBeInTheDocument();
  for (const name of ['Online', 'References']) {
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  }
  for (const copy of [
    /source buys your USD/,
    /Commercial history starts/,
    /Best = fresh/,
    /Missing periods/,
    /CURRENCY WATCH/,
    /SOURCE HISTORY/,
  ]) {
    expect(screen.queryByText(copy)).not.toBeInTheDocument();
  }
  expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
});

it('distinguishes an empty quote read and retries a failed refresh', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  data.fetchLatest.mockResolvedValueOnce([]);
  const client = mount();
  await waitFor(() => expect(screen.getByRole('table')).toHaveAttribute('aria-busy', 'false'));
  data.fetchLatest.mockRejectedValueOnce(new Error('offline'));
  await client.invalidateQueries({ queryKey: ['fx', 'owner', 'latest'] });
  await waitFor(() =>
    expect(client.getQueryState(['fx', 'owner', 'latest'])?.status).toBe('error'),
  );
  expect(screen.queryByText(/Could not refresh quotes/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
  data.fetchLatest.mockResolvedValueOnce([row]);
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(await screen.findByText('3.710')).toBeVisible();
  cleanup();
  client.clear();
  vi.useRealTimers();
});

it('updates quote cells and chart paths on successive five-second polls', async () => {
  vi.useFakeTimers();
  let client: QueryClient | undefined;
  try {
    client = mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    const table = screen.getByRole('table');
    const chart = screen.getByRole('slider');
    expect(within(table).getByText('3.710')).toBeVisible();
    let previousPath = chart.querySelector('path')!.getAttribute('d');

    for (const [minute, buy] of [
      [1, 3.72],
      [2, 3.725],
    ]) {
      const next = {
        ...row,
        buy,
        effective_at: new Date(now + minute * 60_000).toISOString(),
        observed_at: new Date(now + minute * 60_000).toISOString(),
      };
      data.fetchLatest.mockResolvedValue([next]);
      data.fetchHistory.mockResolvedValue({ points: [row, next], aggregation: 'observations' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(data.fetchLatest).toHaveBeenCalledTimes(minute + 1);
      expect(data.fetchHistory).toHaveBeenCalledTimes(minute + 1);
      expect(within(table).getByText(buy.toFixed(3))).toBeVisible();
      expect(screen.getByRole('slider')).toBe(chart);
      expect(chart.getAttribute('aria-valuetext')).toContain(`buy ${buy}`);
      const nextPath = chart.querySelector('path')!.getAttribute('d');
      expect(nextPath).not.toBe(previousPath);
      previousPath = nextPath;
    }
  } finally {
    cleanup();
    client?.clear();
    vi.useRealTimers();
  }
});
