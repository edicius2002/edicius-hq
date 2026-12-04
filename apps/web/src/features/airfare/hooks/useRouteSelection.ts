import { useCallback, useContext, useState } from 'react';

import { pairKey } from '@/features/airfare/lib/geo';
import { AuthenticatedOwnerContext } from '@/shared/auth/AuthenticatedOwnerContext';

type RouteSelection = {
  selectedId: string | null;
  directions: Record<string, string>;
};

const empty: RouteSelection = { selectedId: null, directions: {} };

function readSelection(key: string | null): RouteSelection | null {
  if (!key) return null;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (!saved || typeof saved !== 'object' || !('directions' in saved)) return null;
    const entries = saved.directions;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null;
    const directions: Record<string, string> = {};
    for (const [pair, id] of Object.entries(entries)) {
      if (typeof id === 'string') directions[pair] = id;
    }
    return {
      selectedId:
        'selectedId' in saved && typeof saved.selectedId === 'string' ? saved.selectedId : null,
      directions,
    };
  } catch {
    return null;
  }
}

/** The authenticated tree remounts on account changes. Each owner has their own preferences. */
export function useRouteSelection() {
  const owner = useContext(AuthenticatedOwnerContext);
  const key = owner ? 'airfare-route-selection:' + owner : null;
  const [selection, setSelection] = useState(() => readSelection(key) ?? empty);
  const selectRoute = useCallback(
    (selectedId: string | null) => {
      if (selection.selectedId === selectedId) return;
      const current = readSelection(key) ?? selection;
      let directions = current.directions;
      if (selectedId) {
        const [origin, destination] = selectedId.split('|');
        directions = { ...directions, [pairKey(origin, destination)]: selectedId };
      }
      const next = { selectedId, directions };
      setSelection(next);
      try {
        if (key) localStorage.setItem(key, JSON.stringify(next));
      } catch {
        // Keep the choice for this session when browser storage is unavailable.
      }
    },
    [key, selection],
  );
  return { ...selection, selectRoute };
}
