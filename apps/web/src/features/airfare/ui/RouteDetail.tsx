import type { FareRoute } from '@/features/airfare/data/fareRoutes';
import { variation } from '@/features/airfare/lib/flights';
import { cheapestOffer, formatInstant } from '@/features/airfare/lib/series';
import type { FareInsights, FareSnapshot, WatchHealth } from '@/shared/api/fares';
import { formatMoney, NO_VALUE } from '@/shared/lib/money';
import { Skeleton } from '@/shared/ui/Skeleton';

import styles from './RouteDetail.module.css';

type RouteDetailProps = {
  route: FareRoute | null;
  latest: FareSnapshot | null;
  insights: FareInsights | null;
  health: WatchHealth | null;
  /** A new route's archive can be pending even though its data is absent. */
  loading?: boolean;
};

/** A monthly price board and the provider's usual range. */
export function RouteDetail({
  route,
  latest,
  insights,
  health,
  loading = false,
}: RouteDetailProps) {
  const cheapest = latest && cheapestOffer(latest);
  const price = cheapest?.price ?? null;
  const airlineName = cheapest ? (cheapest.airlineName ?? cheapest.airline) : null;
  const typical = insights?.typical ?? null;
  const vsUsual = price !== null ? variation(typical, price) : null;
  const tone =
    vsUsual === null ? 'neutral' : vsUsual <= -8 ? 'cheap' : vsUsual >= 8 ? 'dear' : 'neutral';
  const low = insights?.usualLow ?? null;
  const high = insights?.usualHigh ?? null;
  const hasRange = low !== null && high !== null && high > low;
  const usualPosition =
    typical !== null && hasRange
      ? `${Math.max(0, Math.min(100, ((typical - low) / (high - low)) * 100))}%`
      : '50%';
  const money = (v: number | null) =>
    route && v !== null ? formatMoney(v, route.currency) : NO_VALUE;
  const isSkeleton = route !== null && loading && !latest;

  if (isSkeleton) {
    return (
      <div className={styles.detail} role="status">
        <span className={styles.visuallyHidden}>Loading fares</span>
        <div className={styles.hero}>
          <span className={styles.label}>Cheapest now</span>
          <Skeleton width="82%" height={23} />
        </div>
        <div className={styles.meta}>
          <Skeleton width="85%" height={14} radius={99} />
          <Skeleton width="65%" height={12} />
        </div>
        <div className={styles.range}>
          <Skeleton width="100%" height={38} />
        </div>
      </div>
    );
  }

  return (
    <div className={styles.detail}>
      <div className={styles.hero}>
        <span className={styles.label}>Cheapest now</span>
        <strong className={styles.price}>{money(price)}</strong>
      </div>
      <div className={styles.meta}>
        {route && (
          <span
            className={`${styles.chip} ${styles[tone]}`}
            aria-label={vsUsual === null ? 'Variation unavailable' : undefined}
          >
            {vsUsual === null ? NO_VALUE : `${vsUsual > 0 ? '+' : ''}${vsUsual.toFixed(1)}%`}
          </span>
        )}
        {airlineName && route && (
          <span className={styles.airline} title={airlineName}>
            on <b>{airlineName}</b>
          </span>
        )}
        {route && health?.lastCheckedAt && (
          <span className={styles.checked}>Last look {formatInstant(health.lastCheckedAt)}</span>
        )}
      </div>
      <div className={styles.range} role="group" aria-label="Usual fare range for all flights">
        <div className={styles.track}>
          <span
            className={styles.usualLabel}
            style={{ left: usualPosition, transform: `translateX(-${usualPosition})` }}
          >
            Usual <strong>{money(typical)}</strong>
          </span>
          {(!route || hasRange) && <div className={styles.bar} data-range-bar />}
          {route && hasRange && typical !== null && (
            <span
              className={styles.tick}
              data-range-marker="usual"
              style={{ left: usualPosition }}
            />
          )}
        </div>
        {route && (
          <div className={styles.ends}>
            <span aria-label="Usual minimum">{money(low)}</span>
            <span aria-label="Usual maximum">{money(high)}</span>
          </div>
        )}
      </div>
    </div>
  );
}
