import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const single = vi.fn();
  const insertAbortSignal = vi.fn(() => ({ single }));
  const select = vi.fn(() => ({ abortSignal: insertAbortSignal }));
  const insert = vi.fn(() => ({ select }));
  const maybeSingle = vi.fn();
  const requestSingle = vi.fn();
  const requestAbortSignal = vi.fn(() => ({ single: requestSingle }));
  const eq = vi.fn(() => ({ abortSignal: requestAbortSignal }));
  const quotesAbortSignal = vi.fn();
  const quotesIn = vi.fn(() => ({ abortSignal: quotesAbortSignal }));
  const quotesSelect = vi.fn(() => ({ in: quotesIn }));
  const bulkAbortSignal = vi.fn();
  const bulkSymbolIn = vi.fn(() => ({ eq: bulkExtendedEq }));
  const bulkExtendedEq = vi.fn(() => ({ abortSignal: bulkAbortSignal }));
  const bulkSymbolEq = vi.fn(() => ({ eq: bulkExtendedEq }));
  const from = vi.fn((table: string) => {
    if (table === 'collector_requests') return { insert, select: vi.fn(() => ({ eq })) };
    if (table === 'market_bars')
      return {
        select: vi.fn((columns: string) =>
          columns.includes('timeframe,')
            ? { eq: bulkSymbolEq, in: bulkSymbolIn }
            : {
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    eq: vi.fn(() => ({ abortSignal: vi.fn(() => ({ maybeSingle })) })),
                  })),
                })),
              },
        ),
      };
    return { select: quotesSelect };
  });
  const rpc = vi.fn().mockResolvedValue({ data: true, error: null });
  return {
    from,
    insert,
    select,
    single,
    maybeSingle,
    quotesIn,
    quotesAbortSignal,
    rpc,
    eq,
    requestSingle,
    bulkAbortSignal,
    bulkSymbolEq,
    bulkSymbolIn,
    bulkExtendedEq,
  };
});

vi.mock('@/shared/data/client', () => ({ dataApi: state }));

import { getBars, getQuotes, searchSymbols } from './market';
import * as market from './market';

afterEach(() => vi.clearAllMocks());

const BARS = {
  symbol: 'AAPL',
  timeframe: '1d',
  provider: 'worker',
  extended: false,
  hasSession: true,
  stale: false,
  bars: [{ time: 1, open: 1, high: 2, low: 1, close: 2, volume: 3 }],
};

describe('Neon Investing market boundary', () => {
  it('reads saved bars for multiple assets in one request without queueing worker jobs', async () => {
    state.bulkAbortSignal.mockResolvedValue({
      data: [
        {
          symbol: 'BNO',
          timeframe: '1w',
          provider: 'worker',
          payload: { ...BARS, symbol: 'BNO', timeframe: '1w' },
          fetched_at: '2026-09-24T00:00:00Z',
          expires_at: '2026-09-25T00:00:00Z',
        },
        {
          symbol: 'OTHER',
          timeframe: '1d',
          provider: 'worker',
          payload: { ...BARS, symbol: 'OTHER' },
          fetched_at: '2026-09-24T00:00:00Z',
          expires_at: '2026-09-25T00:00:00Z',
        },
      ],
      error: null,
    });

    const result = await market.getStoredBarsForSymbols(['BNO', 'USO', 'BNO'], false);

    expect(state.bulkSymbolIn).toHaveBeenCalledWith('symbol', ['BNO', 'USO']);
    expect(result).toEqual([
      expect.objectContaining({ symbol: 'BNO', timeframe: '1w', stale: true }),
    ]);
    expect(state.insert).not.toHaveBeenCalled();
  });

  it('reads every saved timeframe in one owner-scoped query and marks expired rows stale', async () => {
    state.bulkAbortSignal.mockResolvedValue({
      data: [
        {
          timeframe: '1d',
          provider: 'worker',
          payload: BARS,
          fetched_at: '2026-09-24T00:00:00Z',
          expires_at: '2999-01-01T00:00:00Z',
        },
        {
          timeframe: '1w',
          provider: 'worker',
          payload: { ...BARS, timeframe: '1w', bars: [{ ...BARS.bars[0], close: 8 }] },
          fetched_at: '2026-09-20T00:00:00Z',
          expires_at: '2026-09-21T00:00:00Z',
        },
        {
          timeframe: '1M',
          provider: 'worker',
          payload: { ...BARS, symbol: 'OTHER', timeframe: '1M' },
          fetched_at: '2026-09-20T00:00:00Z',
          expires_at: '2026-09-21T00:00:00Z',
        },
        {
          timeframe: '1m',
          provider: 'worker',
          payload: { ...BARS, timeframe: '1m' },
          fetched_at: '2026-09-20T00:00:00Z',
          expires_at: 'invalid timestamp',
        },
      ],
      error: null,
    });

    await expect(market.getStoredBars('AAPL', false)).resolves.toEqual([
      { ...BARS, capturedAt: Date.parse('2026-09-24T00:00:00Z') },
      {
        ...BARS,
        timeframe: '1w',
        stale: true,
        bars: [{ ...BARS.bars[0], close: 8 }],
        capturedAt: Date.parse('2026-09-20T00:00:00Z'),
      },
      {
        ...BARS,
        timeframe: '1m',
        stale: true,
        capturedAt: Date.parse('2026-09-20T00:00:00Z'),
      },
    ]);
    expect(state.bulkSymbolEq).toHaveBeenCalledWith('symbol', 'AAPL');
    expect(state.bulkExtendedEq).toHaveBeenCalledWith('extended', false);
    expect(state.bulkAbortSignal).toHaveBeenCalledOnce();
    expect(state.insert).not.toHaveBeenCalled();
  });

  it('reads owner-visible quote rows and preserves the shared wire shape', async () => {
    state.quotesAbortSignal.mockResolvedValue({
      data: [
        {
          symbol: 'AAPL',
          provider: 'worker',
          market_time: 1,
          payload: {
            price: 200,
            currency: 'USD',
            previousClose: 190,
            change: 10,
            changePercent: 5,
            marketState: 'REGULAR',
            name: 'Apple',
            extended: false,
          },
        },
      ],
      error: null,
    });

    await expect(getQuotes(['AAPL'])).resolves.toEqual({
      quotes: [
        expect.objectContaining({ symbol: 'AAPL', price: 200, provider: 'worker', time: 1 }),
      ],
      failed: [],
    });
  });

  it('normalizes owner RLS quote-read errors without leaking the database body', async () => {
    state.quotesAbortSignal.mockResolvedValue({
      data: null,
      error: { message: 'policy detail: owner-42' },
    });

    await expect(getQuotes(['AAPL'])).rejects.toMatchObject({ code: 'quotes_unavailable' });
  });

  it('returns a fresh cached bars result without creating a collector request', async () => {
    state.maybeSingle.mockResolvedValue({
      data: {
        provider: 'worker',
        payload: BARS,
        fetched_at: '2026-09-24T00:00:00Z',
        expires_at: '2999-01-01T00:00:00Z',
      },
      error: null,
    });

    await expect(getBars('AAPL', '1d')).resolves.toEqual({
      ...BARS,
      capturedAt: Date.parse('2026-09-24T00:00:00Z'),
    });
    expect(state.insert).not.toHaveBeenCalled();
  });

  it('normalizes a bars RLS read error and enqueues nothing', async () => {
    state.maybeSingle.mockResolvedValue({ data: null, error: { message: 'owner-id leaked' } });

    await expect(getBars('AAPL', '1d')).rejects.toMatchObject({ code: 'bars_unavailable' });
    expect(state.insert).not.toHaveBeenCalled();
  });

  it('treats an expired cache row as a miss and replaces it with the completed result', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-18T16:00:00.000Z'));
    state.maybeSingle.mockResolvedValue({ data: null, error: null });
    state.single.mockResolvedValue({ data: { request_id: 'request-expired-cache' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'complete', result: BARS, error_code: null },
      error: null,
    });

    await expect(getBars('AAPL', '1d')).resolves.toEqual(BARS);
    expect(state.insert).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'market-bars' }),
    );
    vi.useRealTimers();
  });

  it('offers an expired saved series before the collector finishes', async () => {
    const onStored = vi.fn();
    let complete!: (value: unknown) => void;
    state.maybeSingle.mockResolvedValue({
      data: {
        provider: 'worker',
        payload: BARS,
        fetched_at: '2020-01-01T00:00:00Z',
        expires_at: '2020-01-01T00:00:00Z',
      },
      error: null,
    });
    state.single.mockResolvedValue({ data: { request_id: 'request-stale' }, error: null });
    state.requestSingle.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );

    const pending = getBars('AAPL', '1d', false, undefined, onStored);
    await vi.waitFor(() =>
      expect(onStored).toHaveBeenCalledWith({
        ...BARS,
        capturedAt: Date.parse('2020-01-01T00:00:00Z'),
        stale: true,
      }),
    );
    expect(state.insert).toHaveBeenCalledOnce();
    complete({ data: { status: 'complete', result: BARS, error_code: null }, error: null });
    await expect(pending).resolves.toEqual(BARS);
  });

  it('treats a malformed fresh cache row as a miss and returns only a normalized completed result', async () => {
    state.maybeSingle.mockResolvedValue({
      data: { provider: 'worker', payload: { bad: true } },
      error: null,
    });
    state.single.mockResolvedValue({
      data: { request_id: 'request-malformed-cache' },
      error: null,
    });
    state.requestSingle.mockResolvedValue({
      data: { status: 'complete', result: BARS, error_code: null },
      error: null,
    });

    await expect(getBars('AAPL', '1d')).resolves.toEqual(BARS);
    expect(state.insert).toHaveBeenCalledOnce();
  });

  it('enqueues a stale bar request and resolves its completed result', async () => {
    state.maybeSingle.mockResolvedValue({ data: null, error: null });
    state.single.mockResolvedValue({ data: { request_id: 'request-1' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'complete', result: BARS, error_code: null },
      error: null,
    });

    await expect(getBars('AAPL', '1d')).resolves.toEqual(BARS);
    expect(state.insert).toHaveBeenCalledWith({
      operation: 'market-bars',
      payload: { symbol: 'AAPL', timeframe: '1d', extended: false, resultMode: 'stored' },
    });
  });

  it('reads the saved series after a completed bar request returns its timestamp', async () => {
    const storedAt = '2026-09-24T00:00:00Z';
    state.maybeSingle.mockResolvedValueOnce({ data: null, error: null }).mockResolvedValueOnce({
      data: { provider: 'worker', payload: BARS, fetched_at: storedAt },
      error: null,
    });
    state.single.mockResolvedValue({ data: { request_id: 'request-pointer' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'complete', result: { storedAt }, error_code: null },
      error: null,
    });

    await expect(getBars('AAPL', '1d')).resolves.toEqual({
      ...BARS,
      capturedAt: Date.parse(storedAt),
    });
    expect(state.maybeSingle).toHaveBeenCalledTimes(2);
  });

  it('rejects a saved series older than the completed request', async () => {
    state.maybeSingle.mockResolvedValueOnce({ data: null, error: null }).mockResolvedValueOnce({
      data: {
        provider: 'worker',
        payload: BARS,
        fetched_at: '2026-09-23T00:00:00Z',
      },
      error: null,
    });
    state.single.mockResolvedValue({ data: { request_id: 'request-pointer-old' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: {
        status: 'complete',
        result: { storedAt: '2026-09-24T00:00:00Z' },
        error_code: null,
      },
      error: null,
    });

    await expect(getBars('AAPL', '1d')).rejects.toMatchObject({ code: 'bars_unavailable' });
  });

  it('exposes only a collector failure code', async () => {
    state.single.mockResolvedValue({ data: { request_id: 'request-2' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'failed', result: { detail: 'secret' }, error_code: 'provider_down' },
      error: null,
    });

    await expect(searchSymbols('apple')).rejects.toThrow('provider_down');
  });

  it('rejects an expired request with the stable sanitized error', async () => {
    state.single.mockResolvedValue({ data: { request_id: 'request-expired' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'expired', result: null, error_code: 'internal provider detail' },
      error: null,
    });

    await expect(searchSymbols('apple')).rejects.toMatchObject({ code: 'request_expired' });
  });

  it('normalizes an insert error', async () => {
    state.single.mockResolvedValue({ data: null, error: { message: 'auth header body' } });

    await expect(searchSymbols('apple')).rejects.toMatchObject({ code: 'request_unavailable' });
  });

  it('reports a denied collector result read', async () => {
    state.single.mockResolvedValue({ data: { request_id: 'request-select-error' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: null,
      error: { code: '42501', message: 'RLS body' },
    });

    await expect(searchSymbols('apple')).rejects.toMatchObject({ code: 'request_unavailable' });
  });

  it('sanitizes untrusted failure codes and expired requests', async () => {
    state.single.mockResolvedValue({ data: { request_id: 'request-3' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'failed', result: null, error_code: 'provider says: secret' },
      error: null,
    });

    await expect(searchSymbols('apple')).rejects.toThrow('request_failed');
  });

  it('rejects malformed completed results', async () => {
    state.single.mockResolvedValue({ data: { request_id: 'request-4' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'complete', result: { result: 'not-bars' }, error_code: null },
      error: null,
    });

    await expect(getBars('AAPL', '1d')).rejects.toThrow('malformed_result');
  });

  it('times out at ninety seconds', async () => {
    vi.useFakeTimers();
    state.maybeSingle.mockResolvedValue({ data: null, error: null });
    state.single.mockResolvedValue({ data: { request_id: 'request-5' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'queued', result: null, error_code: null },
      error: null,
    });

    const pending = getBars('AAPL', '1d');
    const rejection = expect(pending).rejects.toThrow('request_timeout');
    await vi.advanceTimersByTimeAsync(90_000);

    await rejection;
    expect(state.requestSingle.mock.calls.length).toBeLessThan(60);
    vi.useRealTimers();
  });

  it('bounds a stalled queue insert and honours cancellation before a row is created', async () => {
    vi.useFakeTimers();
    state.single.mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const pending = searchSymbols('AAPL', controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'aborted' });
    controller.abort();
    await rejected;
    const timed = expect(searchSymbols('MSFT')).rejects.toMatchObject({ code: 'request_timeout' });
    await vi.advanceTimersByTimeAsync(90_000);
    await timed;
    vi.useRealTimers();
  });

  it('does not read cache or enqueue with an already aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(getBars('AAPL', '1d', false, controller.signal)).rejects.toMatchObject({
      code: 'aborted',
    });
    expect(state.maybeSingle).not.toHaveBeenCalled();
    expect(state.insert).not.toHaveBeenCalled();
  });

  it('bounds a stalled initial bar cache read without enqueueing', async () => {
    vi.useFakeTimers();
    state.maybeSingle.mockImplementation(() => new Promise(() => {}));
    const timed = expect(getBars('AAPL', '1d')).rejects.toMatchObject({ code: 'request_timeout' });
    await vi.advanceTimersByTimeAsync(90_000);
    await timed;
    expect(state.insert).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('bounds a stalled HTTP reconciliation and cancels the queued row', async () => {
    vi.useFakeTimers();
    state.single.mockResolvedValue({ data: { request_id: 'request-hung-read' }, error: null });
    state.requestSingle.mockImplementation(() => new Promise(() => {}));
    const timed = expect(searchSymbols('AAPL')).rejects.toMatchObject({ code: 'request_timeout' });
    await vi.advanceTimersByTimeAsync(90_000);
    await timed;
    expect(state.rpc).toHaveBeenCalledWith('cancel_market_request', {
      p_request_id: 'request-hung-read',
    });
    vi.useRealTimers();
  });

  it('finds a completed request through HTTP', async () => {
    state.single.mockResolvedValue({ data: { request_id: 'request-fallback' }, error: null });
    state.requestSingle.mockResolvedValue({
      data: { status: 'complete', result: { results: [] }, error_code: null },
      error: null,
    });
    await expect(searchSymbols('AAPL')).resolves.toEqual({ results: [] });
    expect(state.requestSingle).toHaveBeenCalled();
  });

  it('retries a transient result-read failure and recovers on the next HTTP check', async () => {
    vi.useFakeTimers();
    state.single.mockResolvedValue({ data: { request_id: 'request-retry' }, error: null });
    state.requestSingle
      .mockResolvedValueOnce({ data: null, error: { code: 'PGRST000' } })
      .mockResolvedValueOnce({
        data: { status: 'complete', result: { results: [] }, error_code: null },
        error: null,
      });
    const pending = searchSymbols('AAPL');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toEqual({ results: [] });
    expect(state.requestSingle).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('finds a completed collector result within the first second', async () => {
    vi.useFakeTimers();
    state.maybeSingle.mockResolvedValue({ data: null, error: null });
    state.single.mockResolvedValue({ data: { request_id: 'request-fast-result' }, error: null });
    state.requestSingle
      .mockResolvedValueOnce({
        data: { status: 'queued', result: null, error_code: null },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { status: 'complete', result: BARS, error_code: null },
        error: null,
      });

    const pending = getBars('AAPL', '1d');
    await vi.advanceTimersByTimeAsync(800);
    const readsBeforeOneSecond = state.requestSingle.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(pending).resolves.toEqual(BARS);
    expect(readsBeforeOneSecond).toBe(2);
    vi.useRealTimers();
  });

  it('decodes valid ticks and skips malformed quotes', () => {
    expect(
      market.ticksFromPayload({
        ticks: [
          {
            symbol: 'AAPL',
            price: 201,
            marketState: 'REGULAR',
            extended: false,
            changePercent: 1,
            time: 2,
          },
          {
            symbol: 'BAD',
            price: Number.NaN,
            marketState: null,
            extended: false,
            changePercent: null,
            time: null,
          },
          { symbol: 'NOFLAG', price: 3, marketState: null, changePercent: null, time: 3 },
        ],
      }),
    ).toEqual([
      {
        symbol: 'AAPL',
        price: 201,
        marketState: 'REGULAR',
        extended: false,
        changePercent: 1,
        time: 2,
      },
    ]);
  });

  it('decodes valid live bars and skips malformed rows', () => {
    expect(
      market.liveBarsFromPayload({
        bars: [
          {
            symbol: 'AAPL',
            timeframe: '15m',
            extended: true,
            asOf: 100,
            bar: { time: 90, open: 1, high: 3, low: 1, close: 2, volume: 12 },
          },
          {
            symbol: 'NAN',
            timeframe: '15m',
            extended: true,
            asOf: Number.NaN,
            bar: { time: 90, open: 1, high: 3, low: 1, close: 2, volume: 12 },
          },
          {
            symbol: 'BOOL',
            timeframe: '15m',
            extended: 1,
            asOf: 100,
            bar: { time: 90, open: 1, high: 3, low: 1, close: 2, volume: 12 },
          },
          {
            symbol: 'BADTF',
            timeframe: '2m',
            extended: true,
            asOf: 100,
            bar: { time: 90, open: 1, high: 3, low: 1, close: 2, volume: 12 },
          },
          {
            symbol: 'PARTIAL',
            timeframe: '15m',
            extended: true,
            asOf: 100,
            bar: { time: 90, open: 1, high: 3, low: 1, close: 2 },
          },
        ],
      }),
    ).toEqual([
      {
        symbol: 'AAPL',
        timeframe: '15m',
        extended: true,
        asOf: 100,
        bar: { time: 90, open: 1, high: 3, low: 1, close: 2, volume: 12 },
      },
    ]);
  });
});
