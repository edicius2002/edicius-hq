import styles from './PageLoader.module.css';

export function PageLoader({ label = 'Loading page' }: { label?: string }) {
  return (
    <div className={styles.loader} role="status" aria-label={label}>
      <span className={styles.ring} aria-hidden="true" />
      <span className={styles.label}>{label}</span>
    </div>
  );
}
