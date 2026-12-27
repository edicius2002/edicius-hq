import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { options, snapshot, watch } from './cli.mjs';
import { failure, piInput, sshTarget } from './sources.mjs';
import { reports } from './reports.mjs';
import { dashboard } from './live.mjs';

test('Tailscale uses the trusted Pi identity only for the configured destination', () => {
  const env = {
    HQ_PI_HOST: 'edicius-hq',
    HQ_PI_SSH_ALIAS: 'bodas',
    HQ_PI_HOST_KEY_ALIAS: 'bodas.local',
    HQ_PI_OWNER_ID: 'pi-owner',
    EDICIUS_OWNER_ID: 'local-owner',
  };
  assert.equal(options(['live'], env).owner, 'pi-owner');
  assert.equal(options(['live', '--pi', 'another'], env).owner, 'local-owner');
  for (const args of [[], ['--pi', 'edicius-hq'], ['--pi', 'bodas']]) {
    assert.deepEqual(sshTarget(options(['live', ...args], env)), [
      '-o',
      'HostName=edicius-hq',
      '-o',
      'HostKeyAlias=bodas.local',
      'bodas',
    ]);
  }
  assert.deepEqual(sshTarget(options(['live', '--pi', 'another'], env)), ['another']);
  assert.throws(() => sshTarget(options(['live'], { ...env, HQ_PI_SSH_ALIAS: '-oBadOption' })));
});

test('every concrete React route has a CLI report and is accepted by the optional migration', async () => {
  const source = readFileSync(
    new URL('../../apps/web/src/app/router/routes.tsx', import.meta.url),
    'utf8',
  );
  const routes = Array.from(
    source.matchAll(/path: '([^'*]+)', element: <\w+Page /g),
    (match) => match[1],
  );
  const migration = readFileSync(
    new URL('../../neon/migrations/20261226_hq_page_views.sql', import.meta.url),
    'utf8',
  );
  const { results } = await snapshot(options(['pages'], {}));
  assert.deepEqual(
    results[0].rows.map((r) => r.command),
    routes,
  );
  for (const route of routes) {
    assert.ok(migration.includes("'" + route + "'"));
    const [module] = options([route], {}).names;
    assert.ok(module === 'precios-pe' || Object.hasOwn(reports, module));
  }
});

test('filters and short commands select the intended scopes', () => {
  assert.equal(options(['investing', '--symbol', 'aapl'], {}).filters.symbol, 'AAPL');
  assert.equal(options(['metrics', '/airfare', '--pair', 'lim-aqp'], {}).filters.pair, 'LIM-AQP');
  assert.equal(options(['seace/recent', '--year', '2026'], {}).filters.page, 'seace/recent');
  assert.equal(options(['usage', 'seace'], {}).pages.length, 4);
  assert.equal(options(['live'], {}).count, Infinity);
  assert.equal(options(['live'], {}).interval, 2);
  assert.equal(options(['metrics', '--watch'], {}).interval, 30);
  assert.equal(options(['live', '--count', '1'], {}).count, 1);
  for (const argv of [
    ['invalid'],
    ['finance', '--pair', 'LIM-AQP'],
    ['live', '--interval', '0'],
    ['probe', '--origin', 'https://a:b@test.example'],
    ['metrics', '--count', '-1'],
    ['seace', '--year', 'no'],
  ])
    assert.throws(() => options(argv, {}));
});

test('one failed sample keeps the exit status and subsequent samples still run in order', async () => {
  let n = 0;
  const seen = [];
  const status = await watch(
    { count: 2, interval: 0, json: true },
    async () => ({ ok: ++n > 1, n }),
    (f) => seen.push(f.n),
  );
  assert.deepEqual(seen, [1, 2]);
  assert.equal(status, 1);
});

test('one second polling includes read time and never queues overdue snapshots', async (t) => {
  const config = options(['live', '--interval', '1', '--count', '3', '--json'], {});
  assert.equal(config.interval, 1);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const starts = [];
  const sleep = async (ms) => {
    now += ms;
  };
  await watch(
    config,
    async () => {
      starts.push(now);
      now += starts.length === 1 ? 600 : 1400;
      return { ok: true };
    },
    () => {},
    undefined,
    sleep,
  );
  assert.deepEqual(starts, [0, 1000, 2400]);
});

test('fast Pi watches reuse sessions and close them when the monitor stops', async () => {
  const config = options(['live', '--pi', 'test', '--count', '2', '--json'], {});
  let reads = 0;
  let closed = 0;
  await watch(
    config,
    async ({ sessions }) => {
      if (!sessions.has('database')) sessions.set('database', { close: () => closed++ });
      reads++;
      return { ok: true };
    },
    () => {},
    undefined,
    async () => {},
  );
  assert.equal(reads, 2);
  assert.equal(closed, 1);
});

test('probe reports HTTP failures and network errors per route, never forwarding credentials', async (t) => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers, undefined);
    if (url.pathname.endsWith('closed')) throw new Error('secret');
    return new Response('html', {
      status: url.pathname.endsWith('recent') ? 503 : 200,
      headers: { 'Content-Type': 'text/html' },
    });
  });
  const config = options(['probe', 'seace'], {
    DATABASE_URL: 'secret',
    EDICIUS_OWNER_ID: 'secret',
  });
  const frame = await snapshot(config);
  assert.equal(frame.ok, false);
  assert.deepEqual(
    frame.results[0].rows.map((r) => r.ok),
    [false, true, false, true],
  );
  assert.ok(!JSON.stringify(frame).includes('secret'));
});

test('a missing owner stops private reads and preserves the independent prices report', async (t) => {
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ ofertas: 7, lecturas: 20, ultima_lectura: null }),
  );
  const frame = await snapshot(options(['metrics'], { DATABASE_URL: 'secret' }));
  assert.equal(frame.ok, false);
  assert.match(frame.results[0].error, /EDICIUS_OWNER_ID/);
  assert.equal(frame.results.at(-1).rows[0].offers, 7);
  assert.ok(!JSON.stringify(frame).includes('secret'));
  assert.match(failure({ code: '53000', message: 'secret' }), /quota/);
});

test('Pi input contains static read-only reports and no filter syntax', () => {
  const id = '11111111-1111-1111-1111-111111111111';
  const sql = piInput(id, ['seace'], { region: "x'; select evil() --" });
  assert.match(sql, /read only/i);
  assert.doesNotMatch(sql, /evil/);
  assert.throws(() => piInput('bad', ['finance'], {}));
  assert.throws(() => piInput(id, ['unknown'], {}));
});

test('live reuses web probes independently of data reads, and shows their age', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let probes = 0,
    prices = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('127.0.0.1:8086')) {
      prices++;
      return Response.json({ ofertas: 7, lecturas: 20 });
    }
    probes++;
    return new Response('html', { headers: { 'Content-Type': 'text/html' } });
  });
  const frames = [];
  const config = options(
    ['live', 'precios-pe', '--interval', '1', '--http-interval', '3', '--count', '4', '--json'],
    {},
  );
  await watch(
    config,
    snapshot,
    (f) => frames.push(f.http_age_ms),
    undefined,
    async (ms) => {
      now += ms;
    },
  );
  assert.deepEqual(frames, [0, 1000, 2000, 0]);
  assert.equal(probes, 2);
  assert.equal(prices, 4);
});

test('slow background HTTP checks never overlap or stall intermediate samples', async (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  let probes = 0;
  const gate = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('127.0.0.1:8086')) return Response.json({ ofertas: 7, lecturas: 20 });
    if (++probes > 1) await gate.promise;
    return new Response('html', {
      status: probes === 1 ? 200 : 503,
      headers: { 'Content-Type': 'text/html' },
    });
  });
  const config = options(
    ['live', 'precios-pe', '--interval', '1', '--http-interval', '1', '--count', '4', '--json'],
    {},
  );
  const frames = [];
  const status = await watch(
    config,
    snapshot,
    (f) => {
      frames.push([f.http_age_ms, f.http_pending, f.results.at(-1).rows[0].status]);
      if (frames.length === 3) gate.resolve();
    },
    undefined,
    async (ms) => {
      now += ms;
    },
  );
  assert.deepEqual(frames.slice(0, 3), [
    [0, false, 200],
    [1000, true, 200],
    [2000, true, 200],
  ]);
  assert.equal(frames[3][2], 503);
  assert.equal(probes, 2);
  assert.equal(status, 1);
});

test('Pi cache expires even when the write counters have not advanced', () => {
  const id = '11111111-1111-1111-1111-111111111111';
  const cache = new Map([['seace', { version: '432', at: performance.now() }]]);
  assert.match(piInput(id, ['seace'], {}, cache), /version<>432/);
  cache.get('seace').at -= 5100;
  assert.match(piInput(id, ['seace'], {}, cache), /version<>-1/);
});

test('live flags old observations, independent of the effective date of the rate', () => {
  const output = dashboard({
    at: '2026-12-26T15:00:00Z',
    http_age_ms: 0,
    results: [
      { name: 'probe', rows: [{ page: 'dashboard', ok: true, status: 200 }] },
      { name: 'collectors', rows: [] },
      { name: 'usage', unavailable: 'off' },
      {
        name: 'seace',
        rows: [
          { source_sync: { processes: '2026-12-08T01:12:10Z', notices: '2026-12-26T14:00:00Z' } },
        ],
      },
      {
        name: 'dashboard',
        rows: [
          { source: 'older', observed_at: '2026-12-25T14:59:59Z' },
          { source: 'current', observed_at: '2026-12-26T14:00:00Z', effective_at: '2026-12-01' },
        ],
      },
    ],
  });
  assert.match(output, /FX observed over 24h ago +older$/m);
  assert.match(output, /SEACE processes +last complete sync 2026-12-08/);
  assert.doesNotMatch(output, /SEACE notices/);
  assert.doesNotMatch(output, /current/);
});

test('live keeps HTTP timings visible when the private sources are offline', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('shell', { headers: { 'Content-Type': 'text/html' } }),
  );
  const frame = await snapshot(options(['live', 'finance', '--count', '1'], {}));
  assert.equal(frame.ok, false);
  const output = dashboard(frame);
  assert.match(output, /finance +200/);
  assert.equal(output.match(/EDICIUS_OWNER_ID/g).length, 1);
  assert.match(output, /Unavailable/);
});
