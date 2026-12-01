import { readRecoveryOptions } from '@/shared/api/readRecovery';
import type { SentimentResponse } from '@/shared/api/sentiment';
import { useQuery } from '@tanstack/react-query';

import { getLatestSentiment } from '@/features/sentiment/data/supabaseSentiment';

export const SENTIMENT_STALE_TIME_MS = 4 * 60 * 60 * 1000;

export function hasSentimentHistory(data: SentimentResponse | undefined) {
  if (!data?.composite || !Array.isArray(data.indicators)) return false;
  const metrics = [data.composite, ...data.indicators];
  return metrics.length === 8 && metrics.every((metric) => metric.series[0]?.points.length > 0);
}

export function useSentiment() {
  return useQuery({
    queryKey: ['sentiment'],
    queryFn: ({ signal }) => getLatestSentiment(signal),
    ...readRecoveryOptions,
    refetchInterval: (query) =>
      query.state.status === 'success' && !hasSentimentHistory(query.state.data)
        ? 60_000
        : readRecoveryOptions.refetchInterval(query),
    staleTime: SENTIMENT_STALE_TIME_MS,
    gcTime: SENTIMENT_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
