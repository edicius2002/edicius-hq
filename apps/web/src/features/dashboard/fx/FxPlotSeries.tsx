import { memo } from 'react';
import type { CSSProperties } from 'react';
import type { History } from './types';
import { plotX, plotY, type PlotBounds } from './plot';
import styles from './FxChart.module.css';

// Keep dense weekly histories out of the pointer-move rendering path.
export const FxPlotSeries = memo(function FxPlotSeries({
  history,
  color,
  ...bounds
}: PlotBounds & { history: History; color?: string }) {
  const buy: string[] = [],
    sell: string[] = [];
  let markers = null;
  for (const [i, point] of history.points.entries()) {
    const timestamp = Date.parse(point.effective_at);
    const x = plotX(timestamp, bounds);
    const buyY = plotY(point.buy, bounds),
      sellY = plotY(point.sell, bounds);
    const command = i === 0 ? 'M' : 'L';
    buy.push(`${command}${x},${buyY}`);
    sell.push(`${command}${x},${sellY}`);
    if (history.points.length === 1) {
      markers = (
        <g>
          <circle cx={x} cy={buyY} r="4" fill="var(--fx-buy)" />
          <rect x={x - 3.5} y={sellY - 3.5} width="7" height="7" fill="var(--fx-sell)" />
        </g>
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
