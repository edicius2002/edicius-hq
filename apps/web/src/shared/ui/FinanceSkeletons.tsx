import { Skeleton } from './Skeleton';
import styles from './FinanceSkeletons.module.css';

export function DiagramSurfaceSkeleton() {
  return (
    <div className={styles.diagramSurface}>
      <Skeleton className={`${styles.diagramNode} ${styles.nodeOne}`} width="26%" height={64} />
      <Skeleton className={`${styles.diagramNode} ${styles.nodeTwo}`} width="22%" height={64} />
      <Skeleton className={`${styles.diagramNode} ${styles.nodeThree}`} width="28%" height={64} />
      <span className={styles.connector} aria-hidden="true" />
      <span className={`${styles.connector} ${styles.connectorTwo}`} aria-hidden="true" />
    </div>
  );
}

export function PropertyFieldsSkeleton({ idle = false }: { idle?: boolean }) {
  return (
    <div className={styles.propertyFields} data-idle={idle || undefined}>
      {idle ? (
        <span className={styles.srOnly}>Select a node, flow or frame to edit its properties.</span>
      ) : null}
      <Skeleton width="48%" height={16} />
      <Skeleton width="90%" height={12} />
      <Skeleton width="72%" height={12} />
      <Skeleton width="85%" height={32} />
    </div>
  );
}

export function BalanceSkeleton({ emptyLabel }: { emptyLabel?: string }) {
  return (
    <div className={styles.balanceSkeleton} data-idle={emptyLabel ? true : undefined}>
      {emptyLabel ? (
        <span className={styles.srOnly}>{emptyLabel}</span>
      ) : (
        <Skeleton width="36%" height={13} />
      )}
      <Skeleton width="54%" height={22} />
    </div>
  );
}
