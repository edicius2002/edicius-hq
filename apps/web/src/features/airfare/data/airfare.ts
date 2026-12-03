/** Authenticated browser reads for the Pi-owned Airfare archive replica. */

import type {
  Airport,
  AirportMatch,
  FareCalendarResponse,
  FareHistoryResponse,
} from '@/shared/api/fares';
import { dataApi } from '@/shared/data/client';
import { assembleHistory, HistoryRevisionChanged } from './airfareHistoryPages';
import { parseFareMonthProjection, type FareMonthProjection } from './fareProjections';

type HistoryOptions = {
  departure?: string;
  snapshotMonths?: readonly string[];
  since?: string;
  until?: string;
  signal?: AbortSignal;
};

function rpcResult<T>(data: unknown, error: unknown): T {
  if (error) {
    const code =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string'
        ? ` (${error.code})`
        : '';
    throw new Error(`Airfare data request failed${code}.`);
  }
  return data as T;
}

export async function fetchFareMonthProjection(
  origin: string,
  destination: string,
  month: string,
  signal?: AbortSignal,
): Promise<FareMonthProjection | null> {
  const request = dataApi.rpc('read_owner_fare_month_projection', {
    p_origin: origin,
    p_destination: destination,
    p_month: month,
  });
  const { data, error } = signal ? await request.abortSignal(signal) : await request;
  signal?.throwIfAborted();
  const value = rpcResult<unknown>(data, error);
  return value === null ? null : parseFareMonthProjection(value, origin, destination, month);
}

export async function fetchFareHistory(
  origin: string,
  destination: string,
  options: HistoryOptions = {},
): Promise<FareHistoryResponse> {
  return assembleHistory(
    async (name, params, signal) => {
      const { data, error } = await dataApi.rpc(name, params).abortSignal(signal);
      signal.throwIfAborted();
      if (error?.code === 'PT409' && error.message === 'airfare_history_revision_changed') {
        throw new HistoryRevisionChanged();
      }
      return rpcResult<unknown>(data, error);
    },
    {
      p_origin: origin,
      p_destination: destination,
      p_departure: options.departure ?? '',
      p_snapshot_months: [...(options.snapshotMonths ?? [])],
      p_since: options.since ?? '',
      p_until: options.until ?? '',
    },
    options.signal,
  );
}

export async function fetchFareCalendar(
  origin: string,
  destination: string,
  signal?: AbortSignal,
): Promise<FareCalendarResponse> {
  const request = dataApi.rpc('read_owner_airfare_calendar', {
    p_origin: origin,
    p_destination: destination,
  });
  const { data, error } = signal ? await request.abortSignal(signal) : await request;
  signal?.throwIfAborted();
  return rpcResult<FareCalendarResponse>(data, error);
}

export async function fetchAirports(
  codes: readonly string[] = [],
  options: { signal?: AbortSignal } = {},
): Promise<{ airports: Airport[] }> {
  const request = dataApi.rpc('read_owner_fare_airports', { p_codes: [...codes] });
  const { data, error } = options.signal
    ? await request.abortSignal(options.signal)
    : await request;
  options.signal?.throwIfAborted();
  return rpcResult<{ airports: Airport[] }>(data, error);
}

export async function searchAirports(
  query: string,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<{ query: string; matches: AirportMatch[] }> {
  const request = dataApi.rpc('search_owner_airports', {
    p_query: query,
    p_limit: options.limit ?? 10,
  });
  const { data, error } = options.signal
    ? await request.abortSignal(options.signal)
    : await request;
  options.signal?.throwIfAborted();
  return rpcResult<{ query: string; matches: AirportMatch[] }>(data, error);
}
