export const sources = [
  {
    id: 'kambista',
    name: 'Kambista',
    url: 'https://kambista.com/',
    reference: false,
    hours: 'Mon–Fri 09:00–19:00 · Sat 09:00–14:00',
    color: '#72c5ff',
  },
  {
    id: 'tu-cambista',
    name: 'Tu Cambista',
    url: 'https://tucambista.pe/',
    reference: false,
    hours: 'Mon–Fri 08:00–21:30 · Sat 09:00–14:30',
    color: '#ffad67',
  },
  {
    id: 'securex',
    name: 'Securex',
    url: 'https://securex.pe/',
    reference: false,
    hours: 'Mon–Fri 09:00–19:00 · Sat 09:00–14:00',
    color: '#85daa2',
  },
  {
    id: 'cambio-seguro',
    name: 'Cambio Seguro',
    url: 'https://cambioseguro.com/',
    reference: false,
    hours: 'Mon–Fri 08:00–20:00 · Sat 09:00–15:00',
    color: '#d8a0ff',
  },
  {
    id: 'dollarhouse',
    name: 'DollarHouse',
    url: 'https://dollarhouse.pe/',
    reference: false,
    hours: 'Mon–Fri 09:00–18:00',
    color: '#f6da68',
  },
  {
    id: 'rextie',
    name: 'Rextie',
    url: 'https://www.rextie.com/',
    reference: false,
    hours: 'Mon–Fri 08:30–19:00 · Sat 09:00–15:00',
    color: '#ff90a1',
  },
  {
    id: 'tkambio',
    name: 'TKambio',
    url: 'https://tkambio.com/wp-content/uploads/2026/10/TERMINOS-Y-CONDICIONES-TKAMBIO.pdf',
    reference: false,
    hours:
      'Mon–Fri 09:00–18:00. Extended hours for BCP and Interbank with funds confirmed by chat: Mon–Fri 18:00–19:00 · Sat 09:00–14:00.',
    color: '#5cdbd2',
  },
  {
    id: 'bcrp',
    name: 'BCRP interbank',
    url: 'https://estadisticas.bcrp.gob.pe/estadisticas/series/diarias/tipo-de-cambio-nominal',
    reference: true,
    hours: 'Daily interbank reference on market days',
    color: '#e9ddd0',
  },
  {
    id: 'sbs',
    name: 'SBS reference',
    url: 'https://estadisticas.bcrp.gob.pe/estadisticas/series/diarias/tipo-de-cambio-nominal',
    reference: true,
    hours: 'Business-day reference via BCRPData',
    color: '#acb0ff',
  },
] as const;
export type Source = (typeof sources)[number]['id'];
export const ranges = ['1D', '7D', '1M', '1Y', 'ALL'] as const;
export type Range = (typeof ranges)[number];
export function isSource(value: unknown): value is Source {
  return sources.some((source) => source.id === value);
}
export function isRange(value: unknown): value is Range {
  return ranges.some((range) => range === value);
}
export function isReference(source: Source) {
  return source === 'bcrp' || source === 'sbs';
}
