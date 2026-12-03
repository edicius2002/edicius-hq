import { useQuery } from '@tanstack/react-query';

import { useChartPolling } from '@/shared/lib/useChartPolling';
import { fetchCodexResets } from '@/shared/api/codexResets';

export function useCodexResets() {
  return useQuery({
    queryKey: ['codex-resets'],
    queryFn: ({ signal }) => fetchCodexResets(signal),
    staleTime: 60_000,
    ...useChartPolling(60_000),
    placeholderData: (previous) => previous,
  });
}
