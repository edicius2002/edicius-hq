import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { calendarAxis, type Bucket } from '@/features/airfare/lib/buckets';
import { PriceBandChart } from '@/features/airfare/ui/PriceBandChart';

/**
 * The crosshair, in the DOM.
 *
 * The arithmetic behind it is `lib/crosshair.ts`'s and is tested there; what is
 * left for a rendered chart is the part a pure function cannot answer — that a
 * pointer at a position picks the period under it, that the readout goes away
 * when the pointer does, and that a reader with no pointer at all can still
 * walk the series. The last one is the reason this file exists: a crosshair
 * reachable only by hovering would leave this panel the one part of the page a
 * keyboard cannot read.
 */

beforeEach(() => {
  // jsdom measures every element as 0x0, and the chart converts a client
  // coordinate into its own viewBox before it can read anything from it. Given
  // a box that shares the viewBox's aspect ratio — this one is the viewBox —
  // that conversion is the identity and a clientX is a view unit, which keeps
  // the arithmetic in these tests readable. That is a property of the two
  // shapes agreeing and not of the chart: `preserveAspectRatio` scales the
  // drawing to fit a box of any other shape and centres it, leaving bars the
  // conversion has to subtract. `crosshair.test.ts` pins that arithmetic, and
  // the panel now gives the wide view the same proportions. Left at zero the
  // component refuses to track — deliberately, because dividing by it would
  // place the crosshair at infinity.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 760,
    // Wide columns use the departure chart's 308-unit height.
    bottom: 308,
    width: 760,
    height: 308,
    toJSON: () => ({}),
  });
});

function bucket(key: string, label: string, low: number, high: number, middle: number): Bucket {
  return { key, label, low, high, middle, count: 4 };
}

const OURS = [
  bucket('2026-08-17', '08-17', 118, 142, 125),
  bucket('2026-08-18', '08-18', 130, 160, 139),
  bucket('2026-08-19', '08-19', 121, 150, 133),
];

const BASELINE = [bucket('2026-08-18', '08-18', 96, 96, 96)];

it('keeps compact geometry on a phone after the panel recovers more than 400px', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(max-width: 640px)',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  try {
    chart({ label: 'Phone history' });
    expect(screen.getByRole('img', { name: /Phone history/ })).toHaveAttribute(
      'viewBox',
      '0 0 505 378.75',
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

function chart(props: Partial<Parameters<typeof PriceBandChart>[0]> = {}) {
  render(
    <PriceBandChart
      ours={OURS}
      baseline={BASELINE}
      currency="USD"
      axis={calendarAxis('day')}
      label="Cheapest fare for LIM to CUZ"
      {...props}
    />,
  );
  return screen.getByRole('img');
}

describe('wheel zoom on the price history', () => {
  it('anchors the date under the pointer and restores the full history on zoom-out', () => {
    const svg = chart();
    const datePositions = () =>
      [...svg.querySelectorAll('g:has(> desc) > circle')].map((dot) =>
        Number(dot.getAttribute('cx')),
      );
    const full = datePositions();
    const wheel = { clientX: full[2], clientY: 100, cancelable: true };
    fireEvent.pointerMove(svg, wheel);
    expect(fireEvent.wheel(svg, { ...wheel, deltaY: -500 })).toBe(false);
    // One day at the right edge: the last observation is fixed and the middle one moves left.
    expect(datePositions()).toEqual([full[0], full[2]]);
    expect(screen.getByTestId('time-tag-text')).toHaveTextContent('08-19');
    fireEvent.wheel(svg, { ...wheel, deltaY: 500 });
    expect(datePositions()).toEqual(full);
  });

  it('pans a zoomed window between the first and last observations while held', () => {
    const svg = chart();
    const capture = vi.fn();
    svg.setPointerCapture = capture;
    const line = () => screen.getByTestId('ours-line').getAttribute('d');
    const press = { button: 0, pointerId: 1, pointerType: 'mouse', clientX: 400, clientY: 100 };
    fireEvent.pointerDown(svg, press);
    expect(capture).not.toHaveBeenCalled();
    fireEvent.wheel(svg, { clientX: 744, clientY: 100, deltaY: -500 });
    const last = line();
    fireEvent.pointerDown(svg, press);
    fireEvent.pointerMove(svg, { ...press, clientX: 1400 });
    const first = line();
    expect(first).not.toBe(last);
    fireEvent.pointerMove(svg, { ...press, clientX: 2400 });
    expect(line()).toBe(first);
    fireEvent.pointerUp(svg, press);
    fireEvent.pointerMove(svg, press);
    expect(line()).toBe(first);
  });

  it('accumulates smaller wheel steps in line units', () => {
    const svg = chart();
    const middle = () => Number(svg.querySelectorAll('circle')[1].getAttribute('cx'));
    const initial = middle();
    const wheel = { clientX: 84, clientY: 100, deltaMode: 1, deltaY: -2 };
    fireEvent.wheel(svg, wheel);
    const first = middle();
    fireEvent.wheel(svg, wheel);
    expect(first).toBeGreaterThan(initial);
    expect(middle()).toBeGreaterThan(first);
  });

  it('labels an unobserved date inside a gap without selecting a fare', () => {
    const svg = chart({
      ours: [OURS[0], bucket('2026-08-27', '08-27', 100, 120, 110)],
      baseline: [],
    });
    fireEvent.wheel(svg, { clientX: 414, clientY: 100, deltaY: -3000 });
    expect(screen.getByText('22/08/2026')).toBeInTheDocument();
    fireEvent.pointerMove(svg, { clientX: 414, clientY: 100 });
    expect(screen.queryByTestId('crosshair')).not.toBeInTheDocument();
  });

  it('leaves the page wheel alone for a single observation date', () => {
    const svg = chart({ ours: OURS.slice(0, 1), baseline: [] });
    expect(
      fireEvent.wheel(svg, { deltaY: -100, clientX: 300, clientY: 100, cancelable: true }),
    ).toBe(true);
  });
});

it('fills the departure plot height in a wide column', () => {
  const svg = chart();
  expect(svg).toHaveAttribute('viewBox', '0 0 760 308');
});

/**
 * `preserveAspectRatio="xMidYMid meet"` centers a drawing in a box of another
 * shape. The empty margins must be removed before mapping a pointer to the
 * chart's periods.
 */
describe('a box the drawing does not fill', () => {
  /** Re-mock the box, and hand back where `xMidYMid meet` puts the drawing. */
  function boxOf(width: number, height: number) {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      width,
      height,
      toJSON: () => ({}),
    });
    const scale = Math.min(width / 760, height / 308);
    return { scale, padX: (width - 760 * scale) / 2, padY: (height - 308 * scale) / 2 };
  }

  it('reads the period the pointer is over in a box wider than the drawing', () => {
    // 320 px of pillarbox a side. The three periods are painted at 84, 414 and
    // 744 as ever, and 249 is the midpoint of the first two — so these two
    // presses are two view units apart across a boundary. Dividing by the box's
    // own width instead put both of them at about 309, which is period two:
    // the first press read the wrong day and the boundary was 76 units from
    // where it is drawn.
    const place = boxOf(1400, 308);
    expect(place.padX).toBe(320);
    expect(place.padY).toBe(0);

    const svg = chart();
    fireEvent.pointerMove(svg, { clientX: place.padX + 248 * place.scale, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('08-17');

    fireEvent.pointerMove(svg, { clientX: place.padX + 250 * place.scale, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('08-18');
  });

  it('reads the same periods in a box taller than the drawing', () => {
    // Letterboxing adds a vertical margin, but this chart reads no height.
    const place = boxOf(760, 420);
    expect(place.padX).toBe(0);
    expect(place.padY).toBe(56);

    const svg = chart();
    fireEvent.pointerMove(svg, { clientX: 248, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('08-17');

    fireEvent.pointerMove(svg, { clientX: 250, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('08-18');
  });
});

describe('PriceBandChart crosshair', () => {
  it('maps a phone pointer through its compact view', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 640px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 505,
      bottom: 284,
      width: 505,
      height: 378.75,
      toJSON: () => ({}),
    });
    try {
      const svg = chart();
      expect(svg).toHaveAttribute('viewBox', '0 0 505 378.75');
      fireEvent.pointerMove(svg, { clientX: 184, clientY: 100 });
      expect(screen.getByRole('status')).toHaveTextContent('08-17');
      fireEvent.pointerMove(svg, { clientX: 186, clientY: 100 });
      expect(screen.getByRole('status')).toHaveTextContent('08-18');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps a phone tap readable after pointerleave without requiring a hover', () => {
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      const svg = chart();
      fireEvent.pointerUp(svg, { pointerType: 'touch', clientX: 380, clientY: 140 });
      fireEvent.pointerLeave(svg, { pointerType: 'touch' });
      expect(screen.getByTestId('crosshair')).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('says nothing until the reader points at it', () => {
    chart();
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(screen.queryByText(/Point at the chart/)).not.toBeInTheDocument();
  });

  it('snaps to the period nearest the pointer rather than reading between two', () => {
    const svg = chart();
    // Three periods across the 660-unit track sit at x = 84, 414 and 744.
    fireEvent.pointerMove(svg, { clientX: 410, clientY: 100 });

    expect(screen.getByRole('status')).toHaveTextContent(
      '08-18, on 18/08/2026, 00:00 to 23:59. $130.00 to $160.00, median $139.00, across 4 observations. provider baseline $96.00.',
    );
    expect(screen.getByTestId('price-readout')).toHaveTextContent(
      /^min \$130\.00median \$139\.00max \$160\.00$/,
    );
    expect(screen.getByTestId('price-readout')).not.toHaveTextContent(
      /on |00:00|baseline|price axis/,
    );
  });

  it.each([
    ['week', '2026-W34', '2026 wk 34'],
    ['month', '2026-08', '2026-08'],
  ] as const)('shows only the three observed prices for a %s', (unit, key, label) => {
    const svg = chart({
      ours: [bucket(key, label, 130, 160, 139)],
      baseline: [],
      axis: calendarAxis(unit),
    });
    svg.focus();
    fireEvent.keyDown(svg, { key: 'ArrowRight' });

    expect(screen.getByTestId('price-readout')).toHaveTextContent(
      /^min \$130\.00median \$139\.00max \$160\.00$/,
    );
    expect(screen.getByTestId('price-readout')).not.toHaveTextContent(
      /on |between |00:00|baseline|price axis/,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/00:00/);
  });

  it('moves to the next period only once the pointer is nearer to it', () => {
    const svg = chart();
    // The midpoint of the first two periods is x = 249.
    fireEvent.pointerMove(svg, { clientX: 245, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('08-17');

    fireEvent.pointerMove(svg, { clientX: 255, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('08-18');
  });

  it('reads the price the series has on that date, not the height of the hand', () => {
    /*
     * The plate used to follow the pointer, so a reader sweeping across the
     * chart at a constant height read the same invented fare on every day of
     * the series — in the app's money format, on the one element that looks
     * like a quoted price. It is a readout of the data now: two very different
     * pointer heights over the same date print the same number, and it is the
     * number that date actually cost.
     */
    const svg = chart();
    fireEvent.pointerMove(svg, { clientX: 410, clientY: 20 });
    const high = screen.getByTestId('price-tag-text').textContent;
    fireEvent.pointerMove(svg, { clientX: 410, clientY: 220 });
    const low = screen.getByTestId('price-tag-text').textContent;

    expect(high).toBe(low);
    expect(high).toBe('$139.00');
  });

  it('prints each date’s own price as the crosshair moves along the series', () => {
    // Which is the whole point of the change: walking the chart reads out what
    // the route cost on each day, rather than three readings of one ruler.
    const svg = chart();
    const read = (x: number) => {
      fireEvent.pointerMove(svg, { clientX: x, clientY: 140 });
      return screen.getByTestId('price-tag-text').textContent;
    };
    expect([read(90), read(410), read(730)]).toEqual(['$125.00', '$139.00', '$133.00']);
  });

  it('goes away when the pointer leaves, rather than pinning to where it left', () => {
    const svg = chart();
    fireEvent.pointerMove(svg, { clientX: 410, clientY: 100 });
    expect(screen.queryByTestId('crosshair')).toBeInTheDocument();

    fireEvent.pointerLeave(svg);
    expect(screen.queryByTestId('crosshair')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  it('walks the series with the arrow keys, and announces each period', () => {
    const svg = chart();
    svg.focus();

    fireEvent.keyDown(svg, { key: 'ArrowRight' });
    expect(screen.getByRole('status')).toHaveTextContent('08-17');

    fireEvent.keyDown(svg, { key: 'ArrowRight' });
    expect(screen.getByRole('status')).toHaveTextContent('08-18');

    fireEvent.keyDown(svg, { key: 'ArrowLeft' });
    expect(screen.getByRole('status')).toHaveTextContent('08-17');
  });

  it('stops at the ends instead of wrapping round to the other one', () => {
    const svg = chart();
    svg.focus();

    // Arriving from nothing, the first left press lands on the newest period,
    // which is the end a reader moving leftwards is coming from.
    fireEvent.keyDown(svg, { key: 'ArrowLeft' });
    expect(screen.getByRole('status')).toHaveTextContent('08-19');

    fireEvent.keyDown(svg, { key: 'ArrowRight' });
    expect(screen.getByRole('status')).toHaveTextContent('08-19');
  });

  it('names a period the provider never reached instead of borrowing a figure', () => {
    const svg = chart();
    fireEvent.pointerMove(svg, { clientX: 84, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('provider baseline —.');
    expect(screen.getByTestId('price-readout')).toHaveTextContent(
      'min $118.00median $125.00max $142.00',
    );
    expect(screen.getByTestId('price-readout')).not.toHaveTextContent(/baseline|—$/);
  });

  it('paints each crosshair value inside its own HTML label on the axis', () => {
    const svg = chart();
    fireEvent.pointerMove(svg, { clientX: 410, clientY: 100 });

    for (const [axis, anchor] of [
      ['time', 'middle'],
      ['price', 'end'],
    ]) {
      const plate = screen.getByTestId(`${axis}-tag-plate`);
      const text = screen.getByTestId(`${axis}-tag-text`);
      expect(plate.localName).toBe('foreignObject');
      expect(plate.firstElementChild).toBe(text);
      expect(text).toBeInstanceOf(HTMLDivElement);
      expect(text).toHaveAttribute('data-anchor', anchor);
    }
  });

  it('overlays the date row and restores covered labels as the cursor moves away', () => {
    const svg = chart();
    const dates = () =>
      [...svg.querySelectorAll('text')].filter((tick) => tick.textContent?.startsWith('08-'));
    const baseline = Number(dates()[0].getAttribute('y'));
    for (const [clientX, date] of [
      [84, '08-17'],
      [410, '08-18'],
      [744, '08-19'],
    ] as const) {
      fireEvent.pointerMove(svg, { clientX, clientY: 100 });
      const plate = screen.getByTestId('time-tag-plate');
      const top = Number(plate.getAttribute('y'));
      expect(top).toBeLessThan(baseline);
      expect(top + Number(plate.getAttribute('height'))).toBeGreaterThan(baseline);
      expect(screen.getByTestId('time-tag-text')).toHaveTextContent(date);
      expect(dates().map((tick) => tick.textContent)).toEqual(
        OURS.map((bucket) => bucket.label).filter((label) => label !== date),
      );
    }
    fireEvent.pointerLeave(svg);
    expect(dates()).toHaveLength(3);
  });

  it('keeps the time tag on the plot at the ends of the series', () => {
    const svg = chart();
    // Hard against the right-hand end, where a plate hung from the hairline
    // rather than centred on it would hang off the plot.
    fireEvent.pointerMove(svg, { clientX: 758, clientY: 100 });

    const plate = screen.getByTestId('time-tag-plate');
    const right = Number(plate.getAttribute('x')) + Number(plate.getAttribute('width'));
    expect(right).toBeLessThanOrEqual(744);
    expect(Number(plate.getAttribute('x'))).toBeGreaterThanOrEqual(84);
  });

  it('has no crosshair at all on a route nobody has observed', () => {
    render(
      <PriceBandChart
        ours={[]}
        baseline={[]}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    expect(screen.queryByTestId('crosshair')).not.toBeInTheDocument();
    expect(screen.getByText('No observations yet')).toBeInTheDocument();
  });

  it('drops the crosshair when the switch above rebuilds the periods under it', () => {
    // Day to month is not the same axis renumbered, it is a different set of
    // periods; an index kept across the change would point at whichever month
    // happened to sit where the reader's day used to be.
    const { rerender } = render(
      <PriceBandChart
        ours={OURS}
        baseline={BASELINE}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    const svg = screen.getByRole('img');
    fireEvent.pointerMove(svg, { clientX: 740, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('08-19');

    rerender(
      <PriceBandChart
        ours={[bucket('2026-08', '2026-08', 118, 160, 131)]}
        baseline={[]}
        currency="USD"
        axis={calendarAxis('month')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    expect(screen.queryByTestId('crosshair')).not.toBeInTheDocument();
  });
});

describe('a period we never observed', () => {
  /** How many separate strokes a `d` is: one `M` starts each of them. */
  function strokes(d: string | null): number {
    return (d ?? '').split('M').length - 1;
  }

  it('is a break in our band and our line, not a straight run across it', () => {
    // A single path through a hole claims the fare moved evenly through a
    // period nobody looked at. On the lead-time axis this is the ordinary case
    // rather than the edge — our archive reaches a third of the lead days the
    // provider's does — but it is the same lie on either axis.
    render(
      <PriceBandChart
        ours={[
          bucket('2026-08-17', '08-17', 118, 142, 125),
          bucket('2026-08-18', '08-18', 130, 160, 139),
          bucket('2026-08-20', '08-20', 121, 150, 133),
          bucket('2026-08-21', '08-21', 124, 152, 136),
        ]}
        // The collector was down on the 19th; the provider was not, so the
        // period is on the axis and our two figures for it are simply absent.
        baseline={[bucket('2026-08-19', '08-19', 96, 96, 96)]}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );

    expect(strokes(screen.getByTestId('ours-line').getAttribute('d'))).toBe(2);
    expect(strokes(screen.getByTestId('ours-band').getAttribute('d'))).toBe(2);
  });

  it('is still one unbroken stroke while nothing is missing', () => {
    render(
      <PriceBandChart
        ours={OURS}
        baseline={BASELINE}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    expect(strokes(screen.getByTestId('ours-line').getAttribute('d'))).toBe(1);
    expect(strokes(screen.getByTestId('ours-band').getAttribute('d'))).toBe(1);
  });

  it('says so in words rather than borrowing the figure beside it', () => {
    render(
      <PriceBandChart
        ours={[bucket('2026-08-17', '08-17', 118, 142, 125)]}
        baseline={[bucket('2026-08-19', '08-19', 96, 96, 96)]}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    fireEvent.pointerMove(screen.getByRole('img'), { clientX: 744, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent('nothing of our own observed');
  });
});

describe('the axis is a measure, not a list', () => {
  /** Where a period's own dot was drawn, by the label under it. */
  function dotAt(container: HTMLElement, label: string): number {
    const description = [...container.querySelectorAll('desc')].find((node) =>
      node.textContent?.startsWith(`${label}:`),
    )!;
    return Number(description.parentElement!.querySelector('circle')!.getAttribute('cx'));
  }

  it('leaves a fortnight the collector was down as wide as a fortnight', () => {
    /*
     * The fault this replaces: buckets were spaced by their index in the sorted
     * key list, so a one-day step and a two-week outage were drawn the same
     * width and a period neither series reached had no width at all. Three
     * observations — the 17th, the 18th and the 1st of September — are one day
     * and a fortnight apart, and the drawing has to say so.
     */
    const { container } = render(
      <PriceBandChart
        ours={[
          bucket('2026-08-17', '08-17', 118, 142, 125),
          bucket('2026-08-18', '08-18', 130, 160, 139),
          bucket('2026-09-01', '09-01', 121, 150, 133),
        ]}
        baseline={[]}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );

    const step = dotAt(container, '08-18') - dotAt(container, '08-17');
    const outage = dotAt(container, '09-01') - dotAt(container, '08-18');
    // Fourteen days against one, to the unit rather than merely "wider".
    expect(outage / step).toBeCloseTo(14, 5);
  });

  it('labels more than its two ends, so a distance can be read off it', () => {
    const { container } = render(
      <PriceBandChart
        ours={Array.from({ length: 9 }, (_, index) =>
          bucket(`2026-08-${11 + index}`, `08-${11 + index}`, 118, 142, 125 + index),
        )}
        baseline={[]}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    const labels = [...container.querySelectorAll('text')]
      .map((node) => node.textContent ?? '')
      .filter((text) => /^08-\d\d$/.test(text));
    expect(labels.length).toBeGreaterThan(2);
    expect(labels[0]).toBe('08-11');
    expect(labels.at(-1)).toBe('08-19');
  });
});

describe('a board that came back with nothing on it', () => {
  const OURS_ONE = [bucket('2026-08-17', '08-17', 118, 142, 125)];
  const EMPTY_ON_THE_18TH = [{ key: '2026-08-18', label: '08-18', count: 2 }];

  function withUnsold() {
    render(
      <PriceBandChart
        ours={OURS_ONE}
        baseline={[]}
        unsold={EMPTY_ON_THE_18TH}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    return screen.getByRole('img');
  }

  it('marks the period on a rail under the plot rather than dropping it', () => {
    // Dropped, a day the provider answered about and had nothing to sell was
    // indistinguishable from a day nobody asked about.
    withUnsold();
    expect(screen.getByTestId('unsold-mark')).toBeInTheDocument();
  });

  it('puts the mark below the plot floor, because a mark inside the plot is a price', () => {
    withUnsold();
    const mark = screen.getByTestId('unsold-mark').querySelector('rect')!;
    // The plot runs from y=14 to y=236; the rail is at 243.
    expect(Number(mark.getAttribute('y'))).toBeGreaterThan(236);
  });

  it('says which kind of nothing it was when the reader lands on it', () => {
    const svg = withUnsold();
    fireEvent.pointerMove(svg, { clientX: 744, clientY: 100 });
    expect(screen.getByRole('status')).toHaveTextContent(
      'nothing on sale — 2 boards came back empty',
    );
    expect(screen.getByRole('status')).not.toHaveTextContent('nothing of our own observed');
  });

  it('draws no marker on it, and no band or line reaching to it', () => {
    const svg = withUnsold();
    fireEvent.pointerMove(svg, { clientX: 744, clientY: 100 });
    expect(screen.getByTestId('crosshair').querySelector('circle')).toBeNull();
    expect(screen.queryByTestId('ours-band')).not.toBeInTheDocument();
  });
});

describe('the price axis says only what was quoted', () => {
  it('ticks at round numbers rather than at the padded ends of the domain', () => {
    const { container } = render(
      <PriceBandChart
        ours={[
          bucket('2026-08-17', '08-17', 41.24, 120, 80),
          bucket('2026-08-18', '08-18', 130, 196.33, 160),
        ]}
        baseline={[]}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    const ticks = [...container.querySelectorAll('text')]
      .map((node) => node.textContent ?? '')
      .filter((text) => text.startsWith('$'));
    expect(ticks).toEqual(['$50.00', '$100.00', '$150.00', '$200.00']);
  });

  it('names the range that was observed, not the range that was drawn', () => {
    // The padded domain runs about $22 to $215 on this data. A screen reader
    // hears the accessible name and nothing else, so it must carry the figures
    // the archive holds.
    render(
      <PriceBandChart
        ours={[
          bucket('2026-08-17', '08-17', 41.24, 120, 80),
          bucket('2026-08-18', '08-18', 130, 196.33, 160),
        ]}
        baseline={[]}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    expect(screen.getByRole('img')).toHaveAccessibleName(/from \$41\.24 to \$196\.33\.$/);
  });
});

/**
 * What the price axis shows on a date we have no median for.
 *
 * The chart holds two series and the archive is young, so on most dates the
 * only figure that exists is the provider's. The plate used to read our median
 * alone and was therefore absent across nearly the whole chart, which is what
 * the owner was looking at when they asked for this. It falls back now — and
 * because the two series are not the same measurement, the fallback has to say
 * which one it is showing, in ink and in words both.
 */
describe('the crosshair over a period with no median of ours', () => {
  const OURS_ONE = [bucket('2026-08-17', '08-17', 118, 142, 125)];
  const BASELINE_ONLY = [bucket('2026-08-19', '08-19', 96, 96, 96)];

  function chartWithHole() {
    render(
      <PriceBandChart
        ours={OURS_ONE}
        baseline={BASELINE_ONLY}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    return screen.getByRole('img');
  }

  it('shows the provider’s baseline for a keyboard reader who lands on one', () => {
    // The keyboard is not a lesser path here: 12.245 put the hairline on the
    // series "for the pointer and the keyboard alike", and a fallback that only
    // a hand could reach would put this chart back where 12.234 found it.
    const svg = chartWithHole();
    svg.focus();
    fireEvent.keyDown(svg, { key: 'ArrowLeft' });

    expect(screen.getByTestId('time-tag-text')).toHaveTextContent('08-19');
    expect(screen.getByTestId('price-tag-text')).toHaveTextContent('$96.00');
  });

  it('shows it under a pointer too, on the same date', () => {
    const svg = chartWithHole();
    fireEvent.pointerMove(svg, { clientX: 744, clientY: 100 });
    expect(screen.getByTestId('time-tag-text')).toHaveTextContent('08-19');
    expect(screen.getByTestId('price-tag-text')).toHaveTextContent('$96.00');
  });

  it('lets our own median win wherever we have one', () => {
    // Both the 17th and the 19th are on this axis; only the 17th is ours. The
    // fallback is a fallback, not a preference.
    const svg = chartWithHole();
    svg.focus();
    fireEvent.keyDown(svg, { key: 'ArrowRight' });
    expect(screen.getByTestId('price-tag-text')).toHaveTextContent('$125.00');
    expect(screen.getByTestId('price-tag-text')).toHaveAttribute('data-source', 'ours');
  });

  it('shows the three statistics only for periods with observed fares', () => {
    const svg = chartWithHole();
    svg.focus();

    fireEvent.keyDown(svg, { key: 'ArrowLeft' });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Price axis shows the provider’s baseline, $96.00.',
    );
    expect(screen.getByTestId('price-readout')).toBeEmptyDOMElement();
    expect(screen.getByTestId('price-readout')).not.toHaveTextContent(/axis|baseline|median|—/);

    fireEvent.keyDown(svg, { key: 'ArrowLeft' });
    expect(screen.getByRole('status')).toHaveTextContent('Price axis shows our median, $125.00.');
    expect(screen.getByTestId('price-readout')).toHaveTextContent(
      'min $118.00median $125.00max $142.00',
    );
    expect(screen.getByTestId('price-readout')).not.toHaveTextContent(/axis|baseline/);
  });

  it('draws the plate in the series it is reading, not one treatment for both', () => {
    // Ink, since the words cannot fit on a 52-unit plate: the solid line's
    // plate is the filled one it always was, and the dashed line's plate is an
    // outline echoing that dash — the grammar the chart already teaches with
    // `.middle` and `.baseline`.
    const svg = chartWithHole();
    svg.focus();

    fireEvent.keyDown(svg, { key: 'ArrowLeft' });
    expect(screen.getByTestId('price-tag-text')).toHaveAttribute('data-source', 'baseline');
    expect(screen.getByTestId('price-hair').getAttribute('class')).toMatch(/hairBaseline/);
    expect(screen.getByTestId('baseline-marker')).toBeInTheDocument();

    fireEvent.keyDown(svg, { key: 'ArrowLeft' });
    expect(screen.getByTestId('price-tag-text')).toHaveAttribute('data-source', 'ours');
    expect(screen.getByTestId('price-hair').getAttribute('class')).not.toMatch(/hairBaseline/);
    expect(screen.queryByTestId('baseline-marker')).not.toBeInTheDocument();
  });

  it('states the rule in the chart’s own accessible name', () => {
    // The plate reads one series on some dates and the other on the rest. A
    // reader who cannot see which treatment it is wearing needs that said once,
    // somewhere that does not move as the hairline does.
    chartWithHole();
    expect(screen.getByRole('img')).toHaveAccessibleName(
      /price axis shows our median where we have one for that day, and the provider’s baseline where we do not\.$/,
    );
  });

  it('still prints nothing where neither series reached the period', () => {
    /*
     * 12.234 in full, and the half of 12.245 that is not narrowed by any of
     * this. The old fallback here was the middle of the padded domain, drawn as
     * currency; the pointer's own height is no better a source, and neither is
     * anything else. A second real series is not a ruler.
     */
    render(
      <PriceBandChart
        ours={OURS_ONE}
        baseline={[]}
        unsold={[{ key: '2026-08-19', label: '08-19', count: 2 }]}
        currency="USD"
        axis={calendarAxis('day')}
        label="Cheapest fare for LIM to CUZ"
      />,
    );
    const svg = screen.getByRole('img');
    svg.focus();
    fireEvent.keyDown(svg, { key: 'ArrowLeft' });

    expect(screen.getByTestId('time-tag-text')).toHaveTextContent('08-19');
    expect(screen.queryByTestId('price-tag-text')).not.toBeInTheDocument();
    expect(screen.queryByTestId('price-hair')).not.toBeInTheDocument();
    expect(screen.getByTestId('price-readout')).toBeEmptyDOMElement();
    expect(screen.getByTestId('price-readout')).not.toHaveTextContent(/axis|baseline|board/);
  });

  it('does not follow the hand up and down while it falls back', () => {
    /*
     * The objection 12.245 closed, checked against the new source: two very
     * different pointer heights over one date print the same number, and it is
     * the provider's figure for that date rather than anything the reader's arm
     * chose. A fallback that reintroduced the ruler would be the audited bug
     * back with a different justification.
     */
    const svg = chartWithHole();
    fireEvent.pointerMove(svg, { clientX: 744, clientY: 20 });
    const high = screen.getByTestId('price-tag-text').textContent;
    fireEvent.pointerMove(svg, { clientX: 744, clientY: 230 });
    const low = screen.getByTestId('price-tag-text').textContent;

    expect(high).toBe(low);
    expect(high).toBe('$96.00');
  });
});

it('shows the empty-board mark without a legend', () => {
  chart({ unsold: [{ key: '2026-08-18', label: '08-18', count: 2 }] });
  expect(screen.getByTestId('unsold-mark')).toBeInTheDocument();
  expect(screen.queryByText('None on sale')).not.toBeInTheDocument();
  expect(screen.getByRole('img').closest('figure')?.querySelector('figcaption')).toBeNull();
});
