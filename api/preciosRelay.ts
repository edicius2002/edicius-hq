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

export async function requestPrecios(path: string): Promise<Response> {
  const id = randomUUID();
  const db = relayDatabase();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('precios_relay.requests'))");
    await client.query('DELETE FROM precios_relay.requests WHERE expires_at <= now()');
    const added = await client.query(
      `INSERT INTO precios_relay.requests(id,path,expires_at)
       SELECT $1,$2,now() + interval '28 seconds'
       WHERE (SELECT count(*) FROM precios_relay.requests) < 32`,
      [id, path],
    );
    if (added.rowCount) await client.query("SELECT pg_notify('precios_hq_requests', '')");
    await client.query('COMMIT');
    if (!added.rowCount) return new Response('Price catalog busy', { status: 503 });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  const deadline = Date.now() + 26000;
  try {
    while (Date.now() < deadline) {
      const { rows } = await db.query(
        'SELECT status, body FROM precios_relay.requests WHERE id = $1 AND status IS NOT NULL',
        [id],
      );
      if (rows.length) {
        return new Response(rows[0].body, {
          status: rows[0].status,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
        });
      }
      await delay(250);
    }
    return new Response('Price catalog timed out', { status: 504 });
  } finally {
    await db.query('DELETE FROM precios_relay.requests WHERE id = $1', [id]);
  }
}
