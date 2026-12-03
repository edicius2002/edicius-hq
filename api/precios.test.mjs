import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { requestPrecios } from './preciosRelay.ts';
import { GET, readPrecios, versionPreciosShell } from './precios.ts';

const assets = JSON.parse(
  await readFile(new URL('../apps/web/precios-assets.json', import.meta.url), 'utf8'),
);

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

test('the compatible shell keeps private bootstrap values and loads the two pinned CDN assets', () => {
  const template =
    '<link href="/api/precios?path=/api/hq-ui/app.css"><div hidden id="inicio-publicado" data-json=""></div><script data-relay="/api/precios" src="/api/precios?path=/api/hq-ui/app.js"></script>';
  const manifest = { ...assets, shellSha256: createHash('sha256').update(template).digest('hex') };
  for (const seed of ['', '{&quot;price&quot;:123,&quot;title&quot;:&quot;$&amp;&lt;&quot;}']) {
    const html = template.replace('data-json=""', () => `data-json="${seed}"`);
    const result = versionPreciosShell(html, manifest);
    assert.ok(result.includes(`data-json="${seed}"`));
    assert.ok(result.includes(`href="${assets.css}"`));
    assert.ok(result.includes(`data-relay="/api/precios" src="${assets.js}"`));
    assert.doesNotMatch(result, /path=\/api\/hq-ui/);
    const changed = '<main></main>' + html;
    assert.equal(versionPreciosShell(changed, manifest), changed);
  }
});

test('each public asset URL identifies its actual deployed bytes', async () => {
  for (const ext of ['css', 'js']) {
    const bytes = await readFile(new URL('../apps/web/public' + assets[ext], import.meta.url));
    const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 20);
    assert.equal(assets[ext], `/precios-assets/app.${digest}.${ext}`);
    assert.doesNotMatch(bytes.toString(), /sourceMappingURL/);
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

test('the last database read delivers a completed response and attributes deadlines without private data', async (t) => {
  const id = randomUUID();
  const logs = [];
  const now = Date.now();
  let finished = false;
  let returnedRows;
  t.mock.method(Date, 'now', () => now + (finished ? 26001 : 0));
  t.mock.method(console, 'info', (entry) => logs.push(JSON.parse(entry)));
  t.mock.method(Pool.prototype, 'connect', async () => ({
    async query(sql) {
      if (sql.includes('INSERT')) {
        assert.match(sql, /clock_timestamp\(\) \+ interval '28 seconds'/);
        return { rowCount: 1 };
      }
    },
    release() {},
  }));
  t.mock.method(Pool.prototype, 'query', async (sql, params) => {
    assert.deepEqual(params, [id]);
    if (sql.includes('status IS NOT NULL')) {
      finished = true;
      return { rowCount: 0, rows: [] };
    }
    assert.match(sql, /RETURNING/);
    return { rowCount: returnedRows.length, rows: returnedRows };
  });
  const original = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgres://localhost/unused';
  try {
    for (const [rows, status, outcome] of [
      [[{ status: 200, body: '{"price":13}', queue_ms: 2 }], 200, 'worker_response'],
      [[{ status: 504, body: '{"error":"catalog timed out"}' }], 504, 'worker_response'],
      [[{ status: null, claimed: true }], 504, 'claimed_unfinished'],
      [[{ status: null, claimed: false }], 504, 'unclaimed'],
      [[], 504, 'row_missing'],
    ]) {
      returnedRows = rows;
      finished = false;
      const result = await requestPrecios('/api/offer/123/eventos?q=secret', id, 14);
      assert.equal(result.status, status);
      if (status === 200) assert.deepEqual(await result.json(), { price: 13 });
      assert.equal(logs.length, 1);
      const trace = logs.pop();
      assert.equal(trace.id, id);
      assert.equal(trace.stage, 'deadline');
      assert.equal(trace.outcome, outcome);
      assert.equal(trace.status, status);
      assert.equal(trace.auth_ms, 14);
      assert.equal(trace.queue_ms, rows[0]?.queue_ms);
      assert.ok(trace.read_ms >= 0);
      assert.equal(trace.route, '/api/offer/:id/eventos');
      assert.doesNotMatch(JSON.stringify(trace), /offer.123|secret|price":13|catalog timed out/);
    }
  } finally {
    if (original === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = original;
  }
});
