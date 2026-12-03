import type { Bucket, UnsoldPeriod } from '@/features/airfare/lib/buckets';
import type { FarePairReference, FareSnapshot, WatchHealth } from '@/shared/api/fares';

export type FareMonthProjection = {
  origin: string;
  destination: string;
  month: string;
  revision: string;
  latestCapture: string | null;
  priceDays: Bucket[];
  providerDays: Bucket[];
  unsoldDays: UnsoldPeriod[];
  latestBoards: FareSnapshot[];
  currentBoards: FareSnapshot[];
  departureChecks: DepartureCheck[];
  availabilityKnown: boolean;
  viaSequences: string[][];
  /** Only populated by the historical fallback and never by the projection RPC. */
  archiveSnapshots?: FareSnapshot[];
  health: WatchHealth;
  pairReference: FarePairReference | null;
  retention?: { cutoff: string | null; detailExpired: boolean };
};

export type DepartureCheck = {
  flightDate: string;
  checkedAt: string | null;
  outcome: 'changed' | 'unchanged' | 'rebaselined' | 'no-offers' | null;
  lastAttemptAt: string;
  lastErrorCode: string | null;
};

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid Airfare projection response.');
  }
  return value as Record<string, unknown>;
}

function finite(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('Invalid Airfare projection response.');
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid Airfare projection response.');
  return value;
}

function items(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Invalid Airfare projection response.');
  return value;
}

function dayBucket(value: unknown): Bucket {
  const row = record(value);
  const key = text(row.key);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error('Invalid Airfare projection day.');
  return {
    key,
    label: key.slice(5),
    low: finite(row.low),
    high: finite(row.high),
    middle: finite(row.middle),
    count: finite(row.count),
  };
}

function boards(
  value: unknown,
  origin: string,
  destination: string,
  month: string,
): FareSnapshot[] {
  return items(value).map((value) => {
    const board = record(value);
    if (
      board.origin !== origin ||
      board.destination !== destination ||
      !text(board.flightDate).startsWith(month) ||
      !Array.isArray(board.offers)
    ) {
      throw new Error('Invalid Airfare projection board.');
    }
    return board as FareSnapshot;
  });
}

function departureCheck(value: unknown, month: string): DepartureCheck {
  const row = record(value);
  const flightDate = text(row.flightDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(flightDate) || !flightDate.startsWith(month)) {
    throw new Error('Invalid Airfare departure check.');
  }
  const checkedAt = row.checkedAt === null ? null : text(row.checkedAt);
  const lastAttemptAt = text(row.lastAttemptAt);
  const outcome = row.outcome;
  const lastErrorCode = row.lastErrorCode === null ? null : text(row.lastErrorCode);
  if (
    (checkedAt !== null && !Number.isFinite(Date.parse(checkedAt))) ||
    !Number.isFinite(Date.parse(lastAttemptAt)) ||
    !(
      outcome === null ||
      outcome === 'changed' ||
      outcome === 'unchanged' ||
      outcome === 'rebaselined' ||
      outcome === 'no-offers'
    )
  ) {
    throw new Error('Invalid Airfare departure check.');
  }
  return { flightDate, checkedAt, outcome, lastAttemptAt, lastErrorCode };
}

export function parseFareMonthProjection(
  value: unknown,
  origin: string,
  destination: string,
  month: string,
): FareMonthProjection {
  const body = record(value);
  if (body.origin !== origin || body.destination !== destination || body.month !== month) {
    throw new Error('Airfare projection route mismatch.');
  }
  const health = record(body.health);
  const reference = body.pairReference === null ? null : record(body.pairReference);
  const retention = body.retention === undefined ? undefined : record(body.retention);
  if (
    retention &&
    !(
      (retention.cutoff === null ||
        (typeof retention.cutoff === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(retention.cutoff))) &&
      typeof retention.detailExpired === 'boolean'
    )
  ) {
    throw new Error('Invalid Airfare retention projection.');
  }
  const latestBoards = boards(body.latestBoards, origin, destination, month);
  const legacy = body.currentBoards === undefined && body.departureChecks === undefined;
  if (!legacy && (!Array.isArray(body.currentBoards) || !Array.isArray(body.departureChecks))) {
    throw new Error('Invalid Airfare availability projection.');
  }
  const currentBoards = legacy ? [] : boards(body.currentBoards, origin, destination, month);
  if (retention?.detailExpired === true && (latestBoards.length || currentBoards.length)) {
    throw new Error('Expired Airfare detail remains in projection.');
  }
  return {
    origin,
    destination,
    month,
    revision: text(body.revision),
    latestCapture: body.latestCapture === null ? null : text(body.latestCapture),
    priceDays: items(body.priceDays).map(dayBucket),
    providerDays: items(body.providerDays).map(dayBucket),
    unsoldDays: items(body.unsoldDays).map((value) => {
      const day = record(value);
      const key = text(day.key);
      return { key, label: key.slice(5), count: finite(day.count) };
    }),
    latestBoards,
    currentBoards,
    departureChecks: legacy
      ? []
      : items(body.departureChecks).map((value) => departureCheck(value, month)),
    availabilityKnown: !legacy,
    viaSequences: items(body.viaSequences).map((value) => items(value).map(text)),
    health: {
      lastCheckedAt: health.lastCheckedAt === null ? null : text(health.lastCheckedAt),
      checks: finite(health.checks),
      changes: finite(health.changes),
      errors: finite(health.errors),
    },
    pairReference:
      reference === null
        ? null
        : {
            value: finite(reference.value),
            dates: finite(reference.dates),
          },
    retention: retention
      ? {
          cutoff: retention.cutoff as string | null,
          detailExpired: retention.detailExpired as boolean,
        }
      : undefined,
  };
}
