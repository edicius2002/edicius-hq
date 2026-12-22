import { useEffect, useState } from 'react';
import { useFx } from './useFx';
import { sources, ranges } from './sources';
import { bestQuotes, freshness, price, quoteTime, readPreferences, time } from './model';
import { FxChart } from './FxChart';
import { Skeleton } from '@/shared/ui/Skeleton';
import { nonRetryableStatus } from '@/shared/api/readRecovery';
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
  const [compare, setCompare] = useState(false);
  const { latest, history, histories } = useFx(preferences.source, preferences.range, compare);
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
  const series = compare
    ? sources.flatMap((source, index) => {
        const data = histories[index].data;
        return data?.points.length ? [{ source, history: data, color: source.color }] : [];
      })
    : [];
  // Draw the inspected source last so overlapping quotes remain discoverable.
  const focused = series.find((s) => s.source.id === selected.id) ?? series[0];
  const plotted = focused ? [...series.filter((s) => s !== focused), focused] : undefined;
  const chartHistory = compare ? focused?.history : history.data;
  const failedHistory = histories.find((item) => nonRetryableStatus(item.error));
  const failure =
    (!latest.data && nonRetryableStatus(latest.error)) ||
    (!chartHistory && nonRetryableStatus(failedHistory?.error));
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
            <button
              className={styles.compare}
              aria-pressed={compare}
              onClick={() => setCompare((previous) => !previous)}
            >
              Compare sources
            </button>
          </header>
          <details className={styles.hours}>
            <summary>Source hours · Lima</summary>
            <dl>
              {sources.map((source) => (
                <div key={source.id}>
                  <dt>
                    <a href={source.url} target="_blank" rel="noreferrer">
                      {source.name}
                    </a>
                  </dt>
                  <dd>{source.hours}</dd>
                </div>
              ))}
            </dl>
          </details>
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
              {sources.map((source, index) => {
                const row = rows.find((item) => item.source === source.id),
                  status = row ? freshness(row, now.getTime()) : undefined,
                  eligible = Boolean(row && !source.reference && status === 'Fresh');
                const query = compare
                  ? histories[index]
                  : source.id === selected.id
                    ? history
                    : undefined;
                const coverage =
                  query?.data?.points.length === 0 && row
                    ? `Latest · ${quoteTime(row)}`
                    : undefined;
                return (
                  <tr
                    key={source.id}
                    data-selected={source.id === (focused?.source.id ?? selected.id)}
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
                          aria-pressed={source.id === (focused?.source.id ?? selected.id)}
                        >
                          {compare && (
                            <i
                              aria-hidden="true"
                              className={styles.swatch}
                              style={{ backgroundColor: source.color }}
                            />
                          )}
                          {source.name}
                        </button>
                      </div>
                      {coverage && <small className={styles.coverage}>{coverage}</small>}
                      {compare && !coverage && !query?.data?.points.length && (
                        <span
                          className={styles.coverage}
                          role="status"
                          aria-label="Loading history"
                        >
                          <Skeleton width={48} height={6} />
                        </span>
                      )}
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
          {compare && focused && (
            <div className={styles.inspector}>{focused.source.name} · solid buy / dashed sell</div>
          )}
          {chartHistory?.points.length ? (
            <FxChart
              key={`${focused?.source.id ?? selected.id}:${preferences.range}:${compare}`}
              history={chartHistory}
              sourceName={focused?.source.name ?? selected.name}
              comparison={plotted}
            />
          ) : failure ? (
            <div className={styles.placeholder} role="status">
              USD/PEN unavailable (HTTP {failure}).
              <button
                type="button"
                onClick={() => {
                  if (latest.isError) void latest.refetch();
                  for (const item of histories) if (item.isError) void item.refetch();
                }}
              >
                Retry
              </button>
            </div>
          ) : (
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
          )}
        </div>
      </div>
    </section>
  );
}
