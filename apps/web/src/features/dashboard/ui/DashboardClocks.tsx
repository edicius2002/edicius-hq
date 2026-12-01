import { useEffect, useState } from 'react';

import { ZoneClock } from './ZoneClock';
import styles from '../DashboardPage.module.css';

const slots = ['pacific', 'peru', 'utc', 'southernCone', 'japan'] as const;
type Slot = (typeof slots)[number];

function zone(slot: Slot, label: string | ((now: Date) => string), timeZone: string) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return { slot, label, formatter };
}

const easternName = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  timeZoneName: 'short',
});

const zones = [
  zone('pacific', 'PST', 'Etc/GMT+8'),
  zone('pacific', 'PT', 'America/Los_Angeles'),
  zone('peru', 'PER', 'America/Lima'),
  zone('utc', 'UTC 0', 'UTC'),
  zone('southernCone', 'ARG', 'America/Argentina/Buenos_Aires'),
  zone('southernCone', 'CHI', 'America/Santiago'),
  zone('japan', 'JST', 'Asia/Tokyo'),
  // Resolve New York last so a shared clock stays in Peru's or Chile's column.
  zone(
    'peru',
    (now) => easternName.formatToParts(now).find((part) => part.type === 'timeZoneName')!.value,
    'America/New_York',
  ),
];

export function DashboardClocks() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const clocks = new Map<string, { slot: Slot; labels: string[] }>();
  for (const zone of zones) {
    const { slot, formatter } = zone;
    const label = typeof zone.label === 'string' ? zone.label : zone.label(now);
    const time = formatter.format(now);
    const clock = clocks.get(time);
    if (clock) {
      clock.labels.push(label);
    } else {
      clocks.set(time, { slot, labels: [label] });
    }
  }

  return (
    <div className={styles.titleRow}>
      {slots.map((slot) => (
        <div className={styles.clockSlot} key={slot}>
          {Array.from(
            clocks,
            ([time, clock]) =>
              clock.slot === slot && (
                <ZoneClock
                  key={clock.labels[0]}
                  label={clock.labels.join(' / ')}
                  time={time}
                  now={now}
                />
              ),
          )}
        </div>
      ))}
    </div>
  );
}
