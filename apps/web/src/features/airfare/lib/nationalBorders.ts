import { geoArea, geoBounds, geoPath, type GeoProjection } from 'd3-geo';
import type { Polygon } from 'geojson';
import { feature } from 'topojson-client';
import type { GeometryCollection, Topology } from 'topojson-specification';
import overview from 'world-atlas/countries-50m.json';

import { capOf, type Cap } from './visible';
import { drawAtHorizon, drawLine, prepareLine, screenBasis, unitVector } from './orthographicPath';

type Atlas = Topology<{ countries: GeometryCollection<{ name: string }> }>;
const BASE = `${import.meta.env.BASE_URL}geography/national/`;
const RAD = Math.PI / 180;

function indexAtlas(atlas: Atlas) {
  return feature(atlas, atlas.objects.countries).features.flatMap(({ geometry, properties }) => {
    if (geometry.type !== 'Polygon' && geometry.type !== 'MultiPolygon') return [];
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    const parts = polygons.map((coordinates) => {
      const shape: Polygon = { type: 'Polygon', coordinates };
      let cap = capOf(shape);
      if (cap.radius === Math.PI) {
        const [[, south], [, north]] = geoBounds(shape);
        if (south > 0) cap = { at: [0, 90], radius: (90 - south) * RAD };
        if (north < 0) cap = { at: [0, -90], radius: (90 + north) * RAD };
      }
      const rings = coordinates.map(prepareLine);
      return {
        shape,
        rings,
        bow: Math.max(...rings.map((ring) => ring.bow)),
        complement: geoArea(shape) > 2 * Math.PI,
        radius: cap.radius,
        axis: unitVector(cap.at),
        sin: Math.sin(cap.radius),
        cos: Math.cos(cap.radius),
      };
    });
    return [{ name: String(properties?.name), parts }];
  });
}

export const nationalOverview = indexAtlas(overview as unknown as Atlas);
export type CountryLayer = (typeof nationalOverview)[number];
export type ZoneFile = { file: string; points: number };
export type Zone = { name: string; full: ZoneFile; light: ZoneFile };
export type ZoneIndex = { step: number; zones: Zone[]; cells: number[][] };

async function readFile(file: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(BASE + file, { signal });
  if (!response.ok) throw new Error(`National borders returned ${response.status}`);
  return (await response.json()) as unknown;
}

export async function loadZoneIndex({ signal }: { signal: AbortSignal }): Promise<ZoneIndex> {
  const data = (await readFile('index.json', signal)) as ZoneIndex;
  if (!data.step || !Array.isArray(data.cells) || !Array.isArray(data.zones))
    throw new Error('Invalid national border index');
  return data;
}

export async function loadZone(file: string, signal: AbortSignal) {
  const atlas = (await readFile(file, signal)) as Atlas;
  return indexAtlas(atlas)[0];
}

export function projectCountries(
  countries: typeof nationalOverview,
  projection: GeoProjection,
  view: Cap,
): Path2D {
  const land = new Path2D();
  const path = geoPath(projection);
  const scale = projection.scale();
  const front = unitVector(view.at);
  const [x, y, z] = front;
  const basis = screenBasis(projection);
  const sin = Math.sin(view.radius);
  const cos = Math.cos(view.radius);
  for (const { parts } of countries) {
    let country: Path2D | undefined;
    for (const part of parts) {
      if (part.radius * scale < 0.25) continue;
      const dot = x * part.axis[0] + y * part.axis[1] + z * part.axis[2];
      if (part.radius + view.radius < Math.PI && dot < cos * part.cos - sin * part.sin - 1e-12)
        continue;
      // Closing rings on a single atlas-sized canvas path gets progressively
      // more expensive in Chromium. Close them locally, then append the country.
      if (!country) {
        country = new Path2D();
        path.context(country as unknown as CanvasRenderingContext2D);
      }
      if (part.complement || scale * part.bow >= 0.25) {
        path(part.shape);
      } else if (part.radius < Math.PI / 2 && dot > part.sin + 1e-6) {
        for (const ring of part.rings) {
          drawLine(country, ring.xyz, basis);
          country.closePath();
        }
      } else if (!drawAtHorizon(country, part.rings, front, basis, scale)) {
        path(part.shape);
      }
    }
    if (country) land.addPath(country);
  }
  return land;
}
