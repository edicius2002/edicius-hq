import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { gateway } from './gateway.mjs';

const secret = 'test'.repeat(8);
const access = { 'X-Edicius-Gateway': secret };
async function start(t, options = {}) {
  const server = gateway({ secret, routes: new Map(), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return (path, opts) => fetch('http://127.0.0.1:' + server.address().port + path, opts);
}

test('rejects missing tunnel key, unauthorized REST, and unknown routes', async (t) => {
  assert.throws(() => gateway({ secret: 'short' }));
  const send = await start(t);
  assert.equal((await send('/healthz')).status, 403);
  assert.equal((await send('/healthz', { headers: access })).status, 204);
  assert.equal((await send('/rest/v1/public', { headers: access })).status, 401);
  assert.equal((await send('/rest/v1//other', { headers: access })).status, 404);
  assert.equal((await send('/api/seace/preview-worker', { headers: access })).status, 404);
});

test('passkey flow keeps origin, challenge cookies and response cookies', async (t) => {
  const send = await start(t, {
    auth: {
      handler: async (r) =>
        Response.json(
          [r.url, r.headers.get('cookie'), r.headers.get('x-edicius-gateway'), await r.text()],
          {
            headers: [
              ['set-cookie', 'a=1'],
              ['set-cookie', 'b=2'],
            ],
          },
        ),
    },
  });
  const response = await send('/api/auth/passkey/verify-authentication', {
    method: 'POST',
    body: '{}',
    headers: { ...access, cookie: 'a=0' },
  });
  assert.deepEqual(await response.json(), [
    'https://edicius-hq-web.vercel.app/api/auth/passkey/verify-authentication',
    'a=0',
    null,
    '{}',
  ]);
  assert.deepEqual(response.headers.getSetCookie(), ['a=1', 'b=2']);
});

test('RPC preserves filters and bearer, strips tunnel key and cookies', async (t) => {
  const send = await start(t, {
    fetcher: async (url, opts) =>
      Response.json([
        url,
        opts.headers.get('authorization'),
        opts.headers.get('cookie'),
        opts.headers.get('x-edicius-gateway'),
        await new Response(opts.body).text(),
      ]),
  });
  const result = await send('/rest/v1/rpc/report?x=eq.3', {
    method: 'POST',
    body: '{}',
    headers: { ...access, cookie: 'private', authorization: 'Bearer example' },
  });
  assert.deepEqual(await result.json(), [
    'http://127.0.0.1:3301/rpc/report?x=eq.3',
    'Bearer example',
    null,
    null,
    '{}',
  ]);
});

test('SEACE record requires matching owner and valid record before query', async (t) => {
  const calls = [];
  const send = await start(t, {
    auth: { api: { getSession: async () => ({ user: { id: 'one' } }) } },
    pool: {
      query: async (_, args) => {
        calls.push(args);
        return { rows: [] };
      },
    },
  });
  const lookup = (owner, kind) =>
    send('/internal/seace-record', {
      method: 'POST',
      headers: access,
      body: JSON.stringify({ owner, kind, key: 'a' }),
    });
  assert.equal((await lookup('two', 'contracts')).status, 403);
  assert.equal((await lookup('one', 'unknown')).status, 400);
  assert.deepEqual(await (await lookup('one', 'contracts')).json(), { payload: null });
  assert.deepEqual(calls, [['one', 'contracts', 'a']]);
});
