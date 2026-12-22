import { createHash, randomUUID } from 'node:crypto';
import publishedAssets from '../apps/web/precios-assets.json' with { type: 'json' };

const endpoints = new Set([
  '/api/bloques',
  '/api/categories',
  '/api/deals',
  '/api/inicio',
  '/api/inicio/rapido',
  '/api/inicio/totales',
  '/api/multitienda',
  '/api/multitienda/detalle',
  '/api/multitienda/mapa',
  '/api/offers/puntos',
  '/api/resumen',
  '/api/rubros',
  '/api/search',
  '/api/stores',
]);

const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const entryPoint = '/api/hq-ui/index.html';
const assetTypes = new Map([
  [entryPoint, 'text/html'],
  ['/api/hq-ui/app.css', 'text/css'],
  ['/api/hq-ui/app.js', 'text/javascript'],
]);
const framePolicy =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src https:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";

// A Pi release with a different layout can still serve its matching scripts via the relay.
export function versionPreciosShell(html: string, assets = publishedAssets) {
  const shell = html.replace(
    /(<div hidden id="inicio-publicado" data-json=")[^"]*("><\/div>)/,
    '$1$2',
  );
  if (createHash('sha256').update(shell).digest('hex') !== assets.shellSha256) return html;
  return html
    .replace('href="/api/precios?path=/api/hq-ui/app.css"', `href="${assets.css}"`)
    .replace('src="/api/precios?path=/api/hq-ui/app.js"', `src="${assets.js}"`);
}

export async function readPrecios(
  request: Request,
  relay: (path: string) => Promise<Response>,
): Promise<Response> {
  const paths = new URL(request.url).searchParams.getAll('path');
  if (paths.length !== 1)
    return Response.json({ error: 'Expected one path' }, { status: 400, headers });
  const path = paths[0] === '/' ? entryPoint : paths[0];
  const assetType = assetTypes.get(path);
  const [pathname] = path.split('?', 1);
  if (
    path.length > 4096 ||
    path.includes('#') ||
    path.includes('\\') ||
    /[^\x21-\x7e]/u.test(path) ||
    !(
      assetType ||
      endpoints.has(pathname) ||
      /^\/api\/offer\/[1-9]\d*(?:\/eventos)?$/.test(pathname)
    )
  ) {
    return Response.json({ error: 'Unknown price endpoint' }, { status: 400, headers });
  }
  try {
    const result = await relay(path);
    if (result.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      return Response.json(
        { error: 'Price service unavailable' },
        { status: result.ok ? 502 : result.status, headers },
      );
    }
    if (assetType && result.ok) {
      const payload: unknown = await result.json().catch(() => null);
      if (
        !payload ||
        typeof payload !== 'object' ||
        !('content' in payload) ||
        typeof payload.content !== 'string'
      ) {
        return Response.json(
          { error: 'Invalid price interface response' },
          { status: 502, headers },
        );
      }
      return new Response(
        path === entryPoint ? versionPreciosShell(payload.content) : payload.content,
        {
          headers: {
            ...headers,
            'Content-Type': `${assetType}; charset=utf-8`,
            'Content-Security-Policy': framePolicy,
            'Referrer-Policy': 'no-referrer',
          },
        },
      );
    }
    return new Response(result.body, {
      status: result.status,
      headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
    });
  } catch {
    return Response.json({ error: 'Price service unavailable' }, { status: 503, headers });
  }
}

export async function GET(request: Request): Promise<Response> {
  if (request.method !== 'GET')
    return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET' } });
  if (request.headers.has('cookie')) {
    const authStart = performance.now();
    if (process.env.VITE_PI_GATEWAY_ENABLED === 'true')
      return (await import('./_piGateway.js')).forwardToPi(request, '/api/precios');
    const { getAuth } = await import('./auth.js');
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (session?.user.id) {
      const authMs = Math.round(performance.now() - authStart);
      const id = randomUUID();
      const response = await readPrecios(request, async (path) => {
        const { requestPrecios } = await import('./preciosRelay.js');
        return requestPrecios(path, id, authMs);
      });
      response.headers.set('X-Precios-Request-Id', id);
      return response;
    }
  }
  return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
}
