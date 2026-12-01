import type { AxisTag } from '@/features/airfare/lib/crosshair';

import styles from './CrosshairLabel.module.css';

type Props = {
  tag: AxisTag;
  y: number;
  height: number;
  children: string;
  plateId: string;
  textId: string;
  source?: 'ours' | 'baseline';
  cheapest?: boolean;
};

export function CrosshairLabel({
  tag,
  y,
  height,
  children,
  plateId,
  textId,
  source,
  cheapest,
}: Props) {
  return (
    <foreignObject x={tag.x} y={y} width={tag.width} height={height} data-testid={plateId}>
      <div
        className={styles.label}
        data-testid={textId}
        data-anchor={tag.anchor}
        data-source={source}
        data-cheapest={cheapest || undefined}
      >
        {children}
      </div>
    </foreignObject>
  );
}
