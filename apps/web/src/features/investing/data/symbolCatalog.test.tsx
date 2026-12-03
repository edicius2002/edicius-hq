import { gzipSync } from 'node:zlib';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const { select, neq, maybeSingle } = vi.hoisted(() => ({
  select: vi.fn(),
  neq: vi.fn(),
  maybeSingle: vi.fn(),
}));
vi.mock('@/shared/supabase/client', () => ({
  supabase: { from: () => ({ select }) },
}));

const apple = { symbol: 'AAPL', name: 'Apple', kind: 'equity', exchange: 'Nasdaq' };
const msft = { ...apple, symbol: 'MSFT', name: 'Microsoft' };
const dataset = (rows: (typeof apple)[], version: string) => ({
  version: version.repeat(64),
  gzip_base64: gzipSync(JSON.stringify(rows)).toString('base64'),
});
const cacheKey = 'investing.symbol-directory.v1';

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  localStorage.clear();
  const query = { neq, abortSignal: () => ({ maybeSingle }) };
  select.mockReturnValue(query);
  neq.mockReturnValue(query);
});

it('shares the first download and persists a validated edition', async () => {
  const data = dataset([msft], 'a');
  maybeSingle.mockResolvedValue({ data, error: null });
  const { useSymbolCatalog } = await import('./symbolCatalog');
  const first = renderHook(useSymbolCatalog);
  const second = renderHook(useSymbolCatalog);
  await waitFor(() => expect(second.result.current).toEqual([msft]));
  expect(first.result.current).toEqual([msft]);
  expect(maybeSingle).toHaveBeenCalledTimes(1);
  expect(JSON.parse(localStorage.getItem(cacheKey)!)).toEqual(data);
});

it('serves the previous edition while checking the version and keeps it on a corrupt update', async () => {
  const saved = dataset([apple], 'b');
  localStorage.setItem(cacheKey, JSON.stringify(saved));
  let finish!: (value: unknown) => void;
  maybeSingle.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const { useSymbolCatalog } = await import('./symbolCatalog');
  const { result } = renderHook(useSymbolCatalog);
  await waitFor(() => expect(result.current).toEqual([apple]));
  expect(neq).toHaveBeenCalledWith('version', saved.version);
  await act(async () =>
    finish({ data: { version: 'a'.repeat(64), gzip_base64: '!' }, error: null }),
  );
  expect(result.current).toEqual([apple]);
  expect(JSON.parse(localStorage.getItem(cacheKey)!)).toEqual(saved);
});

it('replaces an older edition and ranks the exact ticker ahead of prefixes and names', async () => {
  localStorage.setItem(cacheKey, JSON.stringify(dataset([apple], 'a')));
  const rows = [
    { ...msft, symbol: 'ABC', name: 'MS Fund' },
    msft,
    { ...msft, symbol: 'MS', name: 'Morgan Stanley' },
  ];
  maybeSingle.mockResolvedValue({ data: dataset(rows, 'b'), error: null });
  const { useSymbolCatalog, matchSymbols } = await import('./symbolCatalog');
  const { result } = renderHook(useSymbolCatalog);
  await waitFor(() => expect(result.current).toEqual(rows));
  expect(matchSymbols(result.current!, ' ms ').map((hit) => hit.symbol)).toEqual([
    'MS',
    'MSFT',
    'ABC',
  ]);
  expect(matchSymbols(result.current!, 'micro')).toEqual([msft]);
});
