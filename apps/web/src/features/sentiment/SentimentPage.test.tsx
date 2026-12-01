import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SentimentPage } from '@/features/sentiment/SentimentPage';
import {
  getLatestSentiment,
  NoSentimentSnapshotError,
} from '@/features/sentiment/data/supabaseSentiment';
import type { SentimentMetric, SentimentResponse } from '@/shared/api/sentiment';
import panelStyles from '@/shared/ui/Panel.module.css';

vi.mock('@/features/sentiment/data/supabaseSentiment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/sentiment/data/supabaseSentiment')>()),
  getLatestSentiment: vi.fn(),
}));

const mockedGetLatestSentiment = vi.mocked(getLatestSentiment);

const INDICATORS = [
  ['market_momentum', 'Market Momentum'],
  ['stock_price_strength', 'Stock Price Strength'],
  ['stock_price_breadth', 'Stock Price Breadth'],
  ['put_call_options', 'Put and Call Options'],
  ['market_volatility', 'Market Volatility'],
  ['safe_haven_demand', 'Safe Haven Demand'],
  ['junk_bond_demand', 'Junk Bond Demand'],
] as const;

function metric(key: string, label: string): SentimentMetric {
  return {
    key,
    label,
    score: 61.4,
    classification: 'greed',
    timestamp: '2026-09-06T23:59:55Z',
    series: [
      {
        key: `${key}_value`,
        label,
        unit: key === 'fear_and_greed' ? 'score' : 'raw value',
        points: [
          { timestamp: '2026-09-05T23:59:55Z', value: 55, classification: 'neutral' },
          { timestamp: '2026-09-06T23:59:55Z', value: 61.4, classification: 'greed' },
        ],
      },
    ],
  };
}

function response(overrides: Partial<SentimentResponse> = {}): SentimentResponse {
  return {
    source: 'cnn',
    fetchedAt: '2026-09-07T12:00:00Z',
    asOf: '2026-09-06T23:59:55Z',
    stale: false,
    composite: metric('fear_and_greed', 'Fear & Greed Index'),
    indicators: INDICATORS.map(([key, label]) => metric(key, label)),
    ...overrides,
  };
}

function renderPage(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return render(
    <QueryClientProvider client={client}>
      <SentimentPage />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.useRealTimers();
  mockedGetLatestSentiment.mockReset();
});

describe('SentimentPage', () => {
  it('renders the composite and all seven CNN indicator charts', async () => {
    mockedGetLatestSentiment.mockResolvedValue(response());

    renderPage();

    expect(await screen.findByRole('heading', { name: 'Fear & Greed Index' })).toBeInTheDocument();
    const charts = await screen.findAllByRole('img');
    expect(charts).toHaveLength(8);
    for (const [, label] of INDICATORS) {
      expect(screen.getByRole('heading', { name: label })).toBeInTheDocument();
      expect(screen.getByRole('img', { name: `${label} history` })).toBeInTheDocument();
    }
    expect(
      within(screen.getByRole('region', { name: 'Fear & Greed Index' })).getByText('61.4'),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Greed').length).toBeGreaterThanOrEqual(8);
    const composite = screen.getByRole('region', { name: 'Fear & Greed Index' });
    expect(composite).not.toHaveClass(panelStyles.compact);
    expect(within(composite).getByText(/^As of 06\/09/)).toBeInTheDocument();
    for (const [, label] of INDICATORS) {
      const indicator = screen.getByRole('region', { name: label });
      expect(indicator).toHaveClass(panelStyles.compact);
      expect(within(indicator).queryByText(/^As of /)).not.toBeInTheDocument();
    }
  });

  it('adds the year to the snapshot date when its history exceeds one year', async () => {
    const composite = metric('fear_and_greed', 'Fear & Greed Index');
    composite.timestamp = '2026-01-02T12:00:00Z';
    composite.series[0].points = [
      { timestamp: '2025-01-01T00:00:00Z', value: 55, classification: 'neutral' },
      { timestamp: '2026-01-02T00:00:00Z', value: 61.4, classification: 'greed' },
    ];
    mockedGetLatestSentiment.mockResolvedValue(response({ composite }));

    renderPage();

    expect(await screen.findByText(/^As of 02\/01\/26/)).toBeInTheDocument();
  });

  it('shows an honest loading state while the snapshot is pending', () => {
    mockedGetLatestSentiment.mockReturnValue(new Promise(() => {}));

    renderPage();

    expect(screen.getByRole('status')).toHaveTextContent('Loading sentiment');
    expect(document.querySelectorAll('[aria-hidden="true"]').length).toBeGreaterThan(8);
  });

  it('explains an unavailable source and retries the request', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockedGetLatestSentiment
      .mockRejectedValueOnce(new Error('Supabase unavailable'))
      .mockResolvedValueOnce(response());

    renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Sentiment is unavailable');
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(500));

    expect(await screen.findAllByRole('img')).toHaveLength(8);
    expect(mockedGetLatestSentiment).toHaveBeenCalledTimes(2);
  });

  it('warns when the API serves the last known good snapshot', async () => {
    mockedGetLatestSentiment.mockResolvedValue(response({ stale: true }));

    renderPage();

    expect(await screen.findByRole('status', { name: 'Stale data' })).toHaveTextContent(
      'last known snapshot',
    );
    expect(screen.getAllByRole('img')).toHaveLength(8);
  });

  it('keeps provider provenance out of the page chrome', async () => {
    mockedGetLatestSentiment.mockResolvedValue(response({ source: 'cnn-mirror' }));

    renderPage();

    expect(await screen.findAllByRole('img')).toHaveLength(8);
    expect(
      screen.queryByText('CNN Fear & Greed Index and the seven market signals behind it.'),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'CNN Fear & Greed Index' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Fear & Greed Graph' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Source:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Retrieved /)).not.toBeInTheDocument();
    expect(screen.queryByText(/Snapshot as of/)).not.toBeInTheDocument();
  });

  it('waits for a complete snapshot and automatically displays its charts', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const empty = metric('fear_and_greed', 'Fear & Greed Index');
    empty.series[0].points = [];
    mockedGetLatestSentiment
      .mockResolvedValueOnce(response({ composite: empty, indicators: [] }))
      .mockResolvedValue(response());

    renderPage();

    expect(await screen.findByText(/No sentiment history/)).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(await screen.findAllByRole('img')).toHaveLength(8);
  });

  it('automatically recovers when the owner has no snapshot yet', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    mockedGetLatestSentiment
      .mockRejectedValueOnce(new NoSentimentSnapshotError())
      .mockResolvedValueOnce(response());

    renderPage();

    expect(await screen.findByText('No sentiment history is available yet.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(await screen.findAllByRole('img')).toHaveLength(8);
    expect(mockedGetLatestSentiment).toHaveBeenCalledTimes(2);
  });
});

it('retains the same charts when a background refresh fails', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mockedGetLatestSentiment.mockResolvedValueOnce(response());
  renderPage(client);
  const charts = await screen.findAllByRole('img');
  mockedGetLatestSentiment.mockRejectedValueOnce(new Error('offline'));
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['sentiment'] });
  });
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  for (const chart of charts) expect(chart).toBeInTheDocument();
  expect(screen.getAllByRole('img')).toEqual(charts);
});

it('keeps a fresh snapshot after six minutes away', async () => {
  mockedGetLatestSentiment.mockResolvedValue(response());
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = renderPage(client);
  await screen.findByRole('heading', { name: 'Fear & Greed Index' });
  vi.useFakeTimers();
  first.unmount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(6 * 60_000);
  });
  expect(client.getQueryData(['sentiment'])).toBeDefined();
  const second = renderPage(client);
  expect(screen.getByRole('heading', { name: 'Fear & Greed Index' })).toBeInTheDocument();
  expect(mockedGetLatestSentiment).toHaveBeenCalledTimes(1);
  second.unmount();
  client.clear();
  vi.useRealTimers();
});
