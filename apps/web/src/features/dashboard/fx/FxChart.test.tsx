import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FxChart } from './FxChart';
import type { History } from './types';

afterEach(() => vi.unstubAllGlobals());

it('connects commercial daily closes across weekends using only trading dates', () => {
  const dates = ['2026-11-26T23:59:00Z', '2026-11-27T23:59:00Z', '2026-11-30T23:59:00Z'];
  const history: History = {
    aggregation: 'daily',
    points: dates.map((at) => ({
      source: 'kambista',
      owner_id: 'owner',
      context: {},
      effective_at: at,
      observed_at: at,
      buy: 3.45,
      sell: 3.47,
    })),
  };
  render(<FxChart history={history} sourceName="Kambista" />);
  const chart = screen.getByRole('slider');
  expect(chart).toHaveTextContent('Nov 27');
  expect(chart).not.toHaveTextContent('Nov 28');
  expect(chart).not.toHaveTextContent('Nov 29');
  const paths = chart.querySelectorAll('path');
  expect(paths).toHaveLength(2);
  for (const path of paths) {
    expect(path.getAttribute('d')).toMatch(/^M52,\S+ L180,\S+ L308,\S+$/);
  }
});

it('shows six labelled Y-axis marks and five visible divisions', () => {
  const history: History = {
    aggregation: 'observations',
    points: [
      {
        owner_id: 'owner',
        source: 'kambista',
        effective_at: '2026-09-29T15:00:00Z',
        observed_at: '2026-09-29T15:00:00Z',
        buy: 3.71,
        sell: 3.73,
        context: {},
      },
    ],
  };

  render(<FxChart history={history} sourceName="Kambista" />);
  const chart = screen.getByRole('slider', { name: 'History point' });
  const marks = [...chart.querySelectorAll('line[class*="grid"]')];
  expect(marks).toHaveLength(6);
  expect(new Set(marks.map((mark) => mark.getAttribute('y1'))).size).toBe(6);
  expect(chart).toHaveTextContent('3.708');
  expect(chart).toHaveTextContent('3.732');
});

it('shows Lima time ticks without axis captions or a footer', () => {
  const history: History = {
    aggregation: 'observations',
    points: ['2026-09-29T15:00:00Z', '2026-09-29T16:00:00Z', '2026-09-29T17:00:00Z'].map(
      (effective_at, index) => ({
        owner_id: 'owner',
        source: 'kambista',
        effective_at,
        observed_at: effective_at,
        buy: 3.71 + index * 0.01,
        sell: 3.73 + index * 0.01,
        context: {},
      }),
    ),
  };

  render(<FxChart history={history} sourceName="Kambista" />);
  const chart = screen.getByRole('slider', { name: 'History point' });
  expect(chart).not.toHaveTextContent('PEN per USD');
  expect(chart).not.toHaveTextContent('Time (Lima)');
  expect(chart).toHaveTextContent('10:00');
  expect(chart).toHaveTextContent('11:00');
  expect(chart).toHaveTextContent('12:00');
  expect(screen.getByRole('region').lastElementChild).toBe(chart.parentElement);
});

it('includes dates on an intraday axis that crosses midnight in Lima', () => {
  const history: History = {
    aggregation: 'observations',
    points: ['2026-09-29T02:00:00Z', '2026-09-29T15:00:00Z'].map((effective_at) => ({
      owner_id: 'owner',
      source: 'kambista',
      effective_at,
      observed_at: effective_at,
      buy: 3.71,
      sell: 3.73,
      context: {},
    })),
  };

  render(<FxChart history={history} sourceName="Kambista" />);
  const chart = screen.getByRole('slider', { name: 'History point' });
  expect(chart).toHaveTextContent('Sep 28');
  expect(chart).toHaveTextContent('Sep 29');
});

it('uses the measured plot size for SVG coordinates as the card grows', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      private callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }
      observe(element: HTMLElement) {
        Object.defineProperties(element, {
          clientWidth: { value: 420, configurable: true },
          clientHeight: { value: 180, configurable: true },
        });
        this.callback([], this as unknown as ResizeObserver);
      }
      disconnect() {}
    },
  );
  const history: History = {
    aggregation: 'observations',
    points: [
      {
        owner_id: 'owner',
        source: 'kambista',
        effective_at: '2026-09-29T10:00:00Z',
        observed_at: '2026-09-29T10:00:00Z',
        buy: 3.71,
        sell: 3.73,
        context: {},
      },
    ],
  };
  render(<FxChart history={history} sourceName="Kambista" />);
  expect(screen.getByRole('region', { name: 'Kambista USD/PEN history' })).toBeInTheDocument();
  expect(screen.getByRole('slider', { name: 'History point' })).toHaveAttribute(
    'viewBox',
    '0 0 420 180',
  );
});

it('shows the chart cursor only while the pointer is over the plot', () => {
  const history: History = {
    aggregation: 'observations',
    points: [
      {
        owner_id: 'owner',
        source: 'kambista',
        effective_at: '2026-09-29T10:00:00Z',
        observed_at: '2026-09-29T10:00:00Z',
        buy: 3.71,
        sell: 3.73,
        context: {},
      },
    ],
  };
  render(<FxChart history={history} sourceName="Kambista" />);
  const chart = screen.getByRole('slider', { name: 'History point' });

  expect(chart.querySelector('line[class*="cursor"]')).toBeNull();
  expect(screen.queryByTestId('fx-buy-label')).not.toBeInTheDocument();
  fireEvent.pointerMove(chart, { clientX: 50 });
  expect(chart.querySelector('line[class*="cursor"]')).toBeInTheDocument();
  expect(screen.getByTestId('fx-buy-label').textContent).toBe('3.710');
  fireEvent.pointerLeave(chart);
  expect(chart.querySelector('line[class*="cursor"]')).toBeNull();
  expect(screen.queryByTestId('fx-buy-label')).not.toBeInTheDocument();

  fireEvent.focus(chart);
  fireEvent.keyDown(chart, { key: 'Home' });
  expect(chart.querySelector('line[class*="cursor"]')).toBeInTheDocument();
  expect(screen.getByTestId('fx-buy-label').textContent).toBe('3.710');
  fireEvent.blur(chart);
  expect(chart.querySelector('line[class*="cursor"]')).toBeNull();
  expect(screen.queryByTestId('fx-buy-label')).not.toBeInTheDocument();

  fireEvent.pointerDown(chart, { clientX: 50, pointerType: 'mouse' });
  fireEvent.focus(chart);
  fireEvent.pointerLeave(chart);
  expect(screen.queryByTestId('fx-buy-label')).not.toBeInTheDocument();
});

it('keeps keyboard details when the pointer leaves and hover details when focus blurs', () => {
  const history: History = {
    aggregation: 'observations',
    points: [
      {
        owner_id: 'owner',
        source: 'kambista',
        effective_at: '2026-09-29T10:00:00Z',
        observed_at: '2026-09-29T10:00:00Z',
        buy: 3.71,
        sell: 3.73,
        context: {},
      },
      {
        owner_id: 'owner',
        source: 'kambista',
        effective_at: '2026-09-29T11:00:00Z',
        observed_at: '2026-09-29T11:00:00Z',
        buy: 3.72,
        sell: 3.74,
        context: {},
      },
    ],
  };
  render(<FxChart history={history} sourceName="Kambista" />);
  const chart = screen.getByRole('slider', { name: 'History point' });

  fireEvent.focus(chart);
  fireEvent.keyDown(chart, { key: 'Home' });
  fireEvent.pointerMove(chart, { clientX: 50 });
  fireEvent.pointerLeave(chart);
  fireEvent.keyDown(chart, { key: 'End' });
  expect(screen.getByTestId('fx-buy-label').textContent).toBe('3.720');

  fireEvent.pointerMove(chart, { clientX: 50 });
  fireEvent.blur(chart);
  expect(screen.getByTestId('fx-buy-label')).toBeInTheDocument();
  fireEvent.pointerLeave(chart);
  expect(screen.queryByTestId('fx-buy-label')).not.toBeInTheDocument();
});

it('keeps the axis labels after a tap until the next press outside the plot', () => {
  const point = {
    source: 'kambista' as const,
    owner_id: 'owner',
    buy: 3.71,
    sell: 3.73,
    effective_at: '2026-09-29T15:00:00Z',
    observed_at: '2026-09-29T15:00:00Z',
    context: {},
  };
  render(
    <FxChart history={{ aggregation: 'observations', points: [point] }} sourceName="Kambista" />,
  );
  const plot = screen.getByRole('slider');
  fireEvent.pointerDown(plot, { pointerType: 'touch', clientX: 100 });
  fireEvent.pointerUp(plot, { pointerType: 'touch', clientX: 100 });
  fireEvent.pointerLeave(plot, { pointerType: 'touch' });
  expect(screen.getByTestId('fx-buy-label')).toHaveTextContent(/^3\.710$/);
  expect(screen.getByTestId('fx-sell-label')).toHaveTextContent(/^3\.730$/);
  fireEvent.pointerDown(document.body, { pointerType: 'touch' });
  expect(screen.queryByTestId('fx-time-label')).not.toBeInTheDocument();
  fireEvent.pointerDown(plot, { pointerType: 'touch', clientX: 100 });
  fireEvent.pointerCancel(plot, { pointerType: 'touch' });
  expect(screen.queryByTestId('fx-time-label')).not.toBeInTheDocument();
});

it('separates equal price labels while keeping both guides on the same quote', () => {
  const point = {
    owner_id: 'owner',
    source: 'kambista' as const,
    effective_at: '2026-09-29T15:00:00Z',
    observed_at: '2026-09-29T15:00:00Z',
    buy: 3.7125,
    sell: 3.7125,
    context: {},
  };
  render(
    <FxChart history={{ aggregation: 'observations', points: [point] }} sourceName="Kambista" />,
  );
  const chart = screen.getByRole('slider');
  expect(screen.queryByTestId('fx-time-plate')).toBeNull();
  fireEvent.keyDown(chart, { key: 'Home' });
  expect(screen.getByTestId('fx-time-label')).toHaveTextContent('Sep 29, 2026, 10:00:00');
  expect(screen.getByTestId('fx-buy-label')).toHaveTextContent(/^3\.7125$/);
  expect(screen.getByTestId('fx-sell-label')).toHaveTextContent(/^3\.7125$/);
  const buy = screen.getByTestId('fx-buy-plate');
  const sell = screen.getByTestId('fx-sell-plate');
  expect(Number(buy.getAttribute('y'))).toBeGreaterThanOrEqual(
    Number(sell.getAttribute('y')) + Number(sell.getAttribute('height')),
  );
  const [buyGuide, sellGuide] = chart.querySelectorAll('polyline');
  expect(buyGuide.getAttribute('points')!.split(' ').slice(1)).toEqual(
    sellGuide.getAttribute('points')!.split(' ').slice(1),
  );
  fireEvent.blur(chart);
  expect(chart.querySelectorAll('foreignObject')).toHaveLength(0);
});

it.each([
  {
    aggregation: 'daily' as const,
    source: 'bcrp' as const,
    dates: [
      '2026-09-21T05:00:00Z',
      '2026-09-24T05:00:00Z',
      '2026-09-25T05:00:00Z',
      '2026-09-29T05:00:00Z',
    ],
  },
  {
    aggregation: 'observations' as const,
    source: 'kambista' as const,
    dates: [
      '2026-09-29T10:00:00Z',
      '2026-09-29T12:00:00Z',
      '2026-09-29T12:15:00Z',
      '2026-09-29T15:00:00Z',
    ],
  },
])(
  'draws continuous buy and sell lines across gaps in $aggregation data',
  ({ aggregation, source, dates }) => {
    const history: History = {
      aggregation,
      points: dates.map((effective_at) => ({
        owner_id: 'owner',
        source,
        effective_at,
        observed_at: effective_at,
        buy: 3.71,
        sell: 3.73,
        context: {},
      })),
    };
    render(
      <FxChart history={history} sourceName={source === 'bcrp' ? 'BCRP interbank' : 'Kambista'} />,
    );
    const chart = screen.getByRole('slider', { name: 'History point' });
    const paths = chart.querySelectorAll('path');
    expect(paths).toHaveLength(2);
    for (const path of paths) {
      const commands = path.getAttribute('d')!.match(/[ML]/g);
      expect(commands).toEqual(['M', 'L', 'L', 'L']);
    }
    expect(chart.querySelector('[data-source] :is(circle, rect)')).toBeNull();
  },
);

it('zooms around the mouse position and restores the complete timeline', () => {
  const history: History = {
    aggregation: 'daily',
    points: Array.from({ length: 17 }, (_, i) => {
      const at = new Date(Date.UTC(2026, 10, 1 + i, 18)).toISOString();
      return {
        source: 'kambista',
        owner_id: 'owner',
        effective_at: at,
        observed_at: at,
        buy: 3.5 + i / 100,
        sell: 3.52 + i / 100,
        context: {},
      };
    }),
  };
  render(<FxChart history={history} sourceName="Kambista" />);
  const chart = screen.getByRole('slider');
  vi.spyOn(chart, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 640, 320));
  const xs = () =>
    chart
      .querySelector('path')!
      .getAttribute('d')!
      .split(' ')
      .map((p) => Number(p.slice(1).split(',')[0]));
  const initial = xs();
  const wheel = (deltaY: number) =>
    fireEvent.wheel(chart, { clientX: 10 + 2 * 116, clientY: 180, deltaY });
  expect(wheel(-100)).toBe(false);
  expect(xs()[4]).toBeCloseTo(116);
  expect(xs()[8]).toBeCloseTo(116 + 64 * 1.15);
  expect(chart).toHaveAttribute('aria-valuenow', '5');
  expect(screen.queryByText('Nov 1')).toBeNull();
  expect(screen.getByText('Nov 2')).toBeInTheDocument();
  wheel(100);
  expect(xs()).toEqual(initial);
  wheel(-100);
  wheel(-100);
  expect(xs()[4]).toBeCloseTo(116);
  fireEvent.doubleClick(chart);
  expect(xs()).toEqual(initial);
  fireEvent.keyDown(chart, { key: '+' });
  expect(xs()[4]).toBeCloseTo(116);
  fireEvent.keyDown(chart, { key: '0' });
  expect(xs()).toEqual(initial);
});
