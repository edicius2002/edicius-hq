import { spawn } from 'node:child_process';
import pg from 'pg';
import { reports } from './reports.mjs';

const ownerCheck = `select exists(select 1 from public.edicius_owners where owner_id=$1) as allowed,
   to_regclass('public.hq_page_views') is not null as has_usage`;
const noUsage = {
  name: 'usage',
  rows: [],
  unavailable: 'Browser metrics not installed. See docs/hq-cli.adoc.',
};
const start =
  "begin isolation level repeatable read read only; set local statement_timeout='8s'; set local timezone='UTC';";
const catalog = 'http://127.0.0.1:8086/api/resumen';

export function failure(error) {
  const code = error?.code;
  if (code === '53000') return 'Database quota or resource limit exceeded (53000).';
  if (code === '42P01') return 'Missing table (42P01). Check the database migrations.';
  if (code === '42501') return 'Database permission denied (42501).';
  if (code === '57014') return 'Query timed out (57014).';
  return 'Read failed' + (/^[A-Z0-9_]{3,24}$/.test(code) ? ' (' + code + ')' : '') + '.';
}

function result(name, rows) {
  return { name, rows };
}

function failed(names, error) {
  return names.map((name) => ({ name, error }));
}

function query(name) {
  return `select coalesce(jsonb_agg(r),'[]') as rows from (${reports[name]}) r where $2::jsonb is not null`;
}

async function postgres(url, owner, names, filters) {
  const uri = new URL(url);
  if (uri.searchParams.get('sslmode') === 'require') uri.searchParams.set('sslmode', 'verify-full');
  const client = new pg.Client({
    connectionString: uri.href,
    connectionTimeoutMillis: 8000,
    query_timeout: 12000,
    application_name: 'edicius-hq-cli',
  });
  // A dropped idle connection must not surface the raw driver error or credentials.
  client.on('error', () => {});
  try {
    await client.connect();
    await client.query(start);
    const access = (await client.query(ownerCheck, [owner])).rows[0];
    if (!access?.allowed) return failed(names, 'Configured owner is not registered.');
    const results = [];
    for (const name of names) {
      if (name === 'usage' && !access.has_usage) {
        results.push(noUsage);
        continue;
      }
      await client.query('savepoint report');
      try {
        const { rows } = await client.query(query(name), [owner, filters]);
        results.push(result(name, rows[0].rows));
      } catch (error) {
        await client.query('rollback to report');
        results.push(...failed([name], failure(error)));
      }
    }
    return results;
  } finally {
    await client.end(); // Closing the connection rolls back the read-only transaction.
  }
}

const endMarker = 'HQ_SAMPLE_END';
// Use the same socket and binaries as ops/pi/local/backup.sh. Only accept the database
// explicitly pinned to the user's HQ backup service. Never guess among staging databases.
// Buffer psql output through the end marker so small rows share one SSH write.
const piDatabase = `set -eu
base="$HOME/.local/share/edicius-hq"
db=$(awk '/^ExecStart=.*edicius-hq\\/app\\/ops\\/pi\\/local\\/backup.sh / {print $NF}' "$HOME/.config/systemd/user/edicius-hq-backup.service")
printf '%s' "$db" | grep -Eq '^edicius_stage_[0-9a-f]{12}$' || exit 2
export LD_LIBRARY_PATH="$base/pgsql/usr/lib/aarch64-linux-gnu"
"$base/pgsql/usr/lib/postgresql/18/bin/psql" -h "$base/run" -p 5433 -d "$db" -XqAtw |
python3 -I -c '
import sys
lines = []
for line in sys.stdin.buffer:
    lines.append(line)
    if line == b"${endMarker}\\n":
        sys.stdout.buffer.write(b"".join(lines))
        sys.stdout.buffer.flush()
        lines.clear()
'`;

export function sshTarget({ host, sshAlias, hostKeyAlias }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:@[a-zA-Z0-9.-]+)?$/.test(host)) throw new Error();
  if (!sshAlias && !hostKeyAlias) return [host];
  const valid = (value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value);
  if (![host, sshAlias, hostKeyAlias].every(valid)) throw new Error('Invalid SSH profile.');
  return ['-o', 'HostName=' + host, '-o', 'HostKeyAlias=' + hostKeyAlias, sshAlias];
}

// Keep the two remote processes independent. Each line sent to the catalog
// requests one read. PostgreSQL receives a complete read-only transaction.
const piCatalog = `while read -r tick; do
  curl -fsS --max-time 8 ${catalog} </dev/null || true
  printf '\\n${endMarker}\\n'
done`;

function openSession(config, command) {
  const child = spawn(
    'ssh',
    [
      '-T',
      '-C',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ConnectTimeout=6',
      ...sshTarget(config),
      command,
    ],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true },
  );
  let pending;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    config.sessions?.delete(command);
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('SSH session interrupted.'));
      pending = undefined;
    }
    child.stdin.end();
    child.kill();
  }
  child.on('error', close);
  child.on('close', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (!pending) return;
    pending.output += chunk;
    if (pending.output.length > 2 * 1024 * 1024) return close();
    if (!pending.output.endsWith(endMarker + '\n')) return;
    clearTimeout(pending.timer);
    pending.resolve(pending.output.slice(0, -endMarker.length - 1));
    pending = undefined;
  });
  return {
    close,
    read(input) {
      if (pending || closed) throw new Error('SSH session not ready.');
      return new Promise((resolve, reject) => {
        pending = { resolve, reject, output: '', timer: setTimeout(close, 30000) };
        child.stdin.write(input);
      });
    },
  };
}

async function ssh(config, command, input) {
  const session = config.sessions?.get(command) ?? openSession(config, command);
  config.sessions?.set(command, session);
  try {
    return await session.read(input);
  } finally {
    if (!config.sessions) session.close();
  }
}

// Stats are a hint, not an authoritative version. Always re-read after five
// seconds for clock-driven changes (deadlines, midnight) and delayed stats.
const tracked = {
  finance: ['finance_documents'],
  greenlight: ['app_documents'],
  seace: ['seace_records', 'seace_sync_state', 'seace_exclusions'],
  airfare: ['app_documents', 'fare_month_projections', 'fare_flight_projections'],
  sentiment: ['sentiment_snapshots'],
};

function ifChanged(name, statement, cache) {
  if (!cache || !tracked[name]) return statement;
  const tables = tracked[name].map((t) => "'public." + t + "'::regclass");
  const last = cache.get(name);
  const key =
    last && performance.now() - last.at < 5000 && /^\d+$/.test(last.version) ? last.version : '-1';
  return String.raw`\set changed true
\unset version
select version, version<>${key} as changed
from (select sum(pg_stat_get_tuples_inserted(t)+pg_stat_get_tuples_updated(t)+pg_stat_get_tuples_deleted(t)) as version
      from unnest(array[${tables.join(',')}]) t) counters \gset
\if :changed
\echo version_${name} :version
${statement}
\else
\echo unchanged_${name}
\endif`;
}

// Send only the built-in queries. Filters travel as base64 data, never shell or psql syntax.
export function piInput(owner, names, filters, cache, prepared) {
  const data = Buffer.from(JSON.stringify(filters)).toString('base64');
  if (!isOwner(owner) || !names.every((name) => Object.hasOwn(reports, name))) throw new Error();
  return String.raw`\set ON_ERROR_STOP on
\set filter_data ${data}
${start}
${ownerCheck.replace('$1', "'" + owner + "'")} \gset
\if :allowed
\echo allowed
\set ON_ERROR_STOP off
\set ON_ERROR_ROLLBACK on
${names
  .map((name) => {
    const prepare = prepared?.has(name)
      ? ''
      : `prepare hq_${name}(uuid,jsonb) as
    select '${name}', rows from (${query(name)}) report;`;
    const statement = `${prepare}
    execute hq_${name}('${owner}',convert_from(decode(:'filter_data','base64'),'UTF8')::jsonb);`;
    return name === 'usage'
      ? String.raw`\if :has_usage
${statement}
\else
\echo usage_missing
\endif`
      : ifChanged(name, statement, cache);
  })
  .join('\n')}
\else
\echo denied
\endif
rollback;
${prepared ? '' : 'deallocate all;'}
`;
}

function isOwner(id) {
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
}

async function database(config, names, filters) {
  if (!names.length) return [];
  const { host, url, owner } = config;
  if (!isOwner(owner)) return failed(names, 'Set EDICIUS_OWNER_ID to the registered owner UUID.');
  if (!host && !url) return failed(names, 'Set HQ_DATABASE_URL, DATABASE_URL or --pi HOST.');
  try {
    if (!host) return await postgres(url, owner, names, filters);
    const cache = config.monitor?.cache;
    // A reconnected psql session always starts with a fresh set of statements.
    const prepared = config.sessions && (config.sessions.get(piDatabase)?.prepared ?? new Set());
    const at = performance.now();
    const output = await ssh(
      config,
      piDatabase,
      piInput(owner, names, filters, cache, prepared) + `select '${endMarker}';\n`,
    );
    const lines = output.split(/\r?\n/);
    if (lines.includes('denied')) return failed(names, 'Configured owner is not registered.');
    if (!lines.includes('allowed')) throw new Error();
    const session = config.sessions?.get(piDatabase);
    if (session) session.prepared = prepared;
    return names.map((name) => {
      if (name === 'usage' && lines.includes('usage_missing')) return noUsage;
      const last = cache?.get(name);
      if (last && lines.includes('unchanged_' + name))
        return { ...result(name, last.rows), cached_ms: Math.round(performance.now() - last.at) };
      const line = lines.find((line) => line.startsWith(name + '|'));
      cache?.delete(name);
      if (!line) {
        session?.close();
        return { name, error: 'Pi query failed. Check schema and permissions.' };
      }
      prepared?.add(name);
      const rows = JSON.parse(line.slice(name.length + 1));
      const version = lines.find((line) => line.startsWith('version_' + name + ' '))?.split(' ')[1];
      if (version) cache?.set(name, { version, rows, at });
      return result(name, rows);
    });
  } catch (error) {
    config.monitor?.cache?.clear();
    return failed(
      names,
      host ? 'Pi unavailable. Check SSH, the HQ backup unit and PostgreSQL.' : failure(error),
    );
  }
}

async function prices(config) {
  try {
    let summary;
    if (config.host) summary = JSON.parse(await ssh(config, piCatalog, 'read\n'));
    else {
      const response = await fetch(catalog, {
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error();
      summary = await response.json();
    }
    if (![summary.ofertas, summary.lecturas].every(Number.isSafeInteger)) throw new Error();
    return result('precios-pe', [
      { offers: summary.ofertas, reads: summary.lecturas, latest: summary.ultima_lectura ?? null },
    ]);
  } catch {
    return {
      name: 'precios-pe',
      error: 'Catalog unavailable on loopback port 8086. Use --pi HOST or an SSH tunnel.',
    };
  }
}

export async function readReports(config, names, filters) {
  const [db, price] = await Promise.all([
    database(
      config,
      names.filter((n) => n !== 'precios-pe'),
      filters,
    ),
    names.includes('precios-pe') ? prices(config) : null,
  ]);
  return price ? [...db, price] : db;
}

export async function probe(origin, pages) {
  // Keep up to six requests in flight without waiting for a whole batch.
  const rows = new Array(pages.length);
  const queue = pages.entries();
  async function worker() {
    for (const [index, page] of queue) {
      const start = performance.now();
      try {
        const response = await fetch(new URL('/' + page, origin), {
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
          cache: 'no-store',
        });
        const headers_ms = Math.round(performance.now() - start);
        const bytes = (await response.arrayBuffer()).byteLength;
        rows[index] = {
          page,
          status: response.status,
          headers_ms,
          total_ms: Math.round(performance.now() - start),
          bytes,
          ok:
            response.ok &&
            !!response.headers.get('content-type')?.includes('text/html') &&
            bytes > 0,
        };
      } catch {
        rows[index] = { page, ok: false, total_ms: Math.round(performance.now() - start) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(pages.length, 6) }, worker));
  return [result('probe', rows)];
}
