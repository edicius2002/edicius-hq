export type SentimentClassification =
  'extreme fear' | 'fear' | 'neutral' | 'greed' | 'extreme greed';

export type SentimentPoint = {
  timestamp: string;
  value: number;
  classification?: SentimentClassification;
};

export type SentimentSeries = {
  key: string;
  label: string;
  unit: string;
  points: SentimentPoint[];
};

export type SentimentMetric = {
  key: string;
  label: string;
  score: number;
  classification: SentimentClassification;
  timestamp: string;
  series: SentimentSeries[];
};

export type SentimentResponse = {
  source: 'cnn' | 'cnn-mirror';
  fetchedAt: string;
  asOf: string;
  stale: boolean;
  composite: SentimentMetric;
  indicators: SentimentMetric[];
};
