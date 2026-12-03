import type { Bucket, BucketAxis, UnsoldPeriod } from '@/features/airfare/lib/buckets';
import {
  pointerInView,
  tagWidth,
  type AxisTag,
  type ClientBox,
  type PlotSize,
} from '@/shared/lib/chartCrosshair';
import { NO_VALUE, formatMoney } from '@/shared/lib/money';

export { pointerInView, tagWidth };
export {
  clampToTrack,
  priceAxisTag,
  timeAxisTag,
  TAG_CHAR_WIDTH,
  TAG_MIN_WIDTH,
  TAG_PADDING,
  type AxisTag,
  type TagAnchor,
} from '@/shared/lib/chartCrosshair';
export type { ClientBox, PlotSize };

/**
 * The arithmetic behind the price chart's crosshair, kept out of the component.
 *
 * Four questions, none of which needs a browser to answer: where the pointer
 * actually is in the units the drawing is drawn in, which period that is
 * nearest, what that period actually holds, and where a label can sit without
 * hanging off the edge of the plot. The component does the drawing and the
 * event handling; everything a test would want to assert about is here, for the
 * same reason `flightTable.ts` and `series.ts` are.
 */

/* ------------------------------------------ the pointer, in view units -- */

/**
 * A client coordinate in view units, honouring `preserveAspectRatio`.
 *
 * **The drawing does not fill its box, and assuming it does is a scale error
 * rather than an offset.** Both charts carry `preserveAspectRatio` at its
 * default `xMidYMid meet` and the analysis panel hands them a fixed box of its
 * own shape, so the drawing is scaled to fit and centred: blank bars either
 * side of it, or above and below it, that are not part of the plot. Dividing by
 * the box's own width instead of by that scale is off by nothing at the centre
 * and by more the further out the pointer is. Reproduced live in Chrome at the
 * owner's window on 2026-08-22 — chart B in a 1099.2 × 465.44 box with 26.3 px
 * of pillarbox a side: a pointer placed exactly on the leftmost dot read 103.96
 * view units where the dot is drawn at 89.10, the rightmost read 727.81 for a
 * dot at 742.37, and the dot in the middle was exact. A ramp of ±18.2 at the
 * edges of the viewBox with a zero at its centre, which is why it went so long
 * without being noticed.
 *
 * Which way the bars fall depends on the two shapes and not on the chart:
 * a box wider than the drawing pillarboxes and the *x* conversion is the wrong
 * one, a box narrower letterboxes and *y* is. Both are subtracted here, because
 * chart B reads both — `nearestPlaced` picks in two dimensions and `PIN_REACH`
 * is a radius — and because the panel's height is a `clamp()` that crosses
 * from one case to the other as the viewport narrows. Measured on the same day
 * by driving that container query from 300 to 1858 px of stage: chart B
 * letterboxes below about 772 px of chart width and pillarboxes above it, by
 * anything from 3 px a side to 339, and is never square at any width at all.
 *
 * Null for a box with no area, which is what jsdom reports for everything and
 * what a chart in a collapsed panel reports for itself. Placing a crosshair
 * from it would divide by zero.
 */
/**
 * How many view units one client pixel is, for a gesture measured in pixels.
 *
 * A drag is a distance rather than a position, so it wants the scale alone and
 * none of the centring: the bars cancel out over a difference of two client
 * coordinates. It is the same scale all the same, and reaching for the box's
 * width instead is why a drag under-panned by 4.8% at the owner's window and by
 * 11.5% at the narrowest width the panel allows — the frame lagging the hand,
 * which reads as the chart being heavy rather than as arithmetic.
 */
export function viewUnitsPerPixel(box: ClientBox, plot: PlotSize): number {
  return 1 / Math.min(box.width / plot.width, box.height / plot.height);
}

/**
 * The period nearest a horizontal position, by index.
 *
 * Snapping rather than interpolating is the whole reason this exists. The
 * series has gaps — a collector that missed two days leaves two days with no
 * bucket at all — and a readout that floated between periods would print a
 * price for a day nobody looked at. Nearest also means the pointer never has
 * to land on a three-pixel dot to read it.
 *
 * Strictly nearer wins, so a pointer exactly halfway between two periods
 * resolves to the earlier one and stays there instead of flickering as the
 * hand shakes across the midpoint.
 */
export function nearestBucket(positions: number[], x: number): number | null {
  let best: number | null = null;
  let shortest = Number.POSITIVE_INFINITY;
  for (let index = 0; index < positions.length; index += 1) {
    const distance = Math.abs(positions[index] - x);
    if (distance < shortest) {
      shortest = distance;
      best = index;
    }
  }
  return best;
}

/** Everything the chart is drawing at one period, as one object to render. */
export type CrosshairReading = {
  key: string;
  /** The short form the axis uses — `08-18`, `2026 wk 34`, `189–195d ahead`. */
  label: string;
  /** The same period spelled out — both its clocks, or both its lead days. */
  period: string;
  /** Our own band and its middle, or null where only the provider has a figure. */
  ours: { low: number; high: number; middle: number; count: number } | null;
  /** The provider's daily baseline for this period, when it reaches this far back. */
  baseline: number | null;
  /**
   * Boards we asked for in this period that came back with nothing on sale —
   * 12.232. Zero on a period where every look found something, which is the
   * ordinary case and reads as no clause at all.
   */
  unsold: number;
};

/**
 * What sits under the crosshair at one period.
 *
 * Both series are looked up by key rather than by index, because they are not
 * the same length and never have been: the provider ships sixty days of
 * history and our own archive starts the day a route was added, so index 3 of
 * one is not index 3 of the other. A period drawn from only one of them is a
 * real period and gets a reading with the other half null — that is the case
 * the reader most wants named, not hidden. On the lead-time axis that is the
 * common case rather than the edge: 60 of that axis's 91 buckets are lead
 * times our own collector has never reached, and every one of them has to read
 * as "not observed" rather than borrow the figure drawn beside it.
 *
 * The period is spelled by the axis rather than by `periodBounds` — 12.170.
 * A lead-time key names whole days before departure and has no clocks to
 * state, and a chart that assumed a calendar here would caption it with one.
 */
export function readingAt(
  key: string,
  ours: Bucket[],
  baseline: Bucket[],
  axis: BucketAxis,
  unsold: UnsoldPeriod[] = [],
): CrosshairReading | null {
  const mine = ours.find((bucket) => bucket.key === key) ?? null;
  const theirs = baseline.find((bucket) => bucket.key === key) ?? null;
  // A period whose only content is empty boards is still a period the reader
  // can land on — 12.232. It is on the axis because we looked, and a crosshair
  // that vanished over its own mark would be the chart declining to say what
  // the mark meant.
  const none = unsold.find((period) => period.key === key) ?? null;
  if (mine === null && theirs === null && none === null) return null;

  return {
    key,
    label: mine?.label ?? theirs?.label ?? none?.label ?? key,
    period: axis.spell(key),
    ours:
      mine === null
        ? null
        : { low: mine.low, high: mine.high, middle: mine.middle, count: mine.count },
    baseline: theirs?.middle ?? null,
    unsold: none?.count ?? 0,
  };
}

/**
 * The reading as a sentence, for the live region.
 *
 * A crosshair that only draws is a crosshair half the readers of this page
 * cannot use, and an `aria-live` region needs prose rather than a grid. The
 * numbers go through `shared/lib/money` like every other figure in the app,
 * and a period the provider never reached says so with `NO_VALUE` instead of
 * dropping the clause — a missing baseline is a fact about the baseline.
 */
export function readingSentence(reading: CrosshairReading, currency: string): string {
  const parts = [`${reading.label}, ${reading.period}`];

  if (reading.ours === null) {
    /*
     * Two different sentences, because they are two different facts — 12.232.
     * "Nothing of our own observed" is a statement about the collector; a board
     * that came back empty is a statement about the route, and telling a reader
     * the first when the second is true has them believing nobody has looked at
     * a day the provider has already said it has nothing to sell on.
     */
    parts.push(
      reading.unsold > 0
        ? `nothing on sale — ${reading.unsold} board${reading.unsold === 1 ? '' : 's'} came back empty`
        : 'nothing of our own observed',
    );
  } else {
    const { low, high, middle, count } = reading.ours;
    parts.push(
      `${formatMoney(low, currency)} to ${formatMoney(high, currency)}, median ${formatMoney(middle, currency)}, across ${count} observation${count === 1 ? '' : 's'}`,
    );
    // A period can hold both — some looks found a board and some found none —
    // and the second half is not implied by the first.
    if (reading.unsold > 0) {
      parts.push(
        `${reading.unsold} further board${reading.unsold === 1 ? '' : 's'} came back with nothing on sale`,
      );
    }
  }

  parts.push(
    reading.baseline === null
      ? `provider baseline ${NO_VALUE}`
      : `provider baseline ${formatMoney(reading.baseline, currency)}`,
  );

  return `${parts.join('. ')}.`;
}

/* ------------------------------------------------ the price on the axis -- */

/**
 * Which of the two series a price on the axis came from.
 *
 * The chart draws two things that are both money and are not the same
 * measurement: our own median, from however many boards we caught in that
 * period, and the provider's daily baseline — one rounded integer, cheapest
 * only, no airline and no departure time. A plate that prints a figure from
 * either without saying which is a plate that changes meaning by the day and
 * never mentions it.
 */
export type AxisPriceSource = 'ours' | 'baseline';

/** A figure the price axis can name, and the series it was read from. */
export type AxisPrice = { value: number; source: AxisPriceSource };

/**
 * The one price the axis plate shows: ours when we have it, the provider's when
 * we do not.
 *
 * **Ours wins wherever it exists, and there is never a second plate.** Our
 * median is a median of real boards we polled and it is the figure the solid
 * line is drawn at, so where it exists it is the better answer and the axis
 * would be lying by pointing anywhere else. Drawing both at once was rejected:
 * two plates in a 76-unit margin overlap whenever the two series are close,
 * which on this data is most days, and the reader is then looking at two prices
 * with no way to tell which hairline belongs to which.
 *
 * The fallback exists because the alternative shipped and showed nothing. Our
 * archive starts the day a route is watched and the provider ships sixty days
 * behind it, so on most dates of chart A there is no median at all — the plate
 * was absent across nearly the whole series, and a readout that is usually
 * blank is one nobody learns to read. The baseline has a figure on nearly every
 * date. It is a worse number and it is a real one.
 *
 * Null where neither series reached the period. That is the case 12.234 was
 * written for and it is untouched: a period with nothing behind it still gets
 * no horizontal hairline and no plate, because the only remaining source for
 * one would be the pointer's own height.
 */
export function axisPrice(reading: CrosshairReading | null): AxisPrice | null {
  if (reading === null) return null;
  if (reading.ours !== null) return { value: reading.ours.middle, source: 'ours' };
  if (reading.baseline !== null) return { value: reading.baseline, source: 'baseline' };
  return null;
}

/**
 * What to call each series in prose, so the words match the ink.
 *
 * Kept here rather than in the component because the live region, the readout
 * strip and the chart's accessible name all have to say the same thing, and
 * three string literals in three places is how they stop saying it.
 */
export const AXIS_PRICE_WORDS: Record<AxisPriceSource, string> = {
  ours: 'our median',
  baseline: 'the provider’s baseline',
};

/**
 * The axis plate, said out loud.
 *
 * A separate sentence rather than a clause spliced into `readingSentence`,
 * because the two answer different questions: that one reports the period, this
 * one reports what the plate beside the reader's hairline currently is. A
 * period with no figure at all draws no plate, and gets no sentence rather than
 * a sentence about an absent plate — the reading itself already says the
 * period holds nothing.
 */
export function axisPriceSentence(price: AxisPrice | null, currency: string): string {
  if (price === null) return '';
  return `Price axis shows ${AXIS_PRICE_WORDS[price.source]}, ${formatMoney(price.value, currency)}.`;
}

/** SVG font size for a 12 CSS-pixel label, bounded by the existing axis row. */
export function axisFontSize(viewWidth: number, frameWidth: number, maximum: number): number {
  return frameWidth > 0 ? Math.min(maximum, Math.max(10, (12 * viewWidth) / frameWidth)) : 12;
}

/**
 * The widest money figure this chart is expected to print, in view units.
 *
 * Used to size the left padding rather than guessed at. `S/12,458.00` is the
 * pessimistic case — a five-figure fare in the currency whose symbol is two
 * characters — and everything narrower fits behind it.
 */
export const WIDEST_PRICE_LABEL = 'S/12,458.00';

/** How much left margin a price axis needs to hold its own labels. */
export function marginForPrices(gap: number): number {
  return tagWidth(WIDEST_PRICE_LABEL) + gap;
}

/**
 * Where the glyphs actually land, given the anchor they are drawn with.
 *
 * The point of having this at all is that a test can assert the plate contains
 * its label. jsdom has no `getBBox`, so the rendered box cannot be measured
 * there — but the placement is pure arithmetic, and arithmetic is exactly what
 * a test can pin.
 */
export function labelSpan(tag: AxisTag, textWidth: number): { from: number; to: number } {
  if (tag.anchor === 'start') return { from: tag.textX, to: tag.textX + textWidth };
  if (tag.anchor === 'end') return { from: tag.textX - textWidth, to: tag.textX };
  return { from: tag.textX - textWidth / 2, to: tag.textX + textWidth / 2 };
}

/** Whether a label of this width fits on its own plate. */
export function tagHoldsLabel(tag: AxisTag, textWidth: number): boolean {
  const span = labelSpan(tag, textWidth);
  return span.from >= tag.x && span.to <= tag.x + tag.width;
}
