import { useChartPolling } from '@/shared/lib/useChartPolling';

/** Read stored fares only; this never starts an upstream collection. */
export const archiveQueryOptions = {
  staleTime: 60_000,
  gcTime: 30 * 60_000,
  refetchOnWindowFocus: true,
  refetchOnReconnect: true,
};

export function useArchivePolling() {
  return useChartPolling(60_000);
}
