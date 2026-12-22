import { gateway } from './gateway.mjs';
import { getAuth } from './dist/api/auth.js';
import { Pool } from 'pg';
import { GET as market } from './dist/api/market/live.js';
import { GET as precios } from './dist/api/precios.js';
import { GET as document } from './dist/api/seace/document.js';

const db = new URL(process.env.DATABASE_URL);
if (
  process.env.PI_GATEWAY_ORIGIN ||
  process.env.VITE_PI_GATEWAY_ENABLED ||
  !['localhost', '127.0.0.1', '[::1]'].includes(db.hostname) ||
  db.searchParams.has('host') ||
  db.searchParams.has('hostaddr')
)
  throw new Error('Gateway requires a local PostgreSQL database and no upstream gateway');

gateway({
  secret: process.env.PI_GATEWAY_SECRET,
  auth: getAuth(),
  pool: new Pool({ connectionString: db.href, max: 2, connectionTimeoutMillis: 4000 }),
  routes: new Map([
    ['/api/market/live', market],
    ['/api/precios', precios],
    ['/api/seace/document', document],
  ]),
}).listen(8787, '127.0.0.1');
