import { geoOrthographic } from 'd3-geo';
import { describe, expect, it, vi } from 'vitest';
import { drawAtHorizon, drawLine, prepareLine, screenBasis, unitVector } from './orthographicPath';

function pathRecorder() {
  return {
    moveTo: vi.fn<(x: number, y: number) => void>(),
    lineTo: vi.fn<(x: number, y: number) => void>(),
    arc: vi.fn<(cx: number, cy: number, radius: number, from: number, to: number) => void>(),
    closePath: vi.fn(),
  };
}

function rectangle(west: number, east: number, south: number, north: number) {
  return [
    [west, south],
    [west, north],
    [east, north],
    [east, south],
    [west, south],
  ];
}

const projection = geoOrthographic().rotate([0, 0, 0]).scale(600).translate([730, 650]);
function clip(rings: number[][][]) {
  const path = pathRecorder();
  expect(
    drawAtHorizon(path, rings.map(prepareLine), unitVector([0, 0]), screenBasis(projection), 600),
  ).toBe(true);
  return path;
}

describe('orthographic country paths', () => {
  it('projects the same points as the camera after rotation, tilt, roll and zoom', () => {
    const tilted = geoOrthographic().rotate([118, -51, 37]).scale(12000).translate([411, 298]);
    const basis = screenBasis(tilted);
    for (const point of [
      [179, 73],
      [-179, -88],
      [-63, 72],
      [91, -12],
    ] as [number, number][]) {
      const path = pathRecorder();
      drawLine(path, prepareLine([point]).xyz, basis);
      const [x, y] = tilted(point)!;
      expect(path.moveTo.mock.calls[0][0]).toBeCloseTo(x, 3);
      expect(path.moveTo.mock.calls[0][1]).toBeCloseTo(y, 3);
    }
  });

  it('subdivides long edges along the short great-circle arc across the date line', () => {
    const { xyz, bow } = prepareLine([
      [150, 0],
      [-150, 0],
    ]);
    expect(bow * 1000).toBeLessThan(0.16);
    expect(xyz.length).toBeGreaterThan(6);
    const middle = (xyz.length - 3) / 2;
    expect(xyz[middle]).toBeCloseTo(-1, 6);
    expect(xyz[middle + 1]).toBeCloseTo(0, 6);
  });

  it('keeps a visible hole and skips a ring on the far hemisphere', () => {
    const path = clip([rectangle(-8, 8, -8, 8), rectangle(-2, 2, -2, 2).reverse()]);
    expect(path.closePath).toHaveBeenCalledTimes(2);
    expect(path.arc).not.toHaveBeenCalled();
    expect(clip([rectangle(130, 150, -10, 10)]).moveTo).not.toHaveBeenCalled();
  });

  it('joins a clipped hole to its outer ring using only the two exposed rim segments', () => {
    const path = clip([rectangle(73, 114, -25, 25), rectangle(82, 103, -8, 8).reverse()]);
    expect(path.closePath).toHaveBeenCalledTimes(1);
    expect(path.arc).toHaveBeenCalledTimes(2);
    for (const [, , radius, start, end] of path.arc.mock.calls) {
      expect(radius).toBe(600);
      const sweep = (end - start + 2 * Math.PI) % (2 * Math.PI);
      expect(sweep).toBeGreaterThan(0.2);
      expect(sweep).toBeLessThan(0.4);
    }
  });
});
