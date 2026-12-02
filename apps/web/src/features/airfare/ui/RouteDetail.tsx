import type { FareRoute } from '@/features/airfare/data/fareRoutes';
import { variation } from '@/features/airfare/lib/flights';
import { formatInstant } from '@/features/airfare/lib/series';
import type { FareInsights, FareOffer, FareSnapshot, WatchHealth } from '@/shared/api/fares';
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
  availabilityKnown?: boolean;
  detailExpired?: boolean;
};

/** Keep both markers inside the painted track, including outlying offers. */
function rangePosition(value: number, low: number, high: number): string {
  return `${Math.max(0, Math.min(100, ((value - low) / (high - low)) * 100))}%`;
}

/** A monthly price board and the provider's usual range. */
export function RouteDetail({
  route,
  latest,
  insights,
  health,
  loading = false,
  availabilityKnown,
  detailExpired = false,
}: RouteDetailProps) {
  const pricedOffers = (latest?.offers ?? []).filter(
    (offer): offer is FareOffer & { price: number } =>
      offer.price !== null && Number.isFinite(offer.price),
  );
  const cheapest = pricedOffers.length
    ? pricedOffers.reduce((a, b) => (a.price <= b.price ? a : b))
    : null;
  const airlineName = cheapest ? (cheapest.airlineName ?? cheapest.airline) : null;
  const typical = insights?.typical ?? null;
  const vsUsual = cheapest && typical ? variation(typical, cheapest.price) : null;
  const tone =
    vsUsual === null ? 'neutral' : vsUsual <= -8 ? 'cheap' : vsUsual >= 8 ? 'dear' : 'neutral';
  const low = insights?.usualLow ?? null;
  const high = insights?.usualHigh ?? null;
  const hasRange = low !== null && high !== null && high > low;
  const isSkeleton = route !== null && loading && !latest;
  const usualPosition = typical !== null && hasRange ? rangePosition(typical, low, high) : '50%';
  const currentPosition = cheapest && hasRange ? rangePosition(cheapest.price, low, high) : null;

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
        <strong className={styles.price}>
          {route && cheapest ? formatMoney(cheapest.price, route.currency) : NO_VALUE}
        </strong>
      </div>
      <div className={styles.meta}>
        {vsUsual !== null && route && (
          <span className={`${styles.chip} ${styles[tone]}`}>
            {vsUsual > 0 ? '+' : ''}
            {vsUsual.toFixed(1)}% vs usual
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
      <div className={styles.range}>
        <div className={styles.track}>
          <span
            className={styles.usualLabel}
            style={{ left: usualPosition, transform: `translateX(-${usualPosition})` }}
          >
            Usual{' '}
            <strong>
              {route && typical !== null ? formatMoney(typical, route.currency) : NO_VALUE}
            </strong>
          </span>
          {(!route || hasRange) && <div className={styles.bar} data-range-bar />}
          {route && hasRange && typical !== null && (
            <span className={styles.tick} data-range-marker style={{ left: usualPosition }} />
          )}
          {route && currentPosition && (
            <>
              <span className={styles.dot} data-range-marker style={{ left: currentPosition }} />
              <span
                className={styles.nowLabel}
                style={{ left: currentPosition, transform: `translateX(-${currentPosition})` }}
              >
                now
              </span>
            </>
          )}
        </div>
        {route && hasRange && (
          <div className={styles.ends}>
            <span>{formatMoney(low, route.currency)}</span>
            <span>{formatMoney(high, route.currency)}</span>
          </div>
        )}
      </div>
      {route && !cheapest && !loading && (
        <p className={styles.emptyNote}>
          {detailExpired
            ? 'Flight details have expired. Price history is still available.'
            : availabilityKnown
              ? 'No confirmed current offer.'
              : availabilityKnown === false
                ? 'Current availability has not been verified yet.'
                : 'Nothing observed yet. Run a collection pass.'}
        </p>
      )}
    </div>
  );
}
