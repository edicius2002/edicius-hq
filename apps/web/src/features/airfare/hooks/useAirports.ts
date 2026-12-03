import { readRecoveryOptions } from '@/shared/api/readRecovery';
import { useRetainedData } from '@/shared/lib/useRetainedData';
import { useQuery } from '@tanstack/react-query';

import { fetchAirports, type Airport } from '@/shared/api/fares';

/**
 * Where every watched airport is.
 *
 * Successful reads need no periodic refresh. The page invalidates them after
 * a collection, when a newly watched airport can appear.
 */
export function useAirports(codes: readonly string[] = []) {
  const requested = [...new Set(codes)].sort();
  const query = useQuery<Map<string, Airport>>({
    queryKey: ['fares', 'airports', requested],
    queryFn: ({ signal }) =>
      fetchAirports(requested, { signal }).then(
        (response) => new Map(response.airports.map((airport) => [airport.code, airport])),
      ),
    ...readRecoveryOptions,
    staleTime: 5 * 60 * 1000,
  });
  // Route endpoints remain valid while the new set of intermediate stops retries.
  const data = useRetainedData('airports', query.data);
  return { ...query, data, loading: query.data === undefined };
}
