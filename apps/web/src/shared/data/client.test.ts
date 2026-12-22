import { afterEach, expect, it, vi } from 'vitest';

const { getAccessToken } = vi.hoisted(() => ({ getAccessToken: vi.fn() }));
vi.mock('@/shared/auth/neonAuth', () => ({ getAccessToken }));

afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('uses same-origin PostgREST only with explicit Pi opt-in', async () => {
  vi.stubEnv('VITE_PI_GATEWAY_ENABLED', 'true');
  vi.stubEnv('VITE_NEON_DATA_API_URL', '');
  vi.stubGlobal('window', { location: { origin: 'https://hq.test' } });
  const { api, fetchMock } = await mockDataApi();
  fetchMock.mockResolvedValue(Response.json([]));
  await api.from('app_documents').select('document_key');
  expect(String(fetchMock.mock.calls[0][0])).toBe(
    'https://hq.test/rest/v1/app_documents?select=document_key',
  );
});

it.each([
  '',
  'invalid',
  'https://example.org/rest/v1',
  'http://example.neon.tech/rest/v1',
  'https://example.neon.tech/rest/v1?query=1',
  'https://example.neon.tech/neondb',
])('rejects an invalid Neon Data API endpoint %j', async (url) => {
  vi.stubEnv('VITE_NEON_DATA_API_URL', url);
  await expect(import('./client')).rejects.toThrow('VITE_NEON_DATA_API_URL');
});

it('sends each request to the configured endpoint with the current session token', async () => {
  vi.stubEnv('VITE_NEON_DATA_API_URL', 'https://example.neon.tech/neondb/rest/v1/');
  getAccessToken
    .mockResolvedValueOnce('first-token')
    .mockResolvedValueOnce('next-token')
    .mockResolvedValueOnce(null);
  const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json([]));
  vi.stubGlobal('fetch', request);
  const { dataApi } = await import('./client');
  for (const token of ['Bearer first-token', 'Bearer next-token']) {
    const { error } = await dataApi.from('app_documents').select('document_key');
    expect(error).toBeNull();
    const [input, init] = request.mock.lastCall!;
    expect(String(input)).toBe(
      'https://example.neon.tech/neondb/rest/v1/app_documents?select=document_key',
    );
    expect(new Headers(init?.headers).get('Authorization')).toBe(token);
  }
  const signedOut = await dataApi.from('app_documents').select('document_key');
  expect(signedOut.status).toBe(401);
  expect(request).toHaveBeenCalledTimes(2);
});

async function mockDataApi() {
  vi.stubEnv('VITE_NEON_DATA_API_URL', 'https://example.neon.tech/neondb/rest/v1');
  getAccessToken.mockResolvedValue('session');
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetchMock);
  return { api: (await import('./client')).dataApi, fetchMock };
}

it('encodes filters, projection, ordering and limit on a cancellable GET', async () => {
  const { api, fetchMock } = await mockDataApi();
  fetchMock.mockResolvedValue(Response.json([{ symbol: 'A,B' }]));
  const signal = new AbortController().signal;
  const result = await api
    .from('market_quotes')
    .select('symbol, payload')
    .in('symbol', ['A,B', 'A,B', 'B"C'])
    .neq('symbol', 'D')
    .order('symbol', { ascending: false })
    .limit(1)
    .abortSignal(signal);
  expect(result.data).toEqual([{ symbol: 'A,B' }]);
  const [input, init] = fetchMock.mock.lastCall!;
  const params = new URL(String(input)).searchParams;
  expect(params.getAll('symbol')).toEqual(['in.("A,B","B\\"C")', 'neq.D']);
  expect(params.get('order')).toBe('symbol.desc');
  expect(params.get('limit')).toBe('1');
  expect(params.get('select')).toBe('symbol,payload');
  expect(init).toMatchObject({ signal, method: 'GET' });
});

it('distinguishes zero, one and multiple rows on optional single reads', async () => {
  const { api, fetchMock } = await mockDataApi();
  const table = api.from('app_documents');
  fetchMock
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json([{ revision: 2 }]))
    .mockResolvedValueOnce(Response.json([{ revision: 2 }, { revision: 3 }]));
  expect(await table.select('revision').maybeSingle()).toMatchObject({ data: null, error: null });
  expect(await table.select('revision').maybeSingle()).toMatchObject({
    data: { revision: 2 },
    error: null,
  });
  expect(await table.select('revision').maybeSingle()).toMatchObject({
    status: 406,
    error: { code: 'PGRST116' },
  });
});

it('requests a returned row on collector insert and preserves server and constraint errors', async () => {
  const { api, fetchMock } = await mockDataApi();
  fetchMock.mockResolvedValueOnce(Response.json({ request_id: 'r' }, { status: 201 }));
  const row = { operation: 'market-search', payload: { query: 'q' } };
  const result = await api.from('collector_requests').insert(row).select('request_id').single();
  expect(result.data).toEqual({ request_id: 'r' });
  const [url, init] = fetchMock.mock.lastCall!;
  expect(new URL(String(url)).searchParams.get('select')).toBe('request_id');
  expect(init).toMatchObject({ method: 'POST', body: JSON.stringify(row) });
  expect(new Headers(init?.headers).get('Prefer')).toBe('return=representation');
  expect(new Headers(init?.headers).get('Accept')).toBe('application/vnd.pgrst.object+json');
  fetchMock.mockResolvedValueOnce(
    Response.json({ message: 'revision changed', code: 'PT409' }, { status: 409 }),
  );
  const params = { p_document_key: 'finance', p_expected_revision: 1, p_payload: {} };
  const conflict = await api.rpc('write_finance_document', params);
  expect(conflict).toMatchObject({
    error: { message: 'revision changed', code: 'PT409' },
    status: 409,
  });
  expect(fetchMock.mock.lastCall![0]).toMatch(/\/rpc\/write_finance_document$/);
  expect(fetchMock.mock.lastCall![1]?.body).toBe(JSON.stringify(params));
});

it('keeps database defaults and duplicate handling on batch writes and decodes empty deletes', async () => {
  const { api, fetchMock } = await mockDataApi();
  fetchMock.mockImplementation(async () => new Response(null, { status: 204 }));
  const table = api.from('seace_exclusions');
  const values = [{ record_key: 'X,Y' }];
  const result = await table.upsert(values, {
    onConflict: 'owner_id,record_key',
    ignoreDuplicates: true,
    defaultToNull: false,
  });
  expect(result).toMatchObject({ status: 204, data: null, error: null });
  const [url, init] = fetchMock.mock.lastCall!;
  const params = new URL(String(url)).searchParams;
  expect(params.get('on_conflict')).toBe('owner_id,record_key');
  expect(params.get('columns')).toBe('"record_key"');
  expect(init?.body).toBe(JSON.stringify(values));
  expect(new Headers(init?.headers).get('Prefer')).toBe(
    'resolution=ignore-duplicates,missing=default',
  );
  await table.delete().eq('record_key', 'X,Y');
  const [removeUrl, remove] = fetchMock.mock.lastCall!;
  expect(new URL(String(removeUrl)).searchParams.get('record_key')).toBe('eq.X,Y');
  expect(remove?.method).toBe('DELETE');
});

it('retries transient reads with a fresh token and never repeats a write', async () => {
  const { api, fetchMock } = await mockDataApi();
  getAccessToken.mockResolvedValueOnce('first').mockResolvedValueOnce('second');
  fetchMock
    .mockResolvedValueOnce(new Response(null, { status: 503, headers: { 'Retry-After': '0' } }))
    .mockResolvedValueOnce(Response.json([]))
    .mockRejectedValueOnce(new TypeError('offline'));
  expect((await api.from('market_quotes').select('symbol')).error).toBeNull();
  expect(new Headers(fetchMock.mock.lastCall![1]?.headers).get('Authorization')).toBe(
    'Bearer second',
  );
  expect(new Headers(fetchMock.mock.lastCall![1]?.headers).get('X-Retry-Count')).toBe('1');
  expect(await api.rpc('read_fx_latest')).toMatchObject({ data: null, status: 0 });
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('cancels a retry during backoff without sending another request', async () => {
  const { api, fetchMock } = await mockDataApi();
  const controller = new AbortController();
  fetchMock.mockResolvedValue(
    new Response(null, { status: 503, headers: { 'Retry-After': '60' } }),
  );
  const pending = Promise.resolve(
    api.from('market_quotes').select('symbol').abortSignal(controller.signal),
  );
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
  controller.abort();
  expect(await pending).toMatchObject({ data: null, status: 0 });
  expect(fetchMock).toHaveBeenCalledOnce();
});
