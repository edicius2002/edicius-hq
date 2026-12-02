import { describe, expect, it } from 'vitest';
import type { ZoneFile, ZoneIndex } from './nationalBorders';
import { MAX_ZONE_POINTS, planZones, retainZones, zoneWindow } from './nationalZones';

describe('national zone selection', () => {
  it('prefetches both sides of the date line and uses exact geometry at close zoom', () => {
    const names = ['East', 'West', 'Far'];
    const step = 5;
    const cells: number[][] = Array.from({ length: 36 * 72 }, () => []);
    const row = 18 * 72;
    cells[row + 71] = [0];
    cells[row] = [1];
    cells[row + 36] = [2];
    const zones = names.map((name) => ({
      name,
      full: { file: name, points: 40 },
      light: { file: name + '-light', points: 15 },
    }));
    const index: ZoneIndex = { step, cells, zones };
    for (const lon of [-179, 179]) {
      const view = { at: [lon, 1] as [number, number], radius: 0.03 };
      expect(
        planZones(index, zoneWindow(view, 3000, 8))
          .map((x) => x.file)
          .sort(),
      ).toEqual(['East-light', 'West-light']);
      expect(
        planZones(index, zoneWindow(view, 3000, 20))
          .map((x) => x.file)
          .sort(),
      ).toEqual(['East', 'West']);
      expect(
        planZones(index, zoneWindow(view, 5000, 14))
          .map((x) => x.file)
          .sort(),
      ).toEqual(['East', 'West']);
    }
  });

  it('keeps the nearest files and the most recent files that fit, including in-flight cost', () => {
    const batch = (prefix: string, n: number, points: number): ZoneFile[] =>
      Array.from({ length: n }, (_, i) => ({ file: prefix + i, points }));
    const wanted = batch('new', 3, 40000);
    const recent = batch('old', 4, 30000);
    expect(retainZones(wanted, [wanted[0], ...recent])).toEqual([...wanted, recent[0]]);
    const kept = retainZones(batch('zones', 100, 1), recent);
    expect(kept).toHaveLength(48);
    expect(kept.reduce((total, file) => total + file.points, 0)).toBeLessThanOrEqual(
      MAX_ZONE_POINTS,
    );
  });
});
