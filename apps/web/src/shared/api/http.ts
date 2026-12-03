import { getApiBaseUrl } from '@/shared/api/config';
import { signOut, getAccessToken } from '@/shared/auth/neonAuth';

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** Fetch a non-JSON API response with the same bearer-session semantics. */
export async function apiFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const url = `${getApiBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`;
  const headers = new Headers(options.headers);
  const token = await getAccessToken();
  if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`);

  const response = await fetch(url, { ...options, headers });
  if (response.status === 401) await signOut();
  return response;
}
