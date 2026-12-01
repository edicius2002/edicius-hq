import assert from 'node:assert/strict';
import test from 'node:test';
import { GET, readPrecios } from './precios.ts';

function request(path) {
  return new Request('https://hq.test/api/precios?' + new URLSearchParams({ path }));
}

const noRelay = () => assert.fail('unexpected relay request');

test('unauthenticated GET cannot open the frame or queue a read', async () => {
  for (const path of [
    '/',
    '/api/stores',
    '/api/hq-ui/index.html',
    '/api/hq-ui/app.css',
    '/api/hq-ui/app.js',
  ]) {
    const response = await GET(request(path));
    assert.equal(response.status, 401);
    assert.match(response.headers.get('Cache-Control'), /no-store/);
  }
  const post = await GET(new Request(request('/api/stores'), { method: 'POST' }));
  assert.equal(post.status, 405);
});

test('authenticated interface assets are fetched from the Pi with fixed MIME and private headers', async () => {
  for (const [path, target, type] of [
    ['/', '/api/hq-ui/index.html', 'text/html'],
    ['/api/hq-ui/index.html', '/api/hq-ui/index.html', 'text/html'],
    ['/api/hq-ui/app.js', '/api/hq-ui/app.js', 'text/javascript'],
    ['/api/hq-ui/app.css', '/api/hq-ui/app.css', 'text/css'],
  ]) {
    const response = await readPrecios(request(path), async (actual) => {
      assert.equal(actual, target);
      return Response.json({ content: 'private interface fixture' });
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'private interface fixture');
    assert.equal(response.headers.get('Content-Type'), type + '; charset=utf-8');
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
    assert.match(response.headers.get('Content-Security-Policy'), /frame-ancestors 'self'/);
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  }
});

test('missing or invalid assets return JSON errors', async () => {
  for (const [payload, status, expected] of [
    [{}, 200, 502],
    [{ content: false }, 200, 502],
    [{ detail: 'missing' }, 404, 404],
  ]) {
    const response = await readPrecios(request('/api/hq-ui/app.js'), async () =>
      Response.json(payload, { status }),
    );
    assert.equal(response.status, expected);
    assert.match(response.headers.get('Content-Type'), /^application\/json/);
  }
});

test('only known price read paths reach the worker', async () => {
  for (const path of [
    '/api/auth',
    '/api/hq-ui/other.js',
    '/api/hq-ui/app.js?other',
    '/api/hq-ui/../search',
    '//example.test/',
    '/api/../api/search',
    '/api/search/extra',
    '/api/offer/abc',
    '/api/search#section',
    '/api/offer/1/edit',
  ]) {
    assert.equal((await readPrecios(request(path), noRelay)).status, 400);
  }
  for (const path of [
    '/api/offer/12',
    '/api/offer/12/eventos',
    '/api/offers/puntos?ids=2&ids=3',
    '/api/search?q=pan%20dulce&store=wong',
  ]) {
    const response = await readPrecios(request(path), (actual) => {
      assert.equal(actual, path);
      return Promise.resolve(Response.json({ ok: true }));
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  }
});

test('relay paths fit the database limit of 4096 characters', async () => {
  const path = '/api/search?q='.padEnd(4096, 'x');
  const response = await readPrecios(request(path), (actual) => {
    assert.equal(actual, path);
    return Response.json({});
  });
  assert.equal(response.status, 200);
  assert.equal((await readPrecios(request(path + 'x'), noRelay)).status, 400);
});

test('worker timeout remains a private JSON error', async () => {
  const response = await readPrecios(request('/api/stores'), () =>
    Promise.resolve(new Response('timeout', { status: 504 })),
  );
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { error: 'Price service unavailable' });
});
