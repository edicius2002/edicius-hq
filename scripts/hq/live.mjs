import { stripVTControlCharacters } from 'node:util';

const count = (rows, field) => rows.filter((row) => row[field] != null).length;

function describe(page, rows) {
  const [first] = rows;
  if (!first) return 'No data';
  switch (page) {
    case 'dashboard':
      return count(rows, 'buy') + ' FX sources, ' + first.posts_48h + ' posts (48h)';
    case 'finance':
      return (
        first.accounts + ' accounts, ' + count(rows, 'asset') + ' assets, ' + first.flows + ' flows'
      );
    case 'greenlight':
      return rows.map((r) => r.currency + ' ' + r.gross).join(', ') + ' gross';
    case 'investing':
      return (
        count(rows, 'price') +
        '/' +
        rows.length +
        ' quoted, ' +
        count(rows, 'quantity') +
        ' positions'
      );
    case 'airfare': {
      const behind = rows.filter(
        (r) => r.stale_days || r.failed_days || r.unconfirmed_days || r.oldest_check_hours == null,
      );
      return count(rows, 'lowest') + '/' + rows.length + ' priced, ' + behind.length + ' to check';
    }
    case 'sentiment':
      return [first.score, first.classification, first.stale ? '(stale)' : ''].join(' ');
    case 'precios-pe':
      return first.offers + ' offers, ' + first.reads + ' reads';
    default: {
      const row = rows.find((r) => r.page === page);
      return row ? row.records + ' records in ' + row.region + ' ' + row.year : 'No data';
    }
  }
}

export function clean(value) {
  return stripVTControlCharacters(String(value)).replace(/[\p{Cc}\p{Cf}]/gu, ' ');
}

function cell(value, width) {
  const text = clean(value ?? '-');
  return text.length > width ? text.slice(0, width - 1) + '…' : text.padEnd(width);
}

export function dashboard(frame, width = 100) {
  const reports = Object.fromEntries(frame.results.map((report) => [report.name, report]));
  const installed = !reports.usage.unavailable;
  const columns = installed
    ? [17, 6, 7, 7, 7, 7, 6, Math.max(12, width - 65)]
    : [17, 6, 7, Math.max(12, width - 34)];
  const line = (...fields) =>
    (installed ? fields : [...fields.slice(0, 3), fields.at(-1)])
      .map((v, i) => cell(v, columns[i]))
      .join(' ')
      .trimEnd();
  const lines = [
    installed
      ? 'Last ' + frame.minutes + ' min   ·   ms = HTTP total   ·   p95 = browser frame (ms)'
      : 'ms = HTTP total   ·   ' + reports.usage.unavailable,
    'HTTP checked ' +
      (frame.http_age_ms / 1000).toFixed(1) +
      ' s ago' +
      (frame.http_pending ? ' (refreshing)' : ''),
    line('Page', 'HTTP', 'ms', 'Views', 'Active', 'p95', 'Errors', 'Data'),
  ];
  for (const http of reports.probe.rows) {
    const page = http.page;
    const data = reports[page.split('/')[0]];
    const usage = reports.usage.rows?.find((row) => row.page === page);
    lines.push(
      line(
        page,
        http.ok ? http.status : (http.status ?? 'ERR') + '!',
        http.total_ms,
        usage?.views,
        usage?.active_views,
        usage?.p95_frame_ms,
        usage?.errors,
        data.error ? 'Unavailable' : describe(page, data.rows),
      ),
    );
  }
  const cutoff = Date.parse(frame.at) - 86400000;
  const oldRates = reports.dashboard?.rows
    ?.filter((row) => Date.parse(row.observed_at) < cutoff)
    .map((row) => clean(row.source));
  if (oldRates?.length) lines.push('FX observed over 24h ago   ' + oldRates.join(', '));
  const sync = reports.seace?.rows?.[0]?.source_sync;
  if (sync) {
    for (const [name, stamp] of Object.entries(sync)) {
      if (Date.parse(stamp) < cutoff)
        lines.push('SEACE ' + clean(name) + '   last complete sync ' + clean(stamp));
    }
  }
  if (reports.collectors.rows) {
    const runs = reports.collectors.rows;
    const failures = runs
      .filter((row) => row.status === 'failed')
      .map((row) => clean(row.collector));
    lines.push(
      'Collectors   ' +
        runs.length +
        ' reported, ' +
        failures.length +
        ' failed   ' +
        failures.join(', '),
    );
  }
  const errors = new Map();
  for (const { name, error } of frame.results) {
    if (error) errors.set(error, [...(errors.get(error) ?? []), name]);
  }
  for (const [message, names] of errors) lines.push(names.join(', ') + '   ' + message);
  return lines.join('\n');
}
