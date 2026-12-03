import { priceAxisTag, timeAxisTag } from '@/shared/lib/chartCrosshair';
import { CrosshairLabel } from '@/shared/ui/CrosshairLabel';
import { price } from './model';
import type { Observation } from './types';
import styles from './FxChart.module.css';

const labelHeight = 16;
const labelSpacing = labelHeight + 2;
const dateOptions = {
  timeZone: 'America/Lima',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
} as const;
const dayFormat = new Intl.DateTimeFormat('en-US', dateOptions);
const instantFormat = new Intl.DateTimeFormat('en-US', {
  ...dateOptions,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

type Props = {
  point: Observation;
  daily: boolean;
  x: number;
  buyY: number;
  sellY: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
};

export function FxCrosshair({ point, daily, x, buyY, sellY, left, right, top, bottom }: Props) {
  const when = (daily ? dayFormat : instantFormat).format(new Date(point.effective_at));
  // Separate close quotes around their midpoint. The guides stay at the actual prices.
  const midpoint = (sellY + buyY) / 2;
  const sellCenter = Math.max(
    top,
    Math.min(sellY, midpoint - labelSpacing / 2, bottom - labelSpacing),
  );
  const buyCenter = Math.min(bottom, Math.max(buyY, sellCenter + labelSpacing));

  return (
    <g className={styles.crosshair} aria-hidden="true">
      <line className={styles.cursor} x1={x} x2={x} y1={top} y2={bottom + 4} />
      {(['buy', 'sell'] as const).map((side) => {
        const buy = side === 'buy';
        const label = `${buy ? 'Buy' : 'Sell'} ${price(point[side])}`;
        const guideY = buy ? buyY : sellY;
        const center = buy ? buyCenter : sellCenter;
        return (
          <g key={side} className={buy ? styles.buyReadout : styles.sellReadout}>
            <polyline
              className={buy ? styles.buyGuide : styles.sellGuide}
              fill="none"
              points={`${left - 4},${center} ${left},${guideY} ${right},${guideY}`}
            />
            <CrosshairLabel
              tag={priceAxisTag(left - 4, label)}
              y={center - labelHeight / 2}
              height={labelHeight}
              plateId={`fx-${side}-plate`}
              textId={`fx-${side}-label`}
            >
              {label}
            </CrosshairLabel>
          </g>
        );
      })}
      <rect x={x - 3.5} y={sellY - 3.5} width="7" height="7" fill="var(--fx-sell)" />
      <circle cx={x} cy={buyY} r="3" fill="var(--fx-buy)" />
      <CrosshairLabel
        tag={timeAxisTag(x, when, 0, right)}
        y={bottom + 4}
        height={labelHeight}
        plateId="fx-time-plate"
        textId="fx-time-label"
      >
        {when}
      </CrosshairLabel>
    </g>
  );
}
