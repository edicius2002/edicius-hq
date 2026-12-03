import { dataApi } from '@/shared/data/client';
import { parseLatest, parseHistory } from './model';
import type { Source, Range } from './sources';
export async function fetchLatest(signal: AbortSignal) {
  const { data, error } = await dataApi.rpc('read_fx_latest').abortSignal(signal);
  if (error) throw error;
  return parseLatest(data);
}
export async function fetchHistory(source: Source, range: Range, signal: AbortSignal) {
  const { data, error } = await dataApi
    .rpc('read_fx_chart_history', { p_source: source, p_range: range })
    .abortSignal(signal);
  if (error) throw error;
  return parseHistory(data, source);
}
