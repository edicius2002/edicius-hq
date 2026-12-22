import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const origin = 'https://edicius-hq-web.vercel.app';
const restHeaders = ['authorization', 'accept', 'content-type', 'prefer', 'range', 'range-unit'];
const trustedHeaders = [
  ...restHeaders,
  'cookie',
  'origin',
  'referer',
  'user-agent',
  'sec-fetch-site',
];

function pick(headers, keys) {
  const result = new Headers();
  for (const name of keys) {
    const value = headers.get(name);
    if (value !== null) result.set(name, value);
  }
  return result;
}

async function data(request, fetcher) {
  const url = new URL(request.url);
  const path = url.pathname.slice('/rest/v1'.length);
  if (!/^\/(?:rpc\/)?[a-zA-Z_][a-zA-Z_0-9]*$/.test(path))
    return new Response(null, { status: 404 });
  if (!/^Bearer \S+$/i.test(request.headers.get('authorization') ?? ''))
    return new Response(null, { status: 401 });
  // PostgREST verifies the JWT against Better Auth's JWKS and enforces RLS.
  return fetcher('http://127.0.0.1:3301' + path + url.search, {
    method: request.method,
    headers: pick(request.headers, restHeaders),
    body: request.body,
    duplex: 'half',
    redirect: 'error',
    signal: request.signal,
  });
}

async function seaceRecord(request, auth, pool) {
  if (request.method !== 'POST') return new Response(null, { status: 405 });
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session?.user?.id) return new Response(null, { status: 401 });
  const { owner, kind, key } = (await request.json().catch(() => null)) ?? {};
  if (owner !== session.user.id) return new Response(null, { status: 403 });
  if (
    !['notices', 'processes', 'contracts'].includes(kind) ||
    typeof key !== 'string' ||
    !key.length ||
    key.length > 4000
  )
    return new Response(null, { status: 400 });
  const result = await pool.query(
    'SELECT r.payload FROM public.seace_records r JOIN public.edicius_owners o ON o.owner_id=r.owner_id WHERE r.owner_id::text=$1 AND r.kind=$2 AND r.record_key=$3 LIMIT 1',
    [owner, kind, key],
  );
  return Response.json({ payload: result.rows[0]?.payload ?? null });
}

export function gateway({ secret, auth, routes, pool, fetcher = fetch }) {
  const key = Buffer.from(secret ?? '');
  if (key.length < 32) throw new Error('PI_GATEWAY_SECRET requires at least 32 bytes');
  return createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    res.setHeader('cache-control', 'private, no-store');
    try {
      const candidate = Buffer.from(req.headers['x-edicius-gateway'] ?? '');
      if (key.length !== candidate.length || !timingSafeEqual(key, candidate))
        return res.writeHead(403).end();
      if (!/^\/(?![/\\])/.test(req.url)) return res.writeHead(400).end();
      const url = new URL(origin + req.url);
      if (url.pathname === '/healthz' && req.method === 'GET') return res.writeHead(204).end();
      if (!['GET', 'POST', 'PATCH', 'DELETE', 'HEAD'].includes(req.method))
        return res.writeHead(405).end();
      const request = new Request(url, {
        method: req.method,
        headers: pick(new Headers(req.headers), trustedHeaders),
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : Readable.toWeb(req),
        duplex: 'half',
        signal: controller.signal,
      });
      let result;
      if (url.pathname.startsWith('/api/auth/')) result = await auth.handler(request);
      else if (url.pathname.startsWith('/rest/v1/')) result = await data(request, fetcher);
      else if (url.pathname === '/internal/seace-record')
        result = await seaceRecord(request, auth, pool);
      else {
        const route = routes.get(url.pathname);
        if (!route) return res.writeHead(404).end();
        if (req.method !== 'GET') return res.writeHead(405).end();
        result = await route(request);
      }
      for (const [name, value] of result.headers) {
        if (
          ![
            'connection',
            'transfer-encoding',
            'keep-alive',
            'content-length',
            'content-encoding',
            'set-cookie',
            'cache-control',
          ].includes(name)
        )
          res.setHeader(name, value);
      }
      const cookies = result.headers.getSetCookie();
      if (cookies.length) res.setHeader('set-cookie', cookies);
      res.writeHead(result.status);
      res.flushHeaders();
      if (result.body) await pipeline(Readable.fromWeb(result.body), res);
      else res.end();
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(503).end();
    }
  });
}
