import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { forwardToPi, previewLookup } from './_piGateway.ts';
import { readFileSync } from 'node:fs';

test('the Vercel rewrite does not add a second path filter to PostgREST', () => {
  const { rewrites } = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  const route = rewrites.find(({ source }) => source.startsWith('/rest/v1/'));
  // Vercel forwards named captures as query parameters even when aliased.
  assert.equal(route.source, '/rest/v1/:__data_path*');
  assert.equal(route.destination, '/api/data?__data_path=:__data_path*');
});

const gateway = 'https://pi.test';
const secret = 'x'.repeat(32);
const original = process.env;
beforeEach(() => {
  process.env = { ...original, PI_GATEWAY_ORIGIN: gateway, PI_GATEWAY_SECRET: secret };
});
afterEach(() => {
  process.env = original;
});

test('forwards PostgREST queries and JWT without leaking cookies or Vercel credentials', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, gateway + '/rest/v1/rpc/test?select=a');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers.get('cookie'), null);
    assert.equal(init.headers.get('x-vercel-oidc-token'), null);
    assert.equal(init.headers.get('authorization'), 'Bearer jwt');
    assert.equal(init.headers.get('x-edicius-gateway'), secret);
    assert.equal(init.headers.get('prefer'), 'return=representation');
    assert.equal(await new Response(init.body).text(), '{}');
    return new Response('[]', { headers: { 'Set-Cookie': 'bad=1', 'Content-Range': '0-1/2' } });
  });
  const result = await forwardToPi(
    new Request('https://web.test/api/data?__data_path=rpc/test&select=a', {
      method: 'POST',
      body: '{}',
      headers: {
        Cookie: 'a=b',
        'x-vercel-oidc-token': 'internal',
        Authorization: 'Bearer jwt',
        Prefer: 'return=representation',
      },
    }),
    '/rest/v1/rpc/test',
  );
  assert.equal(await result.text(), '[]');
  assert.equal(result.headers.get('content-range'), '0-1/2');
  assert.equal(result.headers.has('set-cookie'), false);
});
test('preserves session cookies separately and never follows upstream redirects', async (t) => {
  const req = new Request('https://web.test/api/auth?__auth_path=get-session', {
    headers: { cookie: 'sid=1' },
  });
  const cookies = ['a=b; HttpOnly', 'c=d; Secure'];
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, gateway + '/api/auth/get-session');
    assert.equal(init.headers.get('cookie'), 'sid=1');
    return new Response('null', { headers: cookies.map((c) => ['set-cookie', c]) });
  });
  const res = await forwardToPi(req, '/api/auth/get-session');
  assert.deepEqual(res.headers.getSetCookie(), cookies);
  assert.match(res.headers.get('cache-control'), /no-store/);
  mock.mock.mockImplementation(async () => Response.redirect('https://other.test'));
  assert.equal((await forwardToPi(req, '/api/auth/get-session')).status, 503);
});
test('fails closed without a trusted origin or secret and prevents loops', async (t) => {
  const stub = t.mock.method(globalThis, 'fetch', () => assert.fail());
  const req = new Request('https://web.test/');
  for (const origin of [
    'http://pi.test',
    'https://other.test@pi.test',
    'https://pi.test/path',
    'bad',
  ]) {
    process.env.PI_GATEWAY_ORIGIN = origin;
    assert.equal((await forwardToPi(req, '/api/precios')).status, 503);
  }
  process.env.PI_GATEWAY_ORIGIN = gateway;
  req.headers.set('x-edicius-gateway', 'forged');
  assert.equal((await forwardToPi(req, '/api/precios')).status, 503);
  req.headers.delete('x-edicius-gateway');
  delete process.env.PI_GATEWAY_SECRET;
  assert.equal((await forwardToPi(req, '/api/precios')).status, 503);
  assert.equal(stub.mock.callCount(), 0);
});
test('keeps SEACE preview tickets and Vercel metadata out of the internal record lookup', async (t) => {
  const record = { owner: '1', kind: 'notices', key: '2' };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.href, gateway + '/internal/seace-record');
    assert.equal(init.headers.get('cookie'), 'sid=1');
    assert.deepEqual(await new Response(init.body).json(), record);
    return Response.json({ payload: { ok: true } });
  });
  const result = await previewLookup(
    new Request('https://web.test/api/seace/preview?ticket=1', { headers: { cookie: 'sid=1' } }),
    record,
  );
  assert.equal(result.payload.ok, true);
});
