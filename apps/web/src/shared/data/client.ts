import type { Database } from './database.types';
import { NeonRequest, TableRequest, type Selection } from './neonRequest';

function dataApiEndpoint(): string {
  if (import.meta.env.VITE_PI_GATEWAY_ENABLED === 'true')
    return window.location.origin + '/rest/v1';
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

const endpoint = dataApiEndpoint();
type Tables = Database['public']['Tables'];
type Functions = Database['public']['Functions'];

function jsonPost(body: unknown): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

export const dataApi = {
  from<K extends keyof Tables>(table: K) {
    type Row = Tables[K]['Row'];
    type Insert = Tables[K]['Insert'];
    const url = () => new URL(`${endpoint}/${table}`);
    return {
      select<S extends string>(columns: Selection<Row, S>) {
        return new TableRequest<Row>(url(), { method: 'GET' }).select<S>(columns);
      },
      insert(row: Insert) {
        return new TableRequest<Row>(url(), jsonPost(row));
      },
      delete() {
        return new TableRequest<Row>(url(), { method: 'DELETE' });
      },
      upsert(
        rows: Insert[],
        options: { onConflict: string; ignoreDuplicates: boolean; defaultToNull: boolean },
      ) {
        const target = url();
        target.searchParams.set('on_conflict', options.onConflict);
        const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
        if (columns.length)
          target.searchParams.set('columns', columns.map((key) => JSON.stringify(key)).join(','));
        const init = jsonPost(rows);
        const preferences = [
          'resolution=' + (options.ignoreDuplicates ? 'ignore-duplicates' : 'merge-duplicates'),
        ];
        if (!options.defaultToNull) preferences.push('missing=default');
        const headers = new Headers(init.headers);
        headers.set('Prefer', preferences.join(','));
        return new TableRequest<Row>(target, { ...init, headers });
      },
    };
  },
  rpc<K extends keyof Functions>(
    name: K,
    ...args: Record<string, never> extends Functions[K]['Args']
      ? [params?: Functions[K]['Args']]
      : [params: Functions[K]['Args']]
  ) {
    return new NeonRequest<Functions[K]['Returns']>(
      new URL(`${endpoint}/rpc/${name}`),
      jsonPost(args[0] ?? {}),
    );
  },
};
