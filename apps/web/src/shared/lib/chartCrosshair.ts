/** A box as `getBoundingClientRect` reports it. */
export type ClientBox = { left: number; top: number; width: number; height: number };

/** The drawing's own viewBox size. */
export type PlotSize = { width: number; height: number };

/**
 * Convert a client coordinate into SVG view units while honouring the default
 * `preserveAspectRatio="xMidYMid meet"` letterbox or pillarbox bars.
 */
export function pointerInView(
  box: ClientBox,
  plot: PlotSize,
  clientX: number,
  clientY: number,
): { x: number; y: number } | null {
  if (box.width <= 0 || box.height <= 0 || plot.width <= 0 || plot.height <= 0) return null;
  const scale = Math.min(box.width / plot.width, box.height / plot.height);
  return {
    x: (clientX - box.left - (box.width - plot.width * scale) / 2) / scale,
    y: (clientY - box.top - (box.height - plot.height * scale) / 2) / scale,
  };
}

/** Pick a real observation; an exact tie stays on the earlier point. */
export function nearestPointIndex(
  points: readonly { timestamp: string }[],
  timestamp: string,
): number | null {
  const target = Date.parse(timestamp);
  if (!Number.isFinite(target)) return null;

  let best: number | null = null;
  let shortest = Number.POSITIVE_INFINITY;
  for (let index = 0; index < points.length; index += 1) {
    const at = Date.parse(points[index].timestamp);
    if (!Number.isFinite(at)) continue;
    const distance = Math.abs(at - target);
    if (distance < shortest) {
      best = index;
      shortest = distance;
    }
  }
  return best;
}

/**
 * Where a label pinned to a hairline starts, so the box stays inside the plot.
 *
 * Centred on the hairline until one end would leave the track, then flush
 * against that end. The alternative was to let the box overhang and rely on
 * the SVG clipping it, which loses the digits that matter: the first period on
 * the axis is exactly the one whose label would be cut in half.
 *
 * A track too short for the box returns its start rather than a negative
 * offset — a label wider than the space it labels is a layout problem, and
 * pushing it off the left edge would not report it.
 */
export function clampToTrack(centre: number, size: number, start: number, end: number): number {
  if (end - start <= size) return start;
  return Math.min(Math.max(centre - size / 2, start), end - size);
}

/* --------------------------------------------------------------- the tags -- */

/**
 * How wide a label is, near enough to draw a plate behind it.
 *
 * Six view units a character, measured against the 10px axis font in a
 * 760-unit viewBox. Checked in a browser afterwards: `07-27` is predicted at
 * 30 units and its real `getBBox().width` is 29.5, so the estimate is sound
 * and there is no reason to reach for `getComputedTextLength` — which jsdom
 * does not implement, and which would force a measure-then-draw pass on a
 * value that moves with every pointer event.
 */
export const TAG_CHAR_WIDTH = 6;

/** A floor, so a two-character label still gets a plate rather than a sliver. */
export const TAG_MIN_WIDTH = 40;

/** Breathing room either side of the glyphs. */
export const TAG_PADDING = 10;

export function tagWidth(label: string): number {
  return Math.max(TAG_MIN_WIDTH, label.length * TAG_CHAR_WIDTH + TAG_PADDING);
}

export type TagAnchor = 'start' | 'middle' | 'end';

/**
 * A plate and the label that sits on it, as one object.
 *
 * The two travel together because separating them is how this went wrong the
 * first time: the plate was placed for a centred label while the label was
 * drawn end-anchored, and the leading `0` of `07-27` was painted nine units
 * outside the plate onto the dark plot, where it was invisible. Measured in
 * the live SVG — plate 466.9→506.9, glyphs 457.6→487.1. A caller that takes
 * `x`, `width`, `textX` and `anchor` from one function cannot reintroduce that
 * mismatch by changing one of them.
 */
export type AxisTag = {
  /** Left edge of the plate. */
  x: number;
  width: number;
  /** Where the label is anchored — only meaningful together with `anchor`. */
  textX: number;
  /** The anchor the label must actually be drawn with. */
  anchor: TagAnchor;
};

/**
 * The tag pinned to the time axis, centred on the hairline.
 *
 * Centred plate, centred label: the two agree by construction, and centring is
 * also what keeps the tag on the plot at the ends of the series, where a plate
 * hung from the hairline would slide off. The clamping is `clampToTrack`'s, so
 * the first and last periods get a whole label rather than a bisected one.
 */
export function timeAxisTag(
  centre: number,
  label: string,
  start: number,
  end: number,
  fontScale = 1,
): AxisTag {
  const width = tagWidth(label) * fontScale;
  const x = clampToTrack(centre, width, start, end);
  return { x, width, textX: x + width / 2, anchor: 'middle' };
}

/**
 * The tag pinned to the price axis, filling the margin left of the plot.
 *
 * Right-aligned against a fixed edge rather than centred on a hairline,
 * because this one does not travel along its axis — the pointer moves it up
 * and down, never sideways, so the plate can simply fill the margin. That is
 * why this tag survived the anchor mix-up that broke the time one.
 *
 * The margin has to be wide enough for the widest figure the chart can print,
 * and that is a currency question rather than a layout one: this app's default
 * origin is Lima, `formatMoney` writes soles as `S/`, and a long-haul fare in
 * soles is `S/4,580.00` — eleven glyphs where a dollar fare of the same route
 * is nine. A plate sized for `$139.00` clips the `S` off the front of that and
 * paints it outside the viewBox, which is the reported time-axis bug wearing a
 * different hat. So the plate reports the width it needs and the caller is
 * expected to have left it that much room; `marginForPrices` is how the
 * viewport works that out.
 */
export function priceAxisTag(right: number, label: string, fontScale = 1): AxisTag {
  const width = tagWidth(label) * fontScale;
  // A long price can extend into the plot without clipping its currency or moving the axis.
  const x = Math.max(0, right - width);
  return { x, width, textX: x + width - 2 * fontScale, anchor: 'end' };
}
