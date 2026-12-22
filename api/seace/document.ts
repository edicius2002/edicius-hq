import { proxySeaceDocument } from './documentProxy.js';

export async function GET(request: Request): Promise<Response> {
  if (!request.headers.has('cookie')) return new Response('Unauthorized', { status: 401 });
  if (process.env.VITE_PI_GATEWAY_ENABLED === 'true')
    return (await import('../_piGateway.js')).forwardToPi(request, '/api/seace/document');
  const { getAuth } = await import('../auth.js');
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return new Response('Unauthorized', { status: 401 });
  return proxySeaceDocument(new URL(request.url).searchParams.get('url'));
}
