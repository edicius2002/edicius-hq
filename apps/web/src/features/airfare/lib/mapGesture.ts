import versor from 'versor';

import type { LngLat } from './geo';

export type Projection = 'globe' | 'mercator';

type Point = { x: number; y: number };
type Angles = [number, number, number];

/** Measure the first two active pointers in the order they touched the map. */
export function measurePinch(touches: ReadonlyMap<number, Point>) {
  const [a, b] = touches.values();
  if (!a || !b) return null;
  const span = Math.hypot(b.x - a.x, b.y - a.y);
  if (!(span > 0)) return null;
  const midpoint: [number, number] = [(a.x + b.x) / 2, (a.y + b.y) / 2];
  return { span, midpoint };
}

export function globeAnchor(rotation: Angles, point: LngLat) {
  return { orientation: versor(rotation), position: versor.cartesian(point) };
}

/** Keep the original place under the pointer while keeping the horizon level. */
export function rotateToPoint(anchor: ReturnType<typeof globeAnchor>, point: LngLat): Angles {
  const delta = versor.delta(anchor.position, versor.cartesian(point));
  const [yaw, pitch] = versor.rotation(versor.multiply(anchor.orientation, delta));
  return [yaw, pitch, 0];
}

export type MapGesture =
  | { kind: 'rotate'; rotation: Angles; anchor: ReturnType<typeof globeAnchor> }
  | { kind: 'pan'; x: number; y: number; from: Point }
  | { kind: 'pinch'; span: number };
