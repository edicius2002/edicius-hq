import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  loadZone,
  loadZoneIndex,
  nationalOverview,
  type CountryLayer,
  type ZoneFile,
} from '../lib/nationalBorders';
import { planZones, retainZones } from '../lib/nationalZones';

const EMPTY: ZoneFile[] = [];
const fileKey = (file: string) => ['geography', 'national-zone', file] as const;

function arrived(results: readonly { data?: CountryLayer }[]) {
  const layers: Record<string, CountryLayer> = {};
  // A requested resolution outranks an older cached one for the same country.
  for (const { data } of results) if (data && !layers[data.name]) layers[data.name] = data;
  return layers;
}

export function useNationalZones(window: string | null) {
  const client = useQueryClient();
  const { data: index } = useQuery({
    queryKey: ['geography', 'national-zone-index'],
    queryFn: loadZoneIndex,
    enabled: window !== null,
    staleTime: Infinity,
    retry: false,
  });
  const [retained, setRetained] = useState<ZoneFile[]>(EMPTY);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const updateWindow = useEffectEvent(() => {
    if (!window || !index) return;
    const wanted = planZones(index, window);
    setRetained((old) => {
      const recent = old.filter(({ file }) => client.getQueryData(fileKey(file)) !== undefined);
      const next = retainZones(wanted, recent);
      return next.length === old.length && next.every((f, i) => f.file === old[i].file)
        ? old
        : next;
    });
  });
  useEffect(() => {
    if (!window || !index || timer.current !== undefined) return;
    // Sample the latest camera during continuous movement.
    timer.current = setTimeout(() => {
      timer.current = undefined;
      updateWindow();
    }, 120);
  }, [index, window]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      timer.current = undefined;
    },
    [],
  );

  const queries = useMemo(
    () =>
      retained.map(({ file }) => ({
        queryKey: fileKey(file),
        queryFn: ({ signal }: { signal: AbortSignal }) => loadZone(file, signal),
        staleTime: Infinity,
        gcTime: 0,
        retry: 1,
        structuralSharing: false,
      })),
    [retained],
  );
  const loaded = useQueries({ queries, combine: arrived });
  return useMemo(() => {
    if (!Object.keys(loaded).length) return nationalOverview;
    const remaining = new Map(Object.entries(loaded));
    const atlas = nationalOverview.map((country) => {
      const detail = remaining.get(country.name);
      if (!detail) return country;
      remaining.delete(country.name);
      return detail;
    });
    return atlas.concat([...remaining.values()]);
  }, [loaded]);
}
