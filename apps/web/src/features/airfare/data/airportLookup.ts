import { readRecoveryOptions } from '@/shared/api/readRecovery';
import { queryOptions } from '@tanstack/react-query';

import { searchAirports } from '@/shared/api/fares';

export function airportLookup(text: string) {
  const query = text.trim().toUpperCase();
  return queryOptions({
    queryKey: ['fares', 'airport-search', query],
    queryFn: ({ signal }) => searchAirports(query, { limit: 8, signal }),
    staleTime: 5 * 60 * 1000,
    networkMode: 'always',
    ...readRecoveryOptions,
  });
}
