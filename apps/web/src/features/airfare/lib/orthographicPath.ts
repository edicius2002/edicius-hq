import type { GeoProjection } from 'd3-geo';

const RAD = Math.PI / 180;
export function unitVector([lon, lat]: readonly number[]) {
  const horizontal = Math.cos(lat * RAD);
  return [horizontal * Math.cos(lon * RAD), horizontal * Math.sin(lon * RAD), Math.sin(lat * RAD)];
}

// An orthographic camera is linear in the three Cartesian coordinates.
// Project its unit axes once, including the current roll and canvas Y direction.
export function screenBasis(projection: GeoProjection) {
  const [cx, cy] = projection.translate();
  const x = projection([0, 0])!;
  const y = projection([90, 0])!;
  const z = projection([0, 90])!;
  return {
    cx,
    cy,
    xx: x[0] - cx,
    xy: y[0] - cx,
    xz: z[0] - cx,
    yx: x[1] - cy,
    yy: y[1] - cy,
    yz: z[1] - cy,
  };
}

export function prepareLine(coordinates: number[][]) {
  const vertices: number[] = [];
  let maxChord2 = 0;
  // Split long geodesic edges once. A two-degree edge deviates from its
  // chord by less than 0.16 pixels on a globe with a 1000-pixel radius.
  const maxChord = 2 * Math.sin(RAD);
  function append(x: number, y: number, z: number) {
    const i = vertices.length;
    if (i) {
      const a = vertices[i - 3],
        b = vertices[i - 2],
        c = vertices[i - 1];
      const chord2 = (x - a) ** 2 + (y - b) ** 2 + (z - c) ** 2;
      if (chord2 > maxChord ** 2 && chord2 < 4 - 1e-12) {
        const length = Math.hypot(a + x, b + y, c + z);
        append((a + x) / length, (b + y) / length, (c + z) / length);
        append(x, y, z);
        return;
      }
      maxChord2 = Math.max(maxChord2, chord2);
    }
    vertices.push(x, y, z);
  }
  for (const coordinate of coordinates) {
    const [x, y, z] = unitVector(coordinate);
    append(x, y, z);
  }
  // Greatest deviation between a chord and its great-circle arc, on a unit sphere.
  return { xyz: new Float32Array(vertices), bow: 1 - Math.sqrt(Math.max(0, 1 - maxChord2 / 4)) };
}

export function drawLine(
  path: Pick<Path2D, 'moveTo' | 'lineTo'>,
  xyz: Float32Array,
  basis: ReturnType<typeof screenBasis>,
) {
  const { cx, cy, xx, xy, xz, yx, yy, yz } = basis;
  for (let i = 0; i < xyz.length; i += 3) {
    const x = xyz[i],
      y = xyz[i + 1],
      z = xyz[i + 2];
    const px = cx + xx * x + xy * y + xz * z;
    const py = cy + yx * x + yy * y + yz * z;
    if (i === 0) path.moveTo(px, py);
    else path.lineTo(px, py);
  }
}

type Basis = ReturnType<typeof screenBasis>;
type Run = {
  xyz: Float32Array;
  from: number;
  until: number;
  entry: number;
  exit: number;
  next: number;
};

// A great-circle edge meets the horizon plane at the normalized intersection
// of its chord with that plane. Only crossings need an angle; visible vertices
// use the same linear projection as polygons wholly on the near hemisphere.
function rimAngle(xyz: Float32Array, i: number, j: number, t: number, b: Basis) {
  const x = xyz[i] + t * (xyz[j] - xyz[i]);
  const y = xyz[i + 1] + t * (xyz[j + 1] - xyz[i + 1]);
  const z = xyz[i + 2] + t * (xyz[j + 2] - xyz[i + 2]);
  return Math.atan2(b.yx * x + b.yy * y + b.yz * z, b.xx * x + b.xy * y + b.xz * z);
}

export function drawAtHorizon(
  land: Pick<Path2D, 'moveTo' | 'lineTo' | 'closePath' | 'arc'>,
  rings: readonly ReturnType<typeof prepareLine>[],
  front: number[],
  b: Basis,
  radius: number,
): boolean {
  const runs: Run[] = [];
  const whole: Float32Array[] = [];
  const [fx, fy, fz] = front;
  for (const { xyz } of rings) {
    // GeoJSON rings repeat the first vertex at the end.
    const n = xyz.length - 3;
    if (n < 9) return false;
    let behind = -1;
    for (let i = 0; i < n; i += 3) {
      if (fx * xyz[i] + fy * xyz[i + 1] + fz * xyz[i + 2] < 0) {
        behind = i;
        break;
      }
    }
    if (behind < 0) {
      whole.push(xyz);
      continue;
    }
    let i = behind;
    let depth = fx * xyz[i] + fy * xyz[i + 1] + fz * xyz[i + 2];
    let from = -1,
      entry = 0;
    do {
      const j = i + 3 === n ? 0 : i + 3;
      const nextDepth = fx * xyz[j] + fy * xyz[j + 1] + fz * xyz[j + 2];
      const wasHidden = depth < 0;
      if (wasHidden !== nextDepth < 0) {
        const angle = rimAngle(xyz, i, j, depth / (depth - nextDepth), b);
        if (wasHidden) {
          from = j;
          entry = angle;
        } else runs.push({ xyz, from, until: j, entry, exit: angle, next: -1 });
      }
      i = j;
      depth = nextDepth;
    } while (i !== behind);
  }

  // Follow each outgoing segment clockwise along the rim to the next incoming
  // segment. This also joins concave coastlines and holes cut into several runs.
  if (runs.length === 1) runs[0].next = 0;
  else if (runs.length) {
    const ends = runs
      .flatMap((r, i) => [
        { angle: r.entry, enter: true, i },
        { angle: r.exit, enter: false, i },
      ])
      .sort((a, b) => a.angle - b.angle);
    for (let i = 0; i < ends.length; i++) {
      const end = ends[i],
        next = ends[(i + 1) % ends.length];
      if (end.enter === next.enter || Math.abs(end.angle - next.angle) < 1e-9) return false;
      if (!end.enter) runs[end.i].next = next.i;
    }
  }
  for (const ring of whole) {
    drawLine(land, ring, b);
    land.closePath();
  }
  for (const first of runs) {
    if (first.next < 0) continue;
    land.moveTo(b.cx + radius * Math.cos(first.entry), b.cy + radius * Math.sin(first.entry));
    let run = first;
    do {
      const { xyz } = run;
      const end = xyz.length - 3;
      for (let i = run.from; i !== run.until; i = (i + 3) % end) {
        const x = xyz[i],
          y = xyz[i + 1],
          z = xyz[i + 2];
        land.lineTo(b.cx + b.xx * x + b.xy * y + b.xz * z, b.cy + b.yx * x + b.yy * y + b.yz * z);
      }
      const next = runs[run.next];
      land.arc(b.cx, b.cy, radius, run.exit, next.entry);
      run.next = -1;
      run = next;
    } while (run !== first);
    land.closePath();
  }
  return true;
}
