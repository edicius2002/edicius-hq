import { useChartPolling } from '@/shared/lib/useChartPolling';
import { useEffect, useRef, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { subscribeToAuth } from '@/shared/auth/neonAuth';
import { fetchLatest, fetchHistory } from './data';
import { sources, type Source, type Range } from './sources';
import type { Observation } from './types';

const QUOTE_INTERVAL_MS = 5_000;
const HISTORY_INTERVAL_MS = 60_000;

export function useFx(source: Source, range: Range, compare = false) {
  const client = useQueryClient();
  const [ownerId, setOwnerId] = useState<string | null>(null);
  const previousQuotes = useRef<{ ownerId: string; rows: Observation[] } | null>(null);
  useEffect(() => {
    let previousOwner: string | null = null;
    return subscribeToAuth((_event, session) => {
      const nextOwner = session?.user.id ?? null;
      if (previousOwner && previousOwner !== nextOwner) {
        void client.cancelQueries({ queryKey: ['fx', previousOwner] });
        client.removeQueries({ queryKey: ['fx', previousOwner] });
      }
      previousOwner = nextOwner;
      setOwnerId(nextOwner);
    });
  }, [client]);
  const latest = useQuery({
    queryKey: ['fx', ownerId, 'latest'],
    enabled: ownerId !== null,
    queryFn: ({ signal }) => {
      // refetch() can bypass enabled, so imperative refresh must also be gated.
      if (!ownerId) throw new Error('An authenticated owner is required for FX reads');
      return fetchLatest(signal);
    },
    staleTime: QUOTE_INTERVAL_MS,
    ...useChartPolling(QUOTE_INTERVAL_MS),
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
  const polling = useChartPolling(HISTORY_INTERVAL_MS);
  const visibleSources = compare ? sources : sources.filter((item) => item.id === source);
  const histories = useQueries({
    queries: visibleSources.map(({ id }) => ({
      queryKey: ['fx', ownerId, 'history', id, range],
      enabled: ownerId !== null,
      queryFn: ({ signal }: { signal: AbortSignal }) => {
        if (!ownerId) throw new Error('An authenticated owner is required for FX reads');
        return fetchHistory(id, range, signal);
      },
      staleTime: HISTORY_INTERVAL_MS,
      ...polling,
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
    })),
  });
  useEffect(() => {
    if (!ownerId || !latest.data) {
      previousQuotes.current = null;
      return;
    }
    const previous = previousQuotes.current;
    previousQuotes.current = { ownerId, rows: latest.data };
    if (previous?.ownerId !== ownerId) return;
    // React Query preserves equal rows by structural sharing. A new capture,
    // corrected price/context or removed source invalidates only its histories.
    const sources = new Set([...previous.rows, ...latest.data].map((row) => row.source));
    for (const changedSource of sources) {
      if (
        previous.rows.find((row) => row.source === changedSource) !==
        latest.data.find((row) => row.source === changedSource)
      ) {
        void client.invalidateQueries({ queryKey: ['fx', ownerId, 'history', changedSource] });
      }
    }
  }, [client, latest.data, ownerId]);
  return {
    latest,
    history: histories[visibleSources.findIndex((item) => item.id === source)],
    histories,
  };
}
