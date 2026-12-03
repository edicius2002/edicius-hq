import { useId, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

import { useChartWheelZoom } from '../hooks/useChartWheelZoom';
import { clampViewport, fullViewport, zoomAt, type Viewport } from '../lib/viewport';
import { useIsNarrow } from '@/app/layout/useIsNarrow';
import type { Bucket, BucketAxis, UnsoldPeriod } from '@/features/airfare/lib/buckets';
import { contiguousRuns, spanOf } from '@/features/airfare/lib/buckets';
import { niceTicks } from '@/features/airfare/lib/scales';
import {
  AXIS_PRICE_WORDS,
  axisFontSize,
  axisPrice,
  axisPriceSentence,
  clampToTrack,
  nearestBucket,
  marginForPrices,
  pointerInView,
  priceAxisTag,
  readingAt,
  readingSentence,
  timeAxisTag,
  viewUnitsPerPixel,
} from '@/features/airfare/lib/crosshair';
import { formatMoney } from '@/shared/lib/money';
import { useElementSize } from '@/shared/lib/useElementSize';

import { CrosshairLabel } from '@/shared/ui/CrosshairLabel';
import styles from './PriceBandChart.module.css';

/**
 * The gap between the price plate and the plot it labels.
 *
 * Left padding is derived from it rather than chosen: the margin has to hold
 * the widest figure `formatMoney` can print for a watched route, and at 62 —
 * the value this chart shipped with — it did not. `S/4,580.00` is an ordinary
 * long-haul fare from this app's default origin and needs 70 units against the
 * 52 that were there, so its leading `S` was painted outside the viewBox. The
 * plot loses 22 units of width to the fix, about 3%, which is a cheap price
 * for never clipping a price.
 */
const PRICE_GAP = 8;

/** The bottom margin holds the empty-board rail and the date labels. */
const VIEW = {
  width: 760,
  height: 284,
  pad: { top: 14, right: 16, bottom: 48, left: marginForPrices(PRICE_GAP) },
};

/** Match the departure plot's height when the two charts share wide columns. */
const WIDE_VIEW_HEIGHT = 308;

/**
 * The horizontal units this chart is drawn in when its box is narrow.
 *
 * On a phone the width and height keep their original proportions. In a wide
 * column the taller 760×308 view fills the same stage as the departure chart.
 * The plot floor, rail and axis plates derive from that view's height.
 *
 * Measured on a 360px phone before this existed: the figure is 223px wide, so
 * 760 units mapped at 0.293 and the ink stood 73px tall inside a 125px box.
 * The box was not the constraint and never had been — a plot drawn to its own
 * aspect from its width does not get taller when its box does. 505 units map
 * the same 223px at 0.442, which draws the ink at about 110px: half again as
 * large, in the box it already had.
 *
 * 505 is derived from that box. The drawing is `VIEW.height` units tall, so it
 * fills a 125px box when `223 / width = 125 / 284` — width 506, rounded down so
 * the height binds a pixel before the width does and nothing is letterboxed
 * sideways.
 */
const COMPACT_VIEW_WIDTH = 505;

/**
 * The width below which the compact geometry is used, in CSS pixels of figure.
 *
 * Not a viewport breakpoint: this chart is given its width by whatever panel
 * holds it, and the question here is only ever "how many pixels do I have".
 * 400 sits above the 223px a 360px phone leaves and below the ~700px the
 * narrowest desktop column gives.
 */
const COMPACT_BELOW_PX = 400;

/**
 * How close two x-axis labels may come before one of them is dropped.
 *
 * The widest label this axis prints is a lead-time range — `189–195d ahead`, 13
 * glyphs at `TAG_CHAR_WIDTH` — so 90 units is a label's own width and a little
 * air. Labelling by spacing rather than by "every nth key" is what keeps the
 * axis readable now that it is a measure: with keys spaced by time, every nth
 * key can be two labels on top of each other in one place and none at all in
 * the next.
 */
const LABEL_MIN_SPACING = 90;

/** Keep room for the wider labels used by the compact view. */
const COMPACT_LABEL_MIN_SPACING = 162;

/** Resolve an absolute date window against the history currently available. */
function historyViewport(window: Viewport | null, firstDay: number, frameDays: number): Viewport {
  if (!window) return fullViewport(frameDays);
  return clampViewport({ start: window.start - firstDay, span: window.span }, frameDays, 1);
}

type PriceBandChartProps = {
  ours: Bucket[];
  baseline: Bucket[];
  /**
   * Periods we looked at and found nothing on sale in — 12.232. Optional, and
   * an empty list is the ordinary case; a chart handed none simply draws no
   * rail, exactly as it did before the distinction existed.
   */
  unsold?: UnsoldPeriod[];
  currency: string;
  /**
   * What the x axis is a chart of — 12.170. The geometry below is the same
   * whether the buckets are calendar periods or days before departure; the
   * axis supplies the words and the direction.
   */
  axis: BucketAxis;
  label: string;
};

/** A shared empty list, so a chart handed no unsold periods does not rebuild its geometry every render. */
const EMPTY_UNSOLD: UnsoldPeriod[] = [];

/**
 * What a route has cost, period by period: a band and a middle, with the
 * provider's own history behind it.
 *
 * **Two series that mean different things, drawn so they cannot be confused.**
 * The filled band and its solid line are our own observations — the range and
 * median of the cheapest fare within each period. The dashed line behind is
 * what the provider says the route usually costs: one rounded integer per day,
 * cheapest-only, with no airline and no departure time. Merging them into one
 * line would quietly change what the line measures, which is the mistake this
 * feature has refused to make since a second provider was measured and dropped.
 *
 * A band rather than a single minimum, because the two move for different
 * reasons: a period where the expensive itineraries sold out reads exactly like
 * a quiet one if all you plot is the cheapest.
 *
 * **Two axes, one chart — 12.170.** The buckets arrive already gathered, and
 * whether they were gathered by the day we looked or by how far ahead of
 * departure the price was seen is `axis`'s business rather than this file's.
 * Everything that differs between the two views is in that object: what one
 * bucket is called, how a key is spelled out under the crosshair, and which
 * way the axis runs. Forking this component instead would have meant two
 * copies of the crosshair, and the two bugs 12.61 and 12.62 record were both
 * in the crosshair.
 *
 * SVG, so every period is a node a test can find and a screen reader can read
 * — decision 12.12, the same choice as the rest of this feature's charts. The
 * crosshair is drawn into the same SVG for that reason: on a canvas it would
 * be pixels, and the price under the pointer is a number somebody may want to
 * copy or hear read out.
 */
export function PriceBandChart({
  ours,
  baseline,
  unsold = EMPTY_UNSOLD,
  currency,
  axis,
  label,
}: PriceBandChartProps) {
  const span = useMemo(() => spanOf(ours, baseline), [ours, baseline]);
  const [cursor, setCursor] = useState<string | null>(null);
  const help = useId();
  const status = useId();

  /*
   * The figure measures itself and picks its horizontal units from what it
   * finds — see `COMPACT_VIEW_WIDTH`.
   *
   * Measured rather than handed a breakpoint, because the question this answers
   * is "how many pixels do I have", and the panel that holds this chart is not
   * the viewport. It also means the chart is right at every width rather than
   * at two.
   *
   * Zero is the width before the first measurement, and in jsdom it is the
   * width always — `ResizeObserver` is stubbed there — so the desktop geometry
   * is what every existing test keeps seeing.
   */
  const [frame, frameSize] = useElementSize<HTMLElement>(span !== null);
  // Edge-to-edge phones can now give this plot more than 400px. Keep their
  // geometry consistent across the mobile range; retain the desktop fallback.
  const narrow = useIsNarrow();
  const compact = narrow || (frameSize.width > 0 && frameSize.width < COMPACT_BELOW_PX);
  const viewWidth = compact ? COMPACT_VIEW_WIDTH : VIEW.width;
  const viewHeight = narrow ? viewWidth * 0.75 : compact ? VIEW.height : WIDE_VIEW_HEIGHT;
  const plotBottom = viewHeight - VIEW.pad.bottom - (narrow ? 8 : 0);
  /** Where a period whose boards came back empty is marked, just under the plot floor. */
  const railY = plotBottom + 7;
  const fontSize = axisFontSize(viewWidth, frameSize.width, 18);
  const fontScale = fontSize / 10;
  const tagHeight = fontSize + 5;
  const axisBaseline = viewHeight - (narrow ? 6 : 4);
  const timeTop = axisBaseline - (fontSize + 1);
  const labelMinSpacing = compact ? COMPACT_LABEL_MIN_SPACING : LABEL_MIN_SPACING;

  const keys = useMemo(
    () =>
      [...new Set([...baseline, ...ours, ...unsold].map((entry) => entry.key))].sort(axis.order),
    [ours, baseline, unsold, axis],
  );
  const firstDay = keys.length ? axis.position(keys[0]) : 0;
  const frameDays = keys.length ? axis.position(keys[keys.length - 1]) - firstDay : 0;
  // Store the absolute start day so a background backfill cannot shift a zoomed reading.
  const [windowDays, setWindowDays] = useState<Viewport | null>(null);
  const drag = useRef<{ pointer: number; x: number; start: number; span: number } | null>(null);
  const visible = historyViewport(windowDays, firstDay, frameDays);
  const from = firstDay + visible.start;
  const to = from + visible.span;
  const clipId = useId();
  const svg = useChartWheelZoom(
    span !== null && frameDays > 1,
    { width: viewWidth, height: viewHeight, pad: VIEW.pad },
    (factor, anchor) => {
      drag.current = null;
      setWindowDays((previous) => {
        const held = historyViewport(previous, firstDay, frameDays);
        const next = zoomAt(held, frameDays, factor, anchor, 1);
        return next.span === frameDays ? null : { start: firstDay + next.start, span: next.span };
      });
    },
  );

  const geometry = useMemo(() => {
    if (!span || ours.length + baseline.length === 0) return null;
    // Never anchored at zero: a fare that moved from 620 to 640 is a real
    // move, and a zero-based axis would draw it as a flat line.
    const padding = Math.max((span.high - span.low) * 0.12, span.high * 0.02, 1);
    const low = Math.max(0, span.low - padding);
    const high = span.high + padding;

    const inner = {
      width: viewWidth - VIEW.pad.left - VIEW.pad.right,
      height: plotBottom - VIEW.pad.top,
    };

    /*
     * Placed by when a period is, never by where it falls in the list — 12.231.
     *
     * Spacing by index made a fortnight the collector was down the same width
     * as a one-day step, and gave a period neither series reached no width at
     * all: the two observations either side of an outage were joined by a
     * segment indistinguishable from any other. The axis is in days now, taken
     * from `axis.position`, so the distance across a gap is the gap. It is the
     * same measure on both readings — calendar days from the epoch, or days
     * before departure counted backwards — which is what lets one component
     * keep drawing both.
     *
     * A hole is still a hole: `contiguousRuns` below breaks a line wherever a
     * period on the axis has no figure in that series, and a stretch with no
     * period on the axis at all is now plainly as wide as it was long.
     */
    const visibleKeys = keys.filter((key) => {
      const day = axis.position(key);
      return day >= from && day <= to;
    });
    const x = (key: string) =>
      VIEW.pad.left +
      (to === from ? inner.width / 2 : ((axis.position(key) - from) / (to - from)) * inner.width);
    const y = (value: number) =>
      VIEW.pad.top + (1 - (value - low) / (high - low || 1)) * inner.height;
    /*
     * A path per run of neighbouring buckets, never one path across the lot.
     *
     * A period nobody observed is a hole in a series, and a single `d` drawn
     * straight through it claims the fare moved evenly across a stretch we
     * never looked at. Two subpaths in one `d` leave the hole as a hole, which
     * is the honest drawing and the one the lead-time axis needs — our own
     * archive reaches 31 of that axis's 91 buckets, so most of it is a period
     * we have no figure for.
     */
    const line = (series: Bucket[], pick: (bucket: Bucket) => number) =>
      contiguousRuns(keys, series)
        .map((run) =>
          run
            .map(
              (bucket, index) =>
                `${index ? 'L' : 'M'}${x(bucket.key).toFixed(1)},${y(pick(bucket)).toFixed(1)}`,
            )
            .join(''),
        )
        .join('');

    const band = contiguousRuns(keys, ours)
      .filter((run) => run.length > 1)
      .map(
        (run) =>
          `${run
            .map(
              (bucket, index) =>
                `${index ? 'L' : 'M'}${x(bucket.key).toFixed(1)},${y(bucket.high).toFixed(1)}`,
            )
            .join('')}${run
            .slice()
            .reverse()
            .map((bucket) => `L${x(bucket.key).toFixed(1)},${y(bucket.low).toFixed(1)}`)
            .join('')}Z`,
      )
      .join('');

    /*
     * Round numbers inside the padded band, never the padded band's own ends —
     * 12.233. Those ends are geometry: the domain is stretched by a padding
     * term so the extremes are not drawn on the frame. Printing them as money
     * turned that padding into three fares nobody was quoted, in the same
     * format as the fares that were. `niceTicks` states the whole argument.
     */
    const ticks = niceTicks(low, high);

    /*
     * As many x labels as fit without touching, at their own true positions.
     *
     * Two labels — the first key and the last — was all this axis carried, and
     * on an axis spaced by index that was almost defensible because the middle
     * held no information. On one spaced by time it is the opposite: the middle
     * is where the reader sees that a stretch is a fortnight rather than a day,
     * and two end labels are not enough to read a distance from.
     */
    // A zoom into a gap still has calendar bounds, even when it has no selectable readings.
    const tickKeys =
      visibleKeys.length === 0 && axis.unit.one === 'day'
        ? [...new Set([Math.ceil(from), Math.floor(to)])].map((day) =>
            new Date(Date.UTC(1970, 0, day + 1)).toISOString().slice(0, 10),
          )
        : visibleKeys;
    const labelled: string[] = [];
    let lastLabelX = Number.NEGATIVE_INFINITY;
    for (const key of tickKeys) {
      if (x(key) - lastLabelX < labelMinSpacing) continue;
      labelled.push(key);
      lastLabelX = x(key);
    }
    // The last period is the one a reader looks for first — it is where the
    // series ends — so it is labelled even if that means dropping the label
    // before it.
    const last = tickKeys.at(-1);
    if (last !== undefined && labelled.at(-1) !== last) {
      if (labelled.length > 0 && x(last) - x(labelled.at(-1)!) < labelMinSpacing) labelled.pop();
      labelled.push(last);
    }

    const visibleKeySet = new Set(visibleKeys);
    return {
      points: ours.filter((bucket) => visibleKeySet.has(bucket.key)),
      holes: unsold.filter((period) => visibleKeySet.has(period.key)),
      x,
      y,
      low,
      high,
      keys: visibleKeys,
      positions: visibleKeys.map((key) => x(key)),
      band,
      ours: line(ours, (b) => b.middle),
      baseline: line(baseline, (b) => b.middle),
      dateTicks: labelled.map((key) => {
        const label =
          [...ours, ...baseline, ...unsold].find((entry) => entry.key === key)?.label ??
          axis.compact(key);
        const bounds = timeAxisTag(
          x(key),
          label,
          VIEW.pad.left,
          viewWidth - VIEW.pad.right,
          fontScale,
        );
        return { key, label, bounds };
      }),
      ticks,
      /** What was actually observed, as opposed to the frame it is drawn in. */
      observed: span,
    };
  }, [
    span,
    ours,
    baseline,
    unsold,
    axis,
    keys,
    from,
    to,
    viewWidth,
    plotBottom,
    labelMinSpacing,
    fontScale,
  ]);

  // A zoom or refresh can remove the selected date or change its index.
  const cursorIndex = cursor === null ? -1 : (geometry?.keys.indexOf(cursor) ?? -1);
  const active = cursorIndex >= 0 ? cursorIndex : null;
  const reading =
    geometry && active !== null
      ? readingAt(geometry.keys[active], ours, baseline, axis, unsold)
      : null;

  if (!geometry) {
    return <p className={styles.empty}>No observations yet</p>;
  }

  const unit = axis.unit.one;

  /*
   * The observed span, not the padded one — 12.233. `geometry.low` and
   * `geometry.high` are the frame the plot is drawn inside, and since the
   * padding term is a tenth of the range they are two figures nobody was ever
   * quoted. This sentence is where a reader who cannot see the plot learns what
   * the route actually cost, so it states the range the data has.
   */
  /*
   * And what the plate on the price axis is, in words rather than in ink.
   *
   * The plate reads one series on some dates and the other on the rest — see
   * `axisPrice` — so a reader who cannot see which of the two treatments it is
   * wearing needs the rule stated somewhere that does not move. Stated here
   * because it is a property of the chart rather than of the period under the
   * hairline: a name that rewrote itself on every pointer move would be a live
   * region wearing an accessible name's clothes, and the live region below
   * already says which series each individual reading came from.
   *
   * Only where there is a baseline to fall back to. On a chart drawn from our
   * own observations alone the sentence describes a case that cannot arise, and
   * a screen reader hears the accessible name in full before anything else.
   */
  const accessibleName =
    `${label}. ${ours.length} ${ours.length === 1 ? axis.unit.one : axis.unit.many} observed, from ${formatMoney(geometry.observed.low, currency)} to ${formatMoney(geometry.observed.high, currency)}.` +
    (baseline.length > 0
      ? ` The price axis shows ${AXIS_PRICE_WORDS.ours} where we have one for that ${unit}, and ${AXIS_PRICE_WORDS.baseline} where we do not.`
      : '');

  const hairX = active === null ? 0 : geometry.positions[active];
  /*
   * The horizontal hairline sits on the period's own median — the number the
   * solid line is drawn at — for the pointer and the keyboard alike, 12.245.
   *
   * It used to sit wherever the pointer was, and the plate beside it printed
   * that height as money. That made the plate a ruler: a reader sweeping across
   * the chart at a constant height read the same invented fare on every day of
   * the series, in the same format as the fares that were quoted. Snapping it to
   * the series is what turns the two hairlines from a measuring instrument into
   * a readout — move along the chart and the plate says what each day actually
   * cost.
   *
   * **On a period with no median of ours it now sits on the provider's
   * baseline, labelled as the provider's.** That is `axisPrice`'s rule and it
   * is the one thing about this plate that has changed: the source is still a
   * series, and the pointer's height is still not one of the candidates. Our
   * archive is young and the provider ships sixty days behind it, so the median
   * is missing on most dates of this chart — the plate was absent across nearly
   * the whole series, which is a readout nobody learns to read. The baseline
   * has a figure on nearly every date; it is the worse number and it is a real
   * one, and it is named in the live region. What is new is that it reaches
   * the axis, and that the plate says whose it is.
   *
   * Still null where neither series reached the period — 12.234 in full, for
   * the pointer and the keyboard alike. The old fallback there was the middle
   * of the padded domain, which printed the halfway point of an invented range
   * as currency; the pointer's own height is no better a source for it, and
   * neither is anything else. Nothing is drawn: no horizontal hair, no plate.
   */
  const hairPrice = axisPrice(reading);
  const hairY = hairPrice === null ? null : geometry.y(hairPrice.value);
  const priceTagY = hairY === null ? 0 : clampToTrack(hairY, tagHeight, VIEW.pad.top, plotBottom);
  const priceTag = priceAxisTag(
    VIEW.pad.left - PRICE_GAP,
    hairPrice === null ? '' : formatMoney(hairPrice.value, currency),
    fontScale,
  );
  /*
   * The plate wears the series it reads, in the grammar this chart already
   * teaches — the solid accent line and its filled plate, the muted dashed
   * baseline and a plate outlined in the same dash. Two words would say it
   * better and there is no room for them: the margin is 76 view units, which
   * `S/12,458.00` fills on its own. So the ink carries the attribution and the
   * words carry it everywhere ink cannot be read — the accessible name states
   * the rule, and the live region names the series on every reading.
   */
  const fromBaseline = hairPrice?.source === 'baseline';
  const timeTag = timeAxisTag(
    hairX,
    reading?.label ?? '',
    VIEW.pad.left,
    viewWidth - VIEW.pad.right,
    fontScale,
  );

  /** Pointer position in the units the viewBox is drawn in, never in pixels. */
  const trackPointer = (event: PointerEvent<SVGSVGElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const at = pointerInView(
      box,
      { width: viewWidth, height: viewHeight },
      event.clientX,
      event.clientY,
    );
    if (at === null) return;
    // Only the horizontal position is read. The pointer's height no longer
    // decides anything on this chart — 12.245 — so `y` is computed and
    // discarded rather than being a second thing to keep right.
    //
    // A view may letterbox when its box has a different aspect ratio. Subtract
    // that margin before picking the nearest bucket, including on phones where
    // the view uses its compact dimensions.
    const index = nearestBucket(geometry.positions, at.x);
    setCursor(index === null ? null : geometry.keys[index]);
  };

  const step = (event: KeyboardEvent<SVGSVGElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    // Otherwise the arrow scrolls the page out from under the chart the reader
    // is trying to read.
    event.preventDefault();
    const forward = event.key === 'ArrowRight';
    // Arriving from nothing, the first press lands on the end the reader is
    // moving away from: right starts at the oldest period, left at the newest.
    const from = active ?? (forward ? -1 : geometry.keys.length);
    const next = Math.min(Math.max(from + (forward ? 1 : -1), 0), geometry.keys.length - 1);
    setCursor(geometry.keys[next] ?? null);
  };

  return (
    <figure className={styles.figure} ref={frame}>
      <div className={styles.plotArea}>
        <svg
          ref={svg}
          className={styles.chart}
          data-zoomed={visible.span < frameDays || undefined}
          style={{ fontSize }}
          viewBox={`0 0 ${viewWidth} ${viewHeight}`}
          role="img"
          tabIndex={0}
          aria-label={accessibleName}
          aria-describedby={`${help} ${status}`}
          onPointerDown={(event) => {
            if (event.button !== 0 || event.pointerType === 'touch' || visible.span >= frameDays)
              return;
            drag.current = {
              pointer: event.pointerId,
              x: event.clientX,
              start: from,
              span: visible.span,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
            setCursor(null);
          }}
          onPointerMove={(event) => {
            const held = drag.current;
            if (!held || held.pointer !== event.pointerId) return trackPointer(event);
            const box = event.currentTarget.getBoundingClientRect();
            if (!box.width || !box.height) return;
            const dx =
              (event.clientX - held.x) *
              viewUnitsPerPixel(box, { width: viewWidth, height: viewHeight });
            const days = (dx * held.span) / (viewWidth - VIEW.pad.left - VIEW.pad.right);
            const next = historyViewport(
              { start: held.start - days, span: held.span },
              firstDay,
              frameDays,
            );
            setWindowDays({ start: firstDay + next.start, span: next.span });
          }}
          onPointerUp={(event) => {
            if (drag.current?.pointer === event.pointerId) drag.current = null;
            if (narrow && event.pointerType === 'touch') trackPointer(event);
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
          onPointerCancel={() => {
            drag.current = null;
          }}
          onPointerLeave={(event) => {
            if (!narrow || event.pointerType !== 'touch') setCursor(null);
          }}
          onKeyDown={step}
          onBlur={() => setCursor(null)}
        >
          {geometry.ticks.map((value) => (
            <g key={value}>
              <line
                x1={VIEW.pad.left}
                x2={viewWidth - VIEW.pad.right}
                y1={geometry.y(value)}
                y2={geometry.y(value)}
                className={styles.grid}
              />
              <text
                x={
                  priceAxisTag(VIEW.pad.left - PRICE_GAP, formatMoney(value, currency), fontScale)
                    .textX
                }
                y={geometry.y(value) + fontSize / 3}
                className={`${styles.axis} ${styles.tagEnd}`}
              >
                {formatMoney(value, currency)}
              </text>
            </g>
          ))}

          {/* The floor the empty-board marks hang under, so the rail is a place rather than loose glyphs. */}
          <line
            x1={VIEW.pad.left}
            x2={viewWidth - VIEW.pad.right}
            y1={plotBottom}
            y2={plotBottom}
            className={styles.floor}
          />

          <defs>
            <clipPath id={clipId}>
              <rect
                x={VIEW.pad.left}
                y={0}
                width={viewWidth - VIEW.pad.left - VIEW.pad.right}
                height={viewHeight}
              />
            </clipPath>
          </defs>
          <g clipPath={`url(#${clipId})`}>
            {geometry.baseline ? (
              <path d={geometry.baseline} className={styles.baseline} aria-hidden="true" />
            ) : null}
            {geometry.band ? (
              <path
                d={geometry.band}
                className={styles.band}
                aria-hidden="true"
                data-testid="ours-band"
              />
            ) : null}
            {geometry.ours ? (
              <path
                d={geometry.ours}
                className={styles.middle}
                aria-hidden="true"
                data-testid="ours-line"
              />
            ) : null}
          </g>

          {geometry.points.map((bucket) => (
            <g key={bucket.key} className={styles.point}>
              <desc>
                {bucket.label}: {formatMoney(bucket.low, currency)}–
                {formatMoney(bucket.high, currency)}, median {formatMoney(bucket.middle, currency)}{' '}
                across {bucket.count} observation
                {bucket.count === 1 ? '' : 's'}
              </desc>
              <circle cx={geometry.x(bucket.key)} cy={geometry.y(bucket.middle)} r={3} />
            </g>
          ))}

          {/*
          A period we looked at and found nothing on sale in — 12.232. Under
          the plot floor rather than on it, because a mark inside the plot at
          any height is a price, and "there were no fares" is the one thing that
          must not be drawn as one. A blank stretch of axis beside it means
          something different and now says so by being as wide as it is long:
          nobody looked.
        */}
          {geometry.holes.map((period) => (
            <g key={period.key} className={styles.hole} data-testid="unsold-mark">
              <desc>
                {period.label}: nothing on sale — {period.count} board
                {period.count === 1 ? '' : 's'} came back empty
              </desc>
              <rect
                x={geometry.x(period.key) - 1.6}
                y={railY - 1.6}
                width={3.2}
                height={3.2}
                className={styles.unsold}
              />
            </g>
          ))}

          {geometry.dateTicks.map(({ key, label, bounds }) => {
            if (
              reading &&
              bounds.x < timeTag.x + timeTag.width &&
              bounds.x + bounds.width > timeTag.x
            ) {
              return null;
            }
            return (
              <text
                key={key}
                x={bounds.textX}
                y={axisBaseline}
                className={`${styles.axis} ${styles.tagMiddle}`}
              >
                {label}
              </text>
            );
          })}

          {/*
          The crosshair itself, last so it sits over both series, and
          `aria-hidden` because everything it says is said in words in the live
          region below — a screen reader that walked these nodes would hear the
          same numbers twice, once as geometry.
        */}
          {reading ? (
            <g className={styles.crosshair} aria-hidden="true" data-testid="crosshair">
              <line
                x1={hairX}
                x2={hairX}
                y1={VIEW.pad.top}
                y2={railY + 5}
                className={styles.hair}
              />
              {hairY === null || hairPrice === null ? null : (
                <>
                  <line
                    x1={VIEW.pad.left}
                    x2={viewWidth - VIEW.pad.right}
                    y1={hairY}
                    y2={hairY}
                    className={`${styles.hair}${fromBaseline ? ` ${styles.hairBaseline}` : ''}`}
                    data-testid="price-hair"
                    data-source={hairPrice.source}
                  />
                  <CrosshairLabel
                    tag={priceTag}
                    y={priceTagY}
                    height={tagHeight}
                    plateId="price-tag-plate"
                    textId="price-tag-text"
                    source={hairPrice.source}
                  >
                    {formatMoney(hairPrice.value, currency)}
                  </CrosshairLabel>
                  {/*
                  The dot where the two hairlines cross, so they meet on a mark
                  rather than in mid-air. Ours is the filled accent ring the
                  solid line already carries; the provider's is a hollow muted
                  one, smaller, matching the dash it sits on. Which is drawn
                  follows the plate rather than the data, because a period with
                  a median of ours reads that median whether or not the provider
                  reached it too — one crossing, one mark.
                */}
                  {fromBaseline ? (
                    <circle
                      cx={hairX}
                      cy={hairY}
                      r={3.5}
                      className={styles.markerBaseline}
                      data-testid="baseline-marker"
                    />
                  ) : (
                    <circle cx={hairX} cy={hairY} r={4.5} className={styles.marker} />
                  )}
                </>
              )}

              <CrosshairLabel
                tag={timeTag}
                y={timeTop}
                height={tagHeight}
                plateId="time-tag-plate"
                textId="time-tag-text"
              >
                {reading.label}
              </CrosshairLabel>
            </g>
          ) : null}
        </svg>

        <p
          className={`${styles.readout} ${reading?.ours ? '' : styles.readoutIdle}`}
          aria-hidden="true"
          data-testid="price-readout"
        >
          {reading?.ours && (
            <>
              <span>min {formatMoney(reading.ours.low, currency)}</span>
              <span className={styles.onAxis}>
                median {formatMoney(reading.ours.middle, currency)}
              </span>
              <span>max {formatMoney(reading.ours.high, currency)}</span>
            </>
          )}
        </p>
      </div>

      <p id={help} className={styles.srOnly}>
        Left and right arrow keys move the crosshair one {unit} at a time and read out that
        period&rsquo;s figures. Scroll over the plot to zoom around the pointer. When zoomed in,
        drag left or right to move through the dates.
      </p>
      <p id={status} className={styles.srOnly} role="status">
        {reading === null
          ? ''
          : `${readingSentence(reading, currency)} ${axisPriceSentence(hairPrice, currency)}`.trim()}
      </p>
    </figure>
  );
}
