import { afterEach, expect, it, vi } from 'vitest';

const { getAccessToken } = vi.hoisted(() => ({ getAccessToken: vi.fn() }));
vi.mock('@/shared/auth/neonAuth', () => ({ getAccessToken }));

afterEach(() => {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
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
