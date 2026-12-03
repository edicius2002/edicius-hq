import { hash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { geoArea, geoBounds } from 'd3-geo';
import { feature } from 'topojson-client';

// Simplify shared arcs once, before splitting countries. Distance is measured
// on the unit sphere so date-line and polar arcs use the same tolerance.
const TOLERANCE = 0.00005;
function simplifyArc(arc, transform) {
  if (arc.length <= 4) return arc;
  let x = 0;
  let y = 0;
  const grid = arc.map(([dx, dy]) => {
    x += dx;
    y += dy;
    return [x, y];
  });
  const points = grid.map(([gx, gy]) => {
    const lon = ((gx * transform.scale[0] + transform.translate[0]) * Math.PI) / 180;
    const lat = ((gy * transform.scale[1] + transform.translate[1]) * Math.PI) / 180;
    return [Math.cos(lon) * Math.cos(lat), Math.sin(lon) * Math.cos(lat), Math.sin(lat)];
  });
  const keep = new Set([0, arc.length - 1]);
  const spans = [[0, arc.length - 1]];
  while (spans.length) {
    const [lo, hi] = spans.pop();
    if (hi - lo < 2) continue;
    const a = points[lo];
    const [dx, dy, dz] = points[hi].map((v, i) => v - a[i]);
    const length2 = dx * dx + dy * dy + dz * dz;
    let error = TOLERANCE ** 2;
    let split = -1;
    for (let i = lo + 1; i < hi; i++) {
      const px = points[i][0] - a[0],
        py = points[i][1] - a[1],
        pz = points[i][2] - a[2];
      const t = length2 ? Math.max(0, Math.min(1, (px * dx + py * dy + pz * dz) / length2)) : 0;
      const distance = (px - t * dx) ** 2 + (py - t * dy) ** 2 + (pz - t * dz) ** 2;
      if (distance > error) {
        error = distance;
        split = i;
      }
    }
    // Bound the bow of the replacement great-circle segment as well.
    if (split < 0 && length2 > 8 * TOLERANCE) split = (lo + hi) >> 1;
    if (split < 0) continue;
    keep.add(split);
    spans.push([lo, split], [split, hi]);
  }
  if (keep.size < 4) return arc;
  x = 0;
  y = 0;
  return [...keep]
    .sort((a, b) => a - b)
    .map((i) => {
      const delta = [grid[i][0] - x, grid[i][1] - y];
      [x, y] = grid[i];
      return delta;
    });
}

// Reversing a tiny island or hole makes its spherical fill cover the globe.
// Restore shared arcs globally and recheck any neighbours affected by a repair.
function preserveRingWinding(source, compact) {
  const lighter = { ...source, arcs: compact };
  let repaired;
  do {
    repaired = false;
    for (const shape of source.objects.countries.geometries) {
      const polygons = shape.type === 'Polygon' ? [shape.arcs] : shape.arcs;
      for (const rings of polygons) {
        for (const ring of rings) {
          const ids = ring.map((id) => (id < 0 ? ~id : id));
          if (ids.every((id) => source.arcs[id] === compact[id])) continue;
          const polygon = { type: 'Polygon', arcs: [ring] };
          const original = geoArea(feature(source, polygon)) > 2 * Math.PI;
          if (original === geoArea(feature(lighter, polygon)) > 2 * Math.PI) continue;
          for (const id of ids) compact[id] = source.arcs[id];
          repaired = true;
        }
      }
    }
  } while (repaired);
}

export function publishNationalBorders(root, destination) {
  const source = JSON.parse(
    readFileSync(join(root, 'node_modules/world-atlas/countries-10m.json'), 'utf8'),
  );
  const compact = source.arcs.map((arc) => simplifyArc(arc, source.transform));
  preserveRingWinding(source, compact);
  const step = 5;
  const columns = 360 / step;
  const rows = 180 / step;
  const cells = Array.from({ length: rows * columns }, () => new Set());
  const zones = [];
  const hashes = new Map();
  mkdirSync(destination, { recursive: true });
  for (const shape of source.objects.countries.geometries) {
    const indices = new Map();
    function remap(arcs) {
      return arcs.map((value) => {
        if (Array.isArray(value)) return remap(value);
        const old = value < 0 ? ~value : value;
        if (!indices.has(old)) indices.set(old, indices.size);
        const index = indices.get(old);
        return value < 0 ? ~index : index;
      });
    }
    const geometry = { ...shape, arcs: remap(shape.arcs) };
    function write(arcs) {
      const topology = {
        type: 'Topology',
        transform: source.transform,
        objects: { countries: { type: 'GeometryCollection', geometries: [geometry] } },
        arcs: [...indices.keys()].map((index) => arcs[index]),
      };
      const body = JSON.stringify(topology);
      const digest = hash('sha256', body);
      const file = digest.slice(0, 20) + '.json';
      if (!hashes.has(file)) writeFileSync(join(destination, file), body);
      hashes.set(file, digest);
      const decoded = feature(topology, geometry).geometry;
      const polygons = decoded.type === 'Polygon' ? [decoded.coordinates] : decoded.coordinates;
      const points = polygons.reduce(
        (n, polygon) => n + polygon.reduce((v, ring) => v + ring.length, 0),
        0,
      );
      return { file, points, polygons };
    }
    const full = write(source.arcs);
    const light = write(compact);
    const id = zones.length;
    zones.push({
      name: shape.properties.name,
      full: { file: full.file, points: full.points },
      light: { file: light.file, points: light.points },
    });
    for (const coordinates of full.polygons) {
      let bounds = geoBounds({ type: 'Polygon', coordinates });
      // A few quantized tiny islands have inverted winding. No country covers
      // both poles. Locate these rings by their border instead of the complement.
      if (bounds[0][1] === -90 && bounds[1][1] === 90) {
        bounds = geoBounds({ type: 'LineString', coordinates: coordinates[0] });
      }
      if (
        bounds[0][0] === -180 &&
        bounds[1][0] === 180 &&
        bounds[0][1] > -90 &&
        bounds[1][1] < 90
      ) {
        // Fiji has vertices at both spellings of the same meridian.
        bounds = geoBounds({
          type: 'LineString',
          coordinates: coordinates[0].map(([lon, lat]) => [lon === 180 ? -180 : lon, lat]),
        });
      }
      const [[west, south], [east, north]] = bounds;
      const col = (x) => Math.max(0, Math.min(columns - 1, Math.floor((x + 180) / step)));
      const row = (y) => Math.max(0, Math.min(rows - 1, Math.floor((y + 90) / step)));
      for (let r = row(south); r <= row(north); r++) {
        for (let c = 0; c < columns; c++) {
          const inside =
            west <= east ? c >= col(west) && c <= col(east) : c >= col(west) || c <= col(east);
          if (inside) cells[r * columns + c].add(id);
        }
      }
    }
  }
  const index = JSON.stringify({ step, zones, cells: cells.map((cell) => [...cell]) });
  writeFileSync(join(destination, 'index.json'), index);
  hashes.set('index.json', hash('sha256', index));
  for (const name of readdirSync(destination)) {
    if (name.endsWith('.json') && !hashes.has(name))
      rmSync(join(destination, name), { force: true });
  }
  console.log(`Published ${zones.length} national border zones.`);
  return hashes;
}
