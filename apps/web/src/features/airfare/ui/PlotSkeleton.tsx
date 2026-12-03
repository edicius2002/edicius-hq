import { Skeleton } from '@/shared/ui/Skeleton';
import styles from './AnalysisPanel.module.css';

/** The plot slot keeps its footprint while either archive is in flight. */
export function PlotSkeleton({ label, kind }: { label: string; kind: 'moves' | 'days' }) {
  return (
    <div className={styles.plotSkeleton} role="status" data-testid="analysis-plot-skeleton">
      <span className={styles.srOnly}>Loading {label}</span>
      <div className={styles.skeletonPriceAxis}>
        {[0, 1, 2, 3].map((tick) => (
          <Skeleton key={tick} width="75%" height={9} />
        ))}
      </div>
      <div className={styles.skeletonPlot}>
        {[0, 1, 2, 3].map((tick) => (
          <div key={tick} className={styles.skeletonGrid}>
            <Skeleton width="100%" height={1} />
          </div>
        ))}
        {kind === 'moves' ? (
          <div className={styles.skeletonLineArea}>
            <Skeleton className={styles.skeletonLine} width="100%" height="100%" radius={0} />
          </div>
        ) : (
          <div className={styles.skeletonBars}>
            {[43, 66, 53, 83, 58, 72, 48, 90, 62, 77].map((height, index) => (
              <Skeleton key={index} width="6%" height={`${height}%`} radius={3} />
            ))}
          </div>
        )}
      </div>
      <div className={styles.skeletonTimeAxis}>
        {[0, 1, 2, 3].map((tick) => (
          <Skeleton key={tick} width="13%" height={9} />
        ))}
      </div>
    </div>
  );
}
