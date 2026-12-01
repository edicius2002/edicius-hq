import { useEffect, useSyncExternalStore } from 'react';
import type { SymbolHit } from '@/shared/api/market';

const CACHE_KEY = 'investing.symbol-directory.v1';
const HOUR = 60 * 60 * 1000;
const listeners = new Set<() => void>();
let hits: SymbolHit[] | undefined;
let version: string | undefined;
let inFlight: Promise<void> | undefined;
let nextCheck = 0;

function publish(value: SymbolHit[]) {
  hits = value;
  listeners.forEach((notify) => notify());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isHit(value: unknown): value is SymbolHit {
  return (
    isRecord(value) &&
    typeof value.symbol === 'string' &&
    typeof value.name === 'string' &&
    typeof value.kind === 'string' &&
    typeof value.exchange === 'string'
  );
}

async function openEdition(edition: unknown) {
  if (
    !isRecord(edition) ||
    typeof edition.version !== 'string' ||
    !/^[0-9a-f]{64}$/.test(edition.version) ||
    typeof edition.gzip_base64 !== 'string'
  )
    throw new Error('Invalid catalog edition');
  const bytes = Uint8Array.from(atob(edition.gzip_base64), (char) => char.charCodeAt(0));
  const stream = new Response(bytes).body!.pipeThrough(new DecompressionStream('gzip'));
  const rows: unknown = await new Response(stream).json();
  if (!Array.isArray(rows) || !rows.length || !rows.every(isHit)) {
    throw new Error('Invalid symbol catalog');
  }
  version = edition.version;
  publish(rows);
}

async function refresh() {
  if (!version) {
    try {
      const stored = localStorage.getItem(CACHE_KEY);
      if (stored) await openEdition(JSON.parse(stored));
    } catch {
      // A blocked or damaged local cache can be rebuilt from the replica.
    }
  }
  try {
    const { supabase } = await import('@/shared/supabase/client');
    let query = supabase.from('market_symbol_catalog').select('version,gzip_base64');
    if (version) query = query.neq('version', version);
    const { data, error } = await query.abortSignal(AbortSignal.timeout(8000)).maybeSingle();
    if (error) throw error;
    if (data) {
      await openEdition(data);
      try {
        localStorage.setItem(CACHE_KEY, JSON.stringify(data));
      } catch {
        // The validated edition is still usable in memory.
      }
    }
    nextCheck = Date.now() + (version ? HOUR : 60_000);
  } catch {
    nextCheck = Date.now() + 60_000;
  } finally {
    if (!hits) publish([]);
  }
}

function checkEdition() {
  if (Date.now() < nextCheck || inFlight) return;
  inFlight = refresh().finally(() => {
    inFlight = undefined;
  });
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}

export function useSymbolCatalog() {
  const catalog = useSyncExternalStore(subscribe, () => hits);
  useEffect(() => {
    checkEdition();
    const timer = window.setInterval(checkEdition, 60_000);
    window.addEventListener('focus', checkEdition);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', checkEdition);
    };
  }, []);
  return catalog;
}

/** Source editions are ordered by ticker. Preserve that order within each rank. */
export function matchSymbols(rows: SymbolHit[], query: string): SymbolHit[] {
  const term = query.trim().toUpperCase();
  if (!term) return [];
  const ranks: SymbolHit[][] = [[], [], [], []];
  for (const hit of rows) {
    const symbol = hit.symbol;
    const name = hit.name.toUpperCase();
    let rank: number;
    if (symbol === term) rank = 0;
    else if (symbol.startsWith(term)) rank = 1;
    else if (name.startsWith(term)) rank = 2;
    else if (name.includes(term)) rank = 3;
    else continue;
    if (ranks[rank].length < 10) ranks[rank].push(hit);
  }
  return ranks.flat().slice(0, 10);
}
