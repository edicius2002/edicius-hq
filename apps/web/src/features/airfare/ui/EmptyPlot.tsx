import styles from './AnalysisPanel.module.css';

export function EmptyPlot({ label }: { label: string }) {
  return (
    <svg
      className={styles.emptyPlot}
      viewBox="0 0 760 308"
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
      data-testid="analysis-empty-plot"
    >
      {[48, 106, 164, 222].map((y) => (
        <line key={y} x1="66" x2="742" y1={y} y2={y} className={styles.emptyGrid} />
      ))}
      <line x1="66" x2="742" y1="260" y2="260" className={styles.emptyAxis} />
      <line x1="66" x2="66" y1="20" y2="260" className={styles.emptyAxis} />
      {[66, 201, 336, 471, 606, 742].map((x) => (
        <line key={x} x1={x} x2={x} y1="260" y2="266" className={styles.emptyAxis} />
      ))}
    </svg>
  );
}
