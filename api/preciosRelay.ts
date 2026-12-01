import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';

let pool: Pool | undefined;

function relayDatabase(): Pool {
  if (!process.env.DATABASE_URL) throw new Error('Missing server database configuration');
  pool ??= new Pool({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 4000,
    idleTimeoutMillis: 10000,
    max: 3,
  });
  return pool;
}

const resultColumns = `status, body, claimed_at IS NOT NULL AS claimed,
  round(extract(epoch FROM (claimed_at - (expires_at - interval '28 seconds'))) * 1000)::int AS queue_ms`;

export async function requestPrecios(
  path: string,
  id = randomUUID(),
  authMs = 0,
): Promise<Response> {
  const started = performance.now();
  let stage = 'connect';
  let outcome = 'error';
  let status = 503;
  let polls = 0;
  let queued = false;
  const timings: Record<string, number> = { auth_ms: authMs };
  const db = relayDatabase();
  try {
    const client = await db.connect();
    timings.connect_ms = Math.round(performance.now() - started);
    try {
      stage = 'begin';
      await client.query('BEGIN');
      stage = 'lock';
      const lockStart = performance.now();
      await client.query("SELECT pg_advisory_xact_lock(hashtext('precios_relay.requests'))");
      timings.lock_ms = Math.round(performance.now() - lockStart);
      stage = 'enqueue';
      const enqueueStart = performance.now();
      await client.query(
        'DELETE FROM precios_relay.requests WHERE expires_at <= clock_timestamp()',
      );
      const added = await client.query(
        `INSERT INTO precios_relay.requests(id,path,expires_at)
         SELECT $1,$2,clock_timestamp() + interval '28 seconds'
         WHERE (SELECT count(*) FROM precios_relay.requests) < 32`,
        [id, path],
      );
      if (added.rowCount) await client.query("SELECT pg_notify('precios_hq_requests', '')");
      await client.query('COMMIT');
      timings.enqueue_ms = Math.round(performance.now() - enqueueStart);
      if (!added.rowCount) {
        outcome = 'queue_full';
        return new Response('Price catalog busy', { status });
      }
      queued = true;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    const waitStart = performance.now();
    const deadline = Date.now() + 26000;
    let row;
    let readStart = waitStart;
    stage = 'poll';
    while (Date.now() < deadline) {
      polls++;
      readStart = performance.now();
      const result = await db.query(
        `DELETE FROM precios_relay.requests WHERE id = $1 AND status IS NOT NULL RETURNING ${resultColumns}`,
        [id],
      );
      if (result.rowCount) {
        row = result.rows[0];
        break;
      }
      await delay(250);
    }
    if (!row) {
      // A completion can commit during the last sleep. Read it atomically with expiry cleanup.
      stage = 'deadline';
      readStart = performance.now();
      const result = await db.query(
        `DELETE FROM precios_relay.requests WHERE id = $1 RETURNING ${resultColumns}`,
        [id],
      );
      row = result.rows[0];
    }
    timings.read_ms = Math.round(performance.now() - readStart);
    queued = false;
    timings.wait_ms = Math.round(performance.now() - waitStart);
    if (row?.queue_ms != null) timings.queue_ms = row.queue_ms;
    if (row?.status != null) {
      status = row.status;
      outcome = 'worker_response';
      return new Response(row.body, {
        status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
      });
    }
    status = 504;
    outcome = !row ? 'row_missing' : row.claimed ? 'claimed_unfinished' : 'unclaimed';
    return new Response('Price catalog timed out', { status });
  } finally {
    try {
      if (queued) await db.query('DELETE FROM precios_relay.requests WHERE id = $1', [id]);
    } finally {
      // The caller has allowlisted the path. Remove search parameters and offer identifiers.
      console.info(
        JSON.stringify({
          event: 'precios_relay',
          id,
          route: path.split('?', 1)[0].replace(/^\/api\/offer\/\d+/, '/api/offer/:id'),
          stage,
          outcome,
          status,
          polls,
          ...timings,
          relay_ms: Math.round(performance.now() - started),
        }),
      );
    }
  }
}
