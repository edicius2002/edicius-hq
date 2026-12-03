import { useEffect, useState } from 'react';
import { useFx } from './useFx';
import { sources, ranges } from './sources';
import { bestQuotes, freshness, price, readPreferences, time } from './model';
import { FxChart } from './FxChart';
import { Skeleton } from '@/shared/ui/Skeleton';
import styles from './UsdPenGadget.module.css';
const STORAGE = 'edicius.fx.preferences';
export function UsdPenGadget({ now }: { now: Date }) {
  const [preferences, setPreferences] = useState(() => {
    try {
      return readPreferences(localStorage.getItem(STORAGE));
    } catch {
      return readPreferences(null);
    }
  });
  const { latest, history } = useFx(preferences.source, preferences.range);
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE, JSON.stringify(preferences));
    } catch {
      /* Storage is optional. */
    }
  }, [preferences]);
  const rows = latest.data ?? [],
    best = bestQuotes(rows, now.getTime());
  const selected = sources.find((source) => source.id === preferences.source)!;
  const priceCell = (value: number, isBest: boolean) => (
    <>
      <span data-best={isBest || undefined}>{price(value)}</span>
      {isBest ? <span className={styles.srOnly}>Best</span> : null}
    </>
  );
  return (
    <section className={styles.card} aria-labelledby="fx-title">
      <div className={styles.body}>
        <div className={styles.tableArea}>
          <header className={styles.header}>
            <h2 id="fx-title">
              USD <span>/</span> PEN
            </h2>
          </header>
          <table
            className={styles.table}
            aria-label="USD/PEN source quotes"
            aria-busy={latest.isPending}
          >
            <thead>
              <tr>
                <th>Source</th>
                <th className={styles.buy} title="The source buys your dollars">
                  Buy
                </th>
                <th className={styles.sell} title="The source sells you dollars">
                  Sell
                </th>
              </tr>
            </thead>
            <tbody>
              {sources.map((source) => {
                const row = rows.find((item) => item.source === source.id),
                  status = row ? freshness(row, now.getTime()) : undefined,
                  eligible = Boolean(row && !source.reference && status === 'Fresh');
                return (
                  <tr
                    key={source.id}
                    data-selected={source.id === preferences.source}
                    data-stale={status === 'Stale' || undefined}
                    title={row && status === 'Stale' ? time(row.observed_at) : undefined}
                    onClick={() =>
                      setPreferences((previous) =>
                        previous.source === source.id
                          ? previous
                          : { ...previous, source: source.id },
                      )
                    }
                  >
                    <td>
                      <div className={styles.source}>
                        <button
                          className={styles.select}
                          aria-label={`Select ${source.name}`}
                          aria-pressed={source.id === preferences.source}
                        >
                          {source.name}
                        </button>
                      </div>
                      {status === 'Stale' ? <span className={styles.srOnly}>Stale</span> : null}
                    </td>
                    <td className={styles.buy}>
                      {row ? (
                        priceCell(row.buy, eligible && row.buy === best.buy)
                      ) : latest.isPending ? (
                        <span data-testid="fx-quote-skeleton">
                          <Skeleton width="70%" height={12} />
                        </span>
                      ) : null}
                    </td>
                    <td className={styles.sell}>
                      {row ? (
                        priceCell(row.sell, eligible && row.sell === best.sell)
                      ) : latest.isPending ? (
                        <span data-testid="fx-quote-skeleton">
                          <Skeleton width="70%" height={12} />
                        </span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className={styles.history}>
          <nav className={styles.ranges} aria-label="History range">
            {ranges.map((range) => (
              <button
                key={range}
                aria-pressed={preferences.range === range}
                onClick={() => setPreferences((previous) => ({ ...previous, range }))}
              >
                {range === 'ALL' ? 'All' : range}
              </button>
            ))}
          </nav>
          {history.isPending ? (
            <div className={styles.placeholder} role="status" aria-label="Loading history">
              <div className={styles.historySkeleton} aria-hidden="true">
                <span className={styles.historyLine} data-skeleton-line>
                  <Skeleton width="100%" height="100%" radius={0} />
                </span>
                <span
                  className={`${styles.historyLine} ${styles.historyLineSell}`}
                  data-skeleton-line
                >
                  <Skeleton width="100%" height="100%" radius={0} />
                </span>
              </div>
            </div>
          ) : null}
          {history.data ? (
            <FxChart
              key={`${selected.id}:${preferences.range}`}
              history={history.data}
              sourceName={selected.name}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}
