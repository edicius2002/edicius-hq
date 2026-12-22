import { forwardToPi } from './_piGateway.js';

export default {
  async fetch(request: Request): Promise<Response> {
    if (process.env.VITE_PI_GATEWAY_ENABLED !== 'true') return new Response(null, { status: 404 });
    const paths = new URL(request.url).searchParams.getAll('__data_path');
    if (paths.length !== 1 || !/^(?:rpc\/)?[A-Za-z_][A-Za-z0-9_]*$/.test(paths[0]))
      return new Response(null, { status: 400 });
    if (!request.headers.get('authorization')?.startsWith('Bearer '))
      return new Response(null, { status: 401 });
    return forwardToPi(request, '/rest/v1/' + paths[0]);
  },
};
