import { parseArgs } from 'node:util';
import { clean, dashboard } from './live.mjs';
import { setTimeout as wait } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { probe, readReports } from './sources.mjs';

const pages = JSON.parse(
  readFileSync(new URL('../../apps/web/src/app/router/pages.json', import.meta.url), 'utf8'),
);
const modules = [...new Set(pages.map((page) => page.split('/')[0]))];
export const help = `Edicius HQ    npm run -s hq -- <command> [page] [options]

  pages                 List app routes (offline)
  metrics [page]        Read the latest stored data for one or all modules
  <page>                Shortcut for metrics <page>
  collectors            Latest collector runs, failures and heartbeats
  usage [page]          Visits, visible views, errors and browser timings
  probe [page]          Check HTTP delivery of the app shell
  live [page]           Watch data, usage, collectors and HTTP together

  ${modules.join('  ')}
  seace/recent  seace/all-open  seace/closed  seace/published

  --pi HOST             Use the configured Pi SSH alias instead of DATABASE_URL
  --origin URL          HTTP probe origin (defaults to production)
  --minutes N           Usage window in minutes (default 60, max 10080)
  --region NAME         SEACE region (default Arequipa)
  --year YYYY           SEACE year (default current year in Lima)
  --symbol SYMBOL       Select an Investing ticker
  --pair LIM-AQP        Select a watched Airfare pair
  --watch, -w           Repeat until Ctrl+C
  --interval N          Target seconds between starts (live 2, other watches 30, minimum 1)
  --http-interval N     Minimum seconds between live HTTP probes (default 15)
  --count N             Stop after N snapshots (implies watch)
  --json                One JSON object per snapshot
  --help, -h            Show this help`;

function integer(value, min, max, name) {
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max)
    throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
  return n;
}

export function options(argv, env) {
  const { values: v, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...Object.fromEntries(
        [
          'interval',
          'http-interval',
          'count',
          'region',
          'year',
          'symbol',
          'pair',
          'origin',
          'minutes',
          'pi',
        ].map((k) => [k, { type: 'string' }]),
      ),
      help: { type: 'boolean', short: 'h' },
      watch: { type: 'boolean', short: 'w' },
      json: { type: 'boolean' },
    },
  });
  if (v.help || !positionals.length || positionals[0] === 'help') return null;
  let [command, page] = positionals;
  const supported = ['metrics', 'usage', 'collectors', 'pages', 'probe', 'live'];
  if (!supported.includes(command)) {
    if (page) throw new Error('Expected one page.');
    page = command;
    command = 'metrics';
  }
  page = page?.replace(/^\//, '');
  const selected = pages.filter((path) => !page || path === page || path.startsWith(page + '/'));
  if (
    !selected.length ||
    positionals.length > 2 ||
    (page && ['collectors', 'pages'].includes(command))
  )
    throw new Error('Unknown command or page. Run hq pages.');
  const names = page ? [page.split('/')[0]] : modules;
  const origin = v.origin ?? env.HQ_ORIGIN ?? 'https://edicius-hq-web.vercel.app';
  const url = URL.parse(origin);
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error('Expected an HTTP(S) origin without a path or credentials.');
  const pair = v.pair?.toUpperCase();
  const symbol = v.symbol?.trim().toUpperCase();
  if (pair !== undefined && !/^[A-Z]{3}-[A-Z]{3}$/.test(pair))
    throw new Error('Expected --pair LIM-AQP.');
  if (v.symbol !== undefined && !/^[A-Z0-9.^=:/_-]{1,32}$/.test(symbol))
    throw new Error('Invalid symbol.');
  if (v.region !== undefined && (!v.region.trim() || v.region.length > 80))
    throw new Error('Invalid region.');
  if (v.pi !== undefined && !v.pi) throw new Error('Missing SSH alias.');
  if (command !== 'live' && v['http-interval'] !== undefined)
    throw new Error('--http-interval requires live.');
  const useProfile =
    env.HQ_PI_HOST && (!v.pi || v.pi === env.HQ_PI_HOST || v.pi === env.HQ_PI_SSH_ALIAS);
  for (const [flag, module] of [
    ['region', 'seace'],
    ['year', 'seace'],
    ['symbol', 'investing'],
    ['pair', 'airfare'],
  ]) {
    if (
      v[flag] !== undefined &&
      (!names.includes(module) || !['metrics', 'live'].includes(command))
    )
      throw new Error('--' + flag + ' requires ' + module + ' data.');
  }
  return {
    command,
    names,
    pages: selected,
    origin: url.origin,
    json: v.json,
    host: useProfile ? env.HQ_PI_HOST : v.pi,
    sshAlias: useProfile ? env.HQ_PI_SSH_ALIAS : undefined,
    hostKeyAlias: useProfile ? env.HQ_PI_HOST_KEY_ALIAS : undefined,
    url: env.HQ_DATABASE_URL || env.DATABASE_URL,
    owner: useProfile ? env.HQ_PI_OWNER_ID || env.EDICIUS_OWNER_ID : env.EDICIUS_OWNER_ID,
    interval: integer(v.interval ?? (command === 'live' ? '2' : '30'), 1, 86400, 'interval'),
    httpInterval: integer(v['http-interval'] ?? '15', 1, 86400, 'http-interval'),
    count:
      v.count !== undefined
        ? integer(v.count, 1, 100000, 'count')
        : v.watch || command === 'live'
          ? Infinity
          : 1,
    filters: {
      symbol,
      pair,
      region: v.region,
      year: v.year === undefined ? undefined : integer(v.year, 2024, 2100, 'year'),
      minutes: integer(v.minutes ?? '60', 1, 10080, 'minutes'),
      pages: selected,
      page: page?.startsWith('seace/') ? page : undefined,
    },
  };
}

async function refreshHttp({ origin, pages, monitor, httpInterval }, started) {
  if (!monitor) return { started, results: await probe(origin, pages) };
  const due = !monitor.http || started - monitor.http.started >= httpInterval * 1000;
  if (due && !monitor.pending) {
    monitor.pending = probe(origin, pages).then((results) => {
      monitor.http = { started, results };
      monitor.pending = undefined;
    });
  }
  // Seed the first frame and include outstanding checks in the final exit status.
  if (!monitor.http || monitor.last) await monitor.pending;
  return monitor.http;
}

export async function snapshot(config) {
  const { command, names, pages, origin, filters, host } = config;
  const started = performance.now();
  const inspect = command === 'probe' || command === 'live';
  const reports =
    command === 'metrics'
      ? names
      : command === 'live'
        ? [...names, 'collectors', 'usage']
        : ['usage', 'collectors'].includes(command)
          ? [command]
          : [];
  const [data, check] = await Promise.all([
    readReports(config, reports, filters),
    inspect ? refreshHttp(config, started) : undefined,
  ]);
  const http = config.monitor?.http ?? check;
  const results =
    command === 'pages'
      ? [{ name: 'pages', rows: pages.map((page) => ({ page: '/' + page, command: page })) }]
      : [...data, ...(http?.results ?? [])];
  const ok = results.every(
    (report) =>
      !report.error &&
      (command === 'live' || !report.unavailable) &&
      report.rows.every((row) => row.ok !== false),
  );
  return {
    at: new Date().toISOString(),
    elapsed_ms: Math.round(performance.now() - started),
    ok,
    source: reports.length ? (host ? 'pi' : 'direct') : undefined,
    origin: inspect ? origin : undefined,
    http_age_ms: http ? Math.round(performance.now() - http.started) : undefined,
    http_pending: http ? Boolean(config.monitor?.pending) : undefined,
    minutes: reports.includes('usage') ? filters.minutes : undefined,
    results,
  };
}

function print(frame, json) {
  if (json) return console.log(JSON.stringify(frame));
  console.log(
    ['HQ', frame.at, frame.source, frame.origin, frame.elapsed_ms + ' ms']
      .filter(Boolean)
      .join('   '),
  );
  if (frame.minutes && frame.origin) return console.log(dashboard(frame, process.stdout.columns));
  for (const { name, rows, error, unavailable } of frame.results) {
    console.log(
      '\n' + name.toUpperCase() + (name === 'usage' ? '   last ' + frame.minutes + ' min' : ''),
    );
    if (error || !rows.length) console.log(error ?? unavailable ?? 'No matching data.');
    else
      console.table(
        rows.map((row) =>
          Object.fromEntries(
            Object.entries(row).map(([key, value]) => [
              key,
              typeof value === 'string'
                ? clean(value)
                : value && typeof value === 'object'
                  ? clean(JSON.stringify(value))
                  : value,
            ]),
          ),
        ),
      );
  }
}

export async function watch(config, read = snapshot, write = print, signal, sleep = wait) {
  let ok = true;
  const sessions = new Map();
  if (config.command === 'live') config = { ...config, monitor: { cache: new Map() } };
  if (config.host && config.count > 1 && config.interval < 30) config = { ...config, sessions };
  try {
    for (let n = 0; n < config.count && !signal?.aborted; n++) {
      const started = performance.now();
      if (config.monitor) config.monitor.last = n + 1 === config.count;
      const frame = await read(config);
      ok = ok && frame.ok;
      if (process.stdout.isTTY && !config.json && config.count > 1) console.clear();
      write(frame, config.json);
      const remaining = config.interval * 1000 - (performance.now() - started);
      if (remaining > 0 && n + 1 < config.count && !signal?.aborted)
        await sleep(remaining, undefined, { signal });
    }
    return ok ? 0 : 1;
  } finally {
    for (const session of sessions.values()) session.close();
  }
}
