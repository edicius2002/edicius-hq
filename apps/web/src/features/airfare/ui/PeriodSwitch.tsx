import type { Granularity } from '@/features/airfare/lib/buckets';

import styles from './PeriodSwitch.module.css';

const GRANULARITIES: { value: Granularity; label: string }[] = [
  { value: 'day', label: 'Day' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
];

type PeriodSwitchProps = {
  granularity: Granularity;
  onChange: (granularity: Granularity) => void;
};

/** Selects the period shown in the departure chart and flight table. */
export function PeriodSwitch({ granularity, onChange }: PeriodSwitchProps) {
  return (
    <div className={styles.switch} role="group" aria-label="How much time one period covers">
      {GRANULARITIES.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={granularity === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
