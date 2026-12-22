const responseHeaders = [
  'content-type',
  'content-disposition',
  'content-range',
  'preference-applied',
  'x-content-type-options',
  'x-precios-request-id',
  'x-accel-buffering',
  'retry-after',
];
const unavailable = () =>
  new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });

// Paths are constructed by the handler, never taken from a URL supplied by the browser.
export async function forwardToPi(request: Request, path: string): Promise<Response> {
  const origin = process.env.PI_GATEWAY_ORIGIN;
  const secret = process.env.PI_GATEWAY_SECRET;
  if (!origin || !secret || secret.length < 32 || request.headers.has('x-edicius-gateway'))
    return unavailable();
  try {
    const target = new URL(origin);
    if (target.protocol !== 'https:' || target.origin !== origin.replace(/\/$/, ''))
      return unavailable();
    target.pathname = path;
    target.search = new URL(request.url).search;
    target.searchParams.delete('__auth_path');
    target.searchParams.delete('__data_path');
    const headers = new Headers({ 'X-Edicius-Gateway': secret });
    const data = path.startsWith('/rest/v1/');
    const names = [
      'origin',
      'accept',
      'content-type',
      'sec-fetch-site',
      'sec-fetch-mode',
      'sec-fetch-dest',
    ];
    if (data) names.push('authorization', 'prefer', 'range', 'range-unit');
    else names.push('cookie');
    for (const name of names) {
      const value = request.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
    const init: RequestInit & { duplex: 'half' } = {
      method: request.method,
      headers,
      redirect: 'manual',
      signal: request.signal,
      duplex: 'half',
      body: request.body,
    };
    const result = await fetch(target, init);
    if (result.status >= 300 && result.status < 400) {
      await result.body?.cancel();
      return unavailable();
    }
    const out = new Headers({ 'Cache-Control': 'private, no-store' });
    for (const name of responseHeaders) {
      const value = result.headers.get(name);
      if (value !== null) out.set(name, value);
    }
    if (path.startsWith('/api/auth/')) {
      for (const cookie of result.headers.getSetCookie()) out.append('Set-Cookie', cookie);
    }
    return new Response(result.body, { status: result.status, headers: out });
  } catch {
    return unavailable();
  }
}

export async function previewLookup(
  request: Request,
  record?: { owner: string; kind: string; key: string },
) {
  const headers = new Headers({ cookie: request.headers.get('cookie') ?? '' });
  if (record) headers.set('content-type', 'application/json');
  const probe = new Request(new URL('/', request.url), {
    method: record ? 'POST' : 'GET',
    headers,
    signal: request.signal,
    body: JSON.stringify(record),
  });
  const result = await forwardToPi(
    probe,
    record ? '/internal/seace-record' : '/api/auth/get-session',
  );
  if (result.status === 401) return null;
  if (!result.ok) throw new Error('Preview lookup unavailable');
  return result.json();
}
