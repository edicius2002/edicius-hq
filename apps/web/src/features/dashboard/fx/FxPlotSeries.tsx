import { memo } from 'react';
import type { CSSProperties } from 'react';
import type { History } from './types';
import { limaDayNumber, plotX, plotY, type PlotBounds } from './plot';
import { isReference } from './sources';
import styles from './FxChart.module.css';

// Keep dense weekly histories out of the pointer-move rendering path.
export const FxPlotSeries = memo(function FxPlotSeries({
  history,
  color,
  ...bounds
}: PlotBounds & { history: History; color?: string }) {
  const gap = history.aggregation === 'daily' ? 1.5 * 86400_000 : 45 * 60_000;
  const commercial = !isReference(history.points[0].source);
  const separate = (a: number, b: number) =>
    b - a > gap || (commercial && limaDayNumber(a) !== limaDayNumber(b));
  const buy: string[] = [],
    sell: string[] = [],
    markers = [];
  let previous = -Infinity;
  for (const [i, point] of history.points.entries()) {
    const timestamp = Date.parse(point.effective_at);
    const starts = separate(previous, timestamp);
    previous = timestamp;
    const x = plotX(timestamp, bounds);
    const buyY = plotY(point.buy, bounds),
      sellY = plotY(point.sell, bounds);
    const command = starts ? 'M' : 'L';
    buy.push(`${command}${x},${buyY}`);
    sell.push(`${command}${x},${sellY}`);
    const next = history.points[i + 1];
    if (starts && (!next || separate(timestamp, Date.parse(next.effective_at)))) {
      markers.push(
        <g key={timestamp}>
          <circle cx={x} cy={buyY} r="4" fill="var(--fx-buy)" />
          <rect x={x - 3.5} y={sellY - 3.5} width="7" height="7" fill="var(--fx-sell)" />
        </g>,
      );
    }
  }
  return (
    <g
      data-source={history.points[0]?.source}
      style={color ? ({ '--fx-buy': color, '--fx-sell': color } as CSSProperties) : undefined}
    >
      <path d={buy.join(' ')} className={styles.buy} />
      <path d={sell.join(' ')} className={styles.sell} />
      {markers}
    </g>
  );
});
