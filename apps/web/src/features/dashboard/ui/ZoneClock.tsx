import { SevenSegment } from './SevenSegment';
import styles from './ZoneClock.module.css';

type ZoneClockProps = {
  label: string;
  time: string;
  now: Date;
};

export function ZoneClock({ label, time, now }: ZoneClockProps) {
  const [hours, minutes] = time.split(':');

  return (
    <time className={styles.clock} dateTime={now.toISOString()} aria-label={`${label} ${time}`}>
      <span className={styles.digits} aria-hidden="true">
        {[...hours].map((digit, index) => (
          <SevenSegment key={`hour-${index}`} digit={digit} />
        ))}
        <span className={styles.colon} data-testid="clock-colon" aria-hidden="true" />
        {[...minutes].map((digit, index) => (
          <SevenSegment key={`minute-${index}`} digit={digit} />
        ))}
      </span>
      <span className={styles.label} aria-hidden="true">
        {label}
      </span>
    </time>
  );
}
