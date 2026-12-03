import { describe, expect, it } from 'vitest';

import { niceTicks, observedEnds, ticksClear } from '@/features/airfare/lib/scales';

describe('niceTicks', () => {
  it('labels the real horizon at round numbers instead of at the padding term', () => {
    /*
     * The measured case, and the reason this function exists. The booking
     * horizon on the owner's ARI–SCL watch runs $41.24 to $196.33; the chart
     * pads that by 18.61 either side so the extremes are not drawn on the
     * frame, and the three labels it printed were the padded ends and their
     * midpoint — $22.63, $118.79, $214.94. Not one of them is a fare anybody
     * was quoted, and all three were set in the same money format as the fares
     * that were.
     */
    const ticks = niceTicks(41.24 - 18.61, 196.33 + 18.61);
    expect(ticks).toEqual([50, 100, 150, 200]);
    expect(ticks.every((tick) => tick % 50 === 0)).toBe(true);
  });

  it('keeps every tick inside the range it is given', () => {
    for (const tick of niceTicks(117.4, 348.9)) {
      expect(tick).toBeGreaterThanOrEqual(117.4);
      expect(tick).toBeLessThanOrEqual(348.9);
    }
  });

  it('scales the step to the series rather than to the decimal system', () => {
    // A band of 612 to 748 wants ticks at its own scale, not at 0, 500, 1000 —
    // two of which are off the chart. `priceTicks` above states the same rule.
    expect(niceTicks(612, 748)).toEqual([625, 650, 675, 700, 725]);
    expect(niceTicks(0.94, 1.42)).toEqual([1, 1.2, 1.4]);
  });

  it('does not drift off its own step through floating point', () => {
    expect(niceTicks(0.05, 0.55)).toEqual([0.1, 0.2, 0.3, 0.4, 0.5]);
  });

  it('has nothing to draw for a range with no width', () => {
    expect(niceTicks(120, 120)).toEqual([]);
    expect(niceTicks(200, 100)).toEqual([]);
    expect(niceTicks(Number.NaN, 100)).toEqual([]);
  });
});

describe('observedEnds', () => {
  it('is the cheapest and the dearest of what is drawn, and not the padded domain', () => {
    // The two figures the axis may state as figures. Both are prices in the
    // list, which is the whole of what separates them from `niceTicks`'s
    // refusal — that one is about numbers the padding invented.
    expect(observedEnds([210, 195.5, 310, 240])).toEqual({ low: 195.5, high: 310 });
  });

  it('is one figure twice where every fare on the frame is the same', () => {
    expect(observedEnds([88])).toEqual({ low: 88, high: 88 });
  });

  it('is nothing at all for a frame with no price on it', () => {
    expect(observedEnds([])).toBeNull();
  });
});

describe('ticksClear', () => {
  it('drops the tick whose label would land on a stated figure', () => {
    // ARI-SCL's March frame, near enough: $62.77 to $69.26 with round ticks at
    // $62.50 and $70. Both are within half a dollar of an end and both go.
    expect(ticksClear([62.5, 65, 67.5, 70], [62.77, 69.26], 1.5)).toEqual([65, 67.5]);
  });

  it('keeps everything where nothing is stated', () => {
    expect(ticksClear([200, 250, 300], [], 6)).toEqual([200, 250, 300]);
  });

  it('measures the gap from every stated figure, not only the nearest end', () => {
    expect(ticksClear([100, 200, 300], [205], 10)).toEqual([100, 300]);
  });

  it('keeps a tick exactly a gap away, so the rule has one edge and not two', () => {
    expect(ticksClear([100], [110], 10)).toEqual([100]);
  });
});
