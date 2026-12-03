import { getAccessToken } from '@/shared/auth/neonAuth';

export type ApiResult<T> = {
  data: T | null;
  error: (Error & { code?: string; status: number }) | null;
  status: number;
};

function failure(status: number, message: string, code?: string): ApiResult<never> {
  return { data: null, error: Object.assign(new Error(message), { status, code }), status };
}

function waitForRetry(delay: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal?.addEventListener('abort', finish, { once: true });
    if (signal?.aborted) finish();
  });
}

async function send(url: URL, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const token = await getAccessToken();
    if (!token)
      return Response.json({ message: 'An authenticated session is required.' }, { status: 401 });
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (attempt) headers.set('X-Retry-Count', String(attempt));
    const canRetry = init.method === 'GET' && attempt < 3;
    let delay = 1000 * 2 ** attempt;
    try {
      const response = await fetch(url.toString(), { ...init, headers, signal });
      if (!canRetry || ![503, 520].includes(response.status)) return response;
      const retryAfter = response.headers.get('Retry-After');
      if (retryAfter !== null && /^\d+$/.test(retryAfter)) delay = Number(retryAfter) * 1000;
      await response.body?.cancel();
    } catch (error) {
      if (!canRetry || signal?.aborted || (error instanceof Error && error.name === 'AbortError'))
        throw error;
    }
    await waitForRetry(delay, signal);
  }
}

/** A request runs when awaited, after its caller has attached any filters and cancellation signal. */
export class NeonRequest<T> implements PromiseLike<ApiResult<T>> {
  protected signal?: AbortSignal;
  protected readonly url: URL;
  protected readonly init: RequestInit;

  constructor(url: URL, init: RequestInit) {
    this.url = url;
    this.init = init;
  }

  abortSignal(signal: AbortSignal): this {
    this.signal = signal;
    return this;
  }

  protected async execute(): Promise<ApiResult<T>> {
    try {
      const response = await send(this.url, this.init, this.signal);
      const body = await response.text();
      if (!response.ok) {
        if (this.init.method === 'GET' && response.status === 404 && body === '') {
          return { data: null, error: null, status: 204 };
        }
        let message = body || response.statusText;
        let code: string | undefined;
        try {
          const details: unknown = JSON.parse(body);
          if (details && typeof details === 'object') {
            if ('message' in details && typeof details.message === 'string')
              message = details.message;
            if ('code' in details && typeof details.code === 'string') code = details.code;
          }
        } catch {
          // HTTP gateways can return a plain-text error.
        }
        return failure(response.status, message, code);
      }
      return { data: body ? (JSON.parse(body) as T) : null, error: null, status: response.status };
    } catch (error) {
      return failure(0, error instanceof Error ? error.message : 'Data request failed.');
    }
  }

  then<F = ApiResult<T>, R = never>(
    fulfilled?: ((value: ApiResult<T>) => F | PromiseLike<F>) | null,
    rejected?: ((reason: unknown) => R | PromiseLike<R>) | null,
  ): Promise<F | R> {
    return this.execute().then(fulfilled, rejected);
  }
}

type Trim<S extends string> = S extends ` ${infer R}` | `${infer R} ` ? Trim<R> : S;
type Columns<S extends string> = S extends `${infer A},${infer B}` ? Trim<A> | Columns<B> : Trim<S>;

export type Selection<Row, S extends string> = S & (Columns<S> extends keyof Row ? unknown : never);

export class TableRequest<Row, Selected = Row> extends NeonRequest<Selected[]> {
  select<S extends string>(columns: Selection<Row, S>) {
    this.url.searchParams.set('select', columns.replaceAll(' ', ''));
    if (this.init.method !== 'GET') {
      const headers = new Headers(this.init.headers);
      headers.append('Prefer', 'return=representation');
      this.init.headers = headers;
    }
    const request = new TableRequest<Row, Pick<Row, Extract<Columns<S>, keyof Row>>>(
      this.url,
      this.init,
    );
    if (this.signal) request.abortSignal(this.signal);
    return request;
  }

  filter(column: keyof Row & string, operator: 'eq' | 'neq' | 'gt' | 'gte' | 'in', value: string) {
    this.url.searchParams.append(column, `${operator}.${value}`);
    return this;
  }
  eq<K extends keyof Row & string>(column: K, value: Row[K]) {
    return this.filter(column, 'eq', String(value));
  }
  neq<K extends keyof Row & string>(column: K, value: Row[K]) {
    return this.filter(column, 'neq', String(value));
  }
  gt<K extends keyof Row & string>(column: K, value: Row[K]) {
    return this.filter(column, 'gt', String(value));
  }
  gte<K extends keyof Row & string>(column: K, value: Row[K]) {
    return this.filter(column, 'gte', String(value));
  }
  in<K extends keyof Row & string>(column: K, values: readonly Row[K][]) {
    const list = [...new Set(values)].map((value) => JSON.stringify(value)).join(',');
    return this.filter(column, 'in', `(${list})`);
  }
  order(column: keyof Row & string, options: { ascending: boolean }) {
    this.url.searchParams.set('order', `${column}.${options.ascending ? 'asc' : 'desc'}`);
    return this;
  }
  limit(count: number) {
    this.url.searchParams.set('limit', String(count));
    return this;
  }
  single() {
    const headers = new Headers(this.init.headers);
    headers.set('Accept', 'application/vnd.pgrst.object+json');
    const request = new NeonRequest<Selected>(this.url, { ...this.init, headers });
    return this.signal ? request.abortSignal(this.signal) : request;
  }
  async maybeSingle(): Promise<ApiResult<Selected>> {
    const { data, error, status } = await this.execute();
    if (error || !data) return { data: null, error, status };
    if (!Array.isArray(data) || data.length > 1)
      return failure(406, 'Expected at most one row.', 'PGRST116');
    return { data: data[0] ?? null, error: null, status };
  }
}
