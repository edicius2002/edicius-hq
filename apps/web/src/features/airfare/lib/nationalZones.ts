import { geoDistance } from 'd3-geo';
import type { ZoneFile, ZoneIndex } from './nationalBorders';
import type { Cap } from './visible';

const RAD = Math.PI / 180;
export const MAX_ZONE_POINTS = 160_000;
const MAX_FILES = 48;

// Quantize camera position to one degree. The planner expands its search to
// cover every position in that bin, including either side of the date line.
export function zoneWindow(view: Cap, scale: number, zoom: number) {
  const lon = ((((Math.round(view.at[0]) + 180) % 360) + 360) % 360) - 180;
  const lat = Math.round(view.at[1]);
  const radius = Math.ceil(view.radius / RAD);
  // The compact arcs have a unit-sphere tolerance of 0.00005. At 4000 CSS
  // pixels of radius both chord error and great-circle bow fit below 0.5 px.
  return [lon, lat, radius, scale <= 4000 && zoom < 16 ? 'light' : 'full'].join(',');
}

export function planZones(index: ZoneIndex, window: string): ZoneFile[] {
  const [lng, lat, radius, level] = window.split(',');
  const centre: [number, number] = [Number(lng), Number(lat)];
  const step = index.step;
  const columns = 360 / step;
  const prefetch = Math.min(5, Math.max(2, Number(radius) / 4));
  const reach = Number(radius) + 1 + step / Math.sqrt(2) + prefetch;
  const cells: { distance: number; ids: number[] }[] = [];
  for (let i = 0; i < index.cells.length; i++) {
    const ids = index.cells[i];
    if (!ids.length) continue;
    const y = -90 + (Math.floor(i / columns) + 0.5) * step;
    if (Math.abs(y - centre[1]) > reach) continue;
    const x = -180 + ((i % columns) + 0.5) * step;
    const distance = geoDistance(centre, [x, y]);
    if (distance <= reach * RAD) cells.push({ distance, ids });
  }
  cells.sort((a, b) => a.distance - b.distance);
  const ids = new Set(cells.flatMap((c) => c.ids));
  return [...ids].map((id) => (level === 'full' ? index.zones[id].full : index.zones[id].light));
}

// Visible/nearby files first, then the most recently used successful loads.
// Budget the decoded vertices even for requests that are still in flight.
export function retainZones(wanted: ZoneFile[], recent: ZoneFile[]): ZoneFile[] {
  const seen = new Set<string>();
  const kept = [];
  let points = 0;
  for (const zone of [...wanted, ...recent]) {
    if (seen.has(zone.file) || points + zone.points > MAX_ZONE_POINTS) continue;
    kept.push(zone);
    points += zone.points;
    seen.add(zone.file);
    if (kept.length >= MAX_FILES) break;
  }
  return kept;
}
