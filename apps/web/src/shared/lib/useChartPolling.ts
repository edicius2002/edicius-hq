import { focusManager } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { readRecoveryInterval, readRecoveryOptions } from '@/shared/api/readRecovery';

const subscribe = (notify: () => void) => focusManager.subscribe(notify);
const isFocused = () => focusManager.isFocused();

/** Healthy charts poll at their own cadence only while visible. */
export function useChartPolling(interval: number | false) {
  const focused = useSyncExternalStore(subscribe, isFocused, isFocused);
  return {
    ...readRecoveryOptions,
    refetchInterval: (query: Parameters<typeof readRecoveryInterval>[0]) =>
      query.state.status === 'error' ? readRecoveryInterval(query) : focused && interval,
  };
}
