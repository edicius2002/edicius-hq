import { useEffect, useMemo, useRef, useState } from 'react';

import { searchSymbols, type SymbolHit } from '@/shared/api/market';

import { matchSymbols, useSymbolCatalog } from '../data/symbolCatalog';
import styles from './SymbolSearch.module.css';

type SymbolSearchProps = {
  onPick: (symbol: string, name: string) => void;
  /** Symbols already followed, shown as such rather than offered again. */
  following: Set<string>;
};

export function SymbolSearch({ onPick, following }: SymbolSearchProps) {
  const [query, setQuery] = useState('');
  const [dismissed, setDismissed] = useState(false);
  const [result, setResult] = useState<{
    query: string;
    status: 'loading' | 'success' | 'error';
    hits: SymbolHit[];
  } | null>(null);
  const catalog = useSymbolCatalog();
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const wanted = query.trim();
  const open = Boolean(wanted) && query !== picked && !dismissed;
  const local = useMemo(
    () => (open && catalog ? matchSymbols(catalog, wanted) : []),
    [catalog, open, wanted],
  );
  const current = open && result?.query === wanted ? result : null;
  const hits = current?.status === 'success' && current.hits.length ? current.hits : local;

  useEffect(() => () => pending.current?.abort(), []);

  async function searchProvider() {
    input.current?.focus();
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setResult({ query: wanted, status: 'loading', hits: [] });
    try {
      const answer = await searchSymbols(wanted, controller.signal);
      if (!controller.signal.aborted)
        setResult({ query: wanted, status: 'success', hits: answer.results });
    } catch {
      if (!controller.signal.aborted) setResult({ query: wanted, status: 'error', hits: [] });
    }
  }

  /**
   * Picking sets the field to the symbol chosen rather than clearing it —
   * the ticker just picked is exactly what someone glancing at the field
   * next needs to see there, not a blank box with the confirmation living
   * only in a caller's own "Selected: X" line beside it.
   */
  function pick(hit: SymbolHit) {
    pending.current?.abort();
    setPicked(hit.symbol);
    onPick(hit.symbol, hit.name);
    setQuery(hit.symbol);
    setResult(null);
  }

  return (
    <div className={styles.search}>
      <input
        ref={input}
        className={styles.input}
        value={query}
        placeholder="Symbol"
        aria-label="Search a symbol"
        onChange={(event) => {
          pending.current?.abort();
          setPicked(null);
          setDismissed(false);
          setQuery(event.target.value);
          setResult(null);
        }}
        onKeyDown={(event) => {
          // Enter with nothing chosen follows what was typed: a symbol you know
          // should not need the list to confirm it exists.
          if (event.key === 'Enter' && query.trim()) {
            // Both callers nest this inside their own <form>: left alone,
            // Enter's default action submits that form the instant a symbol
            // is picked, well before the rest of it has been filled in.
            event.preventDefault();
            pick(hits[0] ?? { symbol: query, name: query, kind: '', exchange: null });
          }
          if (event.key === 'Escape') {
            pending.current?.abort();
            setDismissed(true);
            setResult(null);
          }
        }}
      />

      {open ? (
        <ul className={styles.results} aria-label="Search results">
          {current?.status === 'loading' ? <li className={styles.hint}>Searching…</li> : null}
          {!current && !catalog ? <li className={styles.hint}>Loading symbol catalog…</li> : null}
          {current?.status === 'success' && !hits.length ? (
            <li className={styles.hint}>Nothing found.</li>
          ) : null}
          {current?.status === 'error' ? <li className={styles.hint}>Search failed.</li> : null}
          {hits.map((hit) => {
            const already = following.has(hit.symbol);
            return (
              <li key={`${hit.symbol}-${hit.exchange ?? ''}`}>
                <button
                  type="button"
                  className={styles.hit}
                  disabled={already}
                  onClick={() => pick(hit)}
                  // The three spans below sit flush against each other in the
                  // markup — nothing but a CSS grid gap separates them
                  // visually — so their concatenated text is one run-on word
                  // to a screen reader. An explicit label gives the name the
                  // word breaks the layout only supplies visually.
                  aria-label={`${hit.symbol} ${hit.name} ${already ? 'following' : hit.kind}`}
                >
                  <span className={styles.hitSymbol}>{hit.symbol}</span>
                  <span className={styles.hitName}>{hit.name}</span>
                  <span className={styles.hitKind}>{already ? 'following' : hit.kind}</span>
                </button>
              </li>
            );
          })}
          {(!current || current.status === 'error') && (
            <li className={styles.hint}>
              <button type="button" onClick={() => void searchProvider()}>
                {current?.status === 'error' ? 'Retry search' : 'Search provider'}
              </button>
            </li>
          )}
        </ul>
      ) : null}
    </div>
  );
}
