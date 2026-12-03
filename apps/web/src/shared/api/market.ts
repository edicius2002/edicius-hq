export {
  getBars,
  getStoredBars,
  getStoredBarsForSymbols,
  getQuotes,
  searchSymbols,
} from '@/features/investing/data/market';

export type Quote = {
  symbol: string;
  price: number;
  currency: string;
  previousClose: number | null;
  change: number | null;
  changePercent: number | null;
  provider: string;
  time: number | null;
  marketState: string | null;
  name: string | null;
  extended: boolean;
};
export type QuoteFailure = { symbol: string; code: string; message: string };
export type QuotesResponse = { quotes: Quote[]; failed: QuoteFailure[] };
export type Bar = {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};
export type BarsResponse = {
  symbol: string;
  timeframe: string;
  provider: string;
  extended: boolean;
  hasSession: boolean;
  stale: boolean;
  capturedAt?: number;
  bars: Bar[];
};
export type SymbolHit = { symbol: string; name: string; kind: string; exchange: string | null };
