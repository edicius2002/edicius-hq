import { PostgrestClient } from '@supabase/postgrest-js';

import { getAccessToken } from '@/shared/auth/neonAuth';
import type { Database } from './database.types';

function dataApiEndpoint(): string {
  const configured: unknown = import.meta.env.VITE_NEON_DATA_API_URL;
  const endpoint = typeof configured === 'string' ? configured.trim().replace(/\/+$/, '') : '';
  const invalidEndpoint =
    'VITE_NEON_DATA_API_URL must be a Neon HTTPS Data API endpoint ending in /rest/v1.';
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(invalidEndpoint);
  }
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.neon.tech') ||
    !url.pathname.endsWith('/rest/v1') ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(invalidEndpoint);
  }
  return endpoint;
}

export const dataApi = new PostgrestClient<Database>(dataApiEndpoint(), {
  fetch: async (input, init) => {
    const token = await getAccessToken();
    if (!token) {
      return Response.json({ message: 'An authenticated session is required.' }, { status: 401 });
    }
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  },
});
