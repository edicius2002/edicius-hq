import type { QueryState } from '@tanstack/react-query';
import { ApiError } from './http';

type ReadQuery = {
  state: Pick<
    QueryState<unknown, Error>,
    'status' | 'error' | 'dataUpdateCount' | 'errorUpdateCount'
  >;
};

const RETRY_DELAYS_MS = [500, 1_000, 2_000, 5_000] as const;
const outages = new WeakMap<ReadQuery, { dataUpdateCount: number; firstErrorCount: number }>();

/** Retry mounted reads after transient failures, including while the tab is hidden. */
export function readRecoveryInterval(query: ReadQuery): number | false {
  const { state } = query;
  if (state.status !== 'error') return false;
  const error = state.error;
  if (
    error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  ) {
    outages.delete(query);
    return false;
  }

  // A refetch starts a new TanStack retry cycle. Its lifetime error counter
  // counts completed failures across those cycles, independently of how many
  // observers ask for the interval. A successful update resets the delay for the next failure.
  const outage = outages.get(query);
  if (
    !outage ||
    outage.dataUpdateCount !== state.dataUpdateCount ||
    state.errorUpdateCount < outage.firstErrorCount
  ) {
    outages.set(query, {
      dataUpdateCount: state.dataUpdateCount,
      firstErrorCount: state.errorUpdateCount,
    });
    return RETRY_DELAYS_MS[0];
  }
  const step = Math.min(
    state.errorUpdateCount - outage.firstErrorCount,
    RETRY_DELAYS_MS.length - 1,
  );
  return RETRY_DELAYS_MS[step];
}

export const readRecoveryOptions = {
  retry: false,
  refetchIntervalInBackground: true,
  refetchInterval: readRecoveryInterval,
} as const;
