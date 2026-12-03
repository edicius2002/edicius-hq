import type { GeoProjection } from 'd3-geo';
import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import {
  globeAnchor,
  measurePinch,
  rotateToPoint,
  type MapGesture,
  type Projection,
} from '../lib/mapGesture';

type Point = [number, number];

type MapGestureOptions = {
  stageRef: RefObject<HTMLDivElement | null>;
  projection: Projection;
  globe: GeoProjection;
  rotation: RefObject<[number, number, number]>;
  pan: RefObject<{ x: number; y: number }>;
  gesture: RefObject<MapGesture | null>;
  aimZoom: (factor: number, at: Point) => boolean;
  zoomAndSettle: (factor: number, at: Point) => boolean;
  onStart: () => void;
  onMoveStart: () => void;
  onDrag: () => void;
  onPress: (route: string | null) => void;
  onEnd: (kind: MapGesture['kind'], remainingPointers: number) => void;
};

const TAP_TOLERANCE_PX = 4;
const WHEEL_RATE = 0.002;

export function useMapGestures({
  stageRef,
  projection,
  globe,
  rotation: rotationRef,
  pan: panRef,
  gesture: gestureRef,
  aimZoom,
  zoomAndSettle,
  onStart,
  onMoveStart,
  onDrag,
  onPress,
  onEnd,
}: MapGestureOptions) {
  // Insertion order keeps a third pointer from displacing either finger in a pinch.
  const touches = useRef(new Map<number, { x: number; y: number }>());
  // Pointer capture retargets clicks to the stage, so remember the route on pointer down.
  const pressed = useRef<{ route: string | null; x: number; y: number } | null>(null);

  function beginDrag(at: [number, number]): boolean {
    if (projection === 'globe') {
      const inverted = globe.invert?.(at);
      if (!inverted) return false;
      gestureRef.current = {
        kind: 'rotate',
        rotation: [...rotationRef.current],
        anchor: globeAnchor(rotationRef.current, inverted),
      };
      return true;
    }
    // A flat map has no rotation to speak of, so dragging moves it instead.
    gestureRef.current = { kind: 'pan', x: at[0], y: at[1], from: { ...panRef.current } };
    return true;
  }

  function beginPinch(): boolean {
    const pinch = measurePinch(touches.current);
    if (!pinch) return false;
    gestureRef.current = { kind: 'pinch', span: pinch.span };
    return true;
  }

  function onPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    onStart();
    const { offsetX, offsetY } = event.nativeEvent;
    touches.current.set(event.pointerId, { x: offsetX, y: offsetY });
    if (touches.current.size > 1) {
      // A second finger is never a press. Whatever the first one landed on,
      // the reader is scaling the map now rather than choosing a route, and
      // clearing this is what stops the pinch ending in an opened route.
      pressed.current = null;
      if (!beginPinch()) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      onMoveStart();
      return;
    }

    const target = event.target as Element | null;
    pressed.current = {
      route:
        target?.closest('[data-airport-route]')?.getAttribute('data-airport-route') ??
        target?.getAttribute?.('data-route') ??
        null,
      x: offsetX,
      y: offsetY,
    };
    if (!beginDrag([offsetX, offsetY])) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    onMoveStart();
  }

  function onPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    const held = gestureRef.current;
    if (!held) return;
    const { offsetX, offsetY } = event.nativeEvent;

    const finger = touches.current.get(event.pointerId);
    if (finger) {
      if (held.kind !== 'pinch' && (finger.x !== offsetX || finger.y !== offsetY)) {
        onDrag();
      }
      finger.x = offsetX;
      finger.y = offsetY;
    }

    if (held.kind === 'pinch') {
      const pinch = measurePinch(touches.current);
      if (!pinch) return;
      // Advance the baseline even at a zoom limit so reversing direction works immediately.
      gestureRef.current = { kind: 'pinch', span: pinch.span };
      aimZoom(pinch.span / held.span, pinch.midpoint);
      return;
    }

    if (held.kind === 'pan') {
      // Free in both directions; `fit` clamps it to the map's own edges, which
      // at the default zoom leaves only up and down reachable.
      panRef.current = { x: held.from.x + (offsetX - held.x), y: held.from.y + (offsetY - held.y) };
      return;
    }

    const inverted = globe.rotate(held.rotation).invert?.([offsetX, offsetY]);
    if (inverted) rotationRef.current = rotateToPoint(held.anchor, inverted);
  }

  function endGesture(event: React.PointerEvent<HTMLDivElement>) {
    touches.current.delete(event.pointerId);
    const press = pressed.current;
    pressed.current = null;
    if (press && event.type === 'pointerup') {
      const { offsetX, offsetY } = event.nativeEvent;
      if (Math.hypot(offsetX - press.x, offsetY - press.y) <= TAP_TOLERANCE_PX) {
        onPress(press.route);
      }
    }
    const held = gestureRef.current;
    if (!held) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);

    // Re-anchor to the fingers that remain after the lift.
    if (held.kind === 'pinch') {
      if (touches.current.size > 1 && beginPinch()) return;
      const [surviving] = touches.current.values();
      if (surviving && beginDrag([surviving.x, surviving.y])) return;
    }

    gestureRef.current = null;
    onEnd(held.kind, touches.current.size);
  }

  useLayoutEffect(() => {
    const pointers = touches.current;
    return () => {
      pointers.clear();
      pressed.current = null;
      gestureRef.current = null;
    };
  }, [gestureRef, projection]);

  const latestZoom = useRef(zoomAndSettle);
  useLayoutEffect(() => {
    latestZoom.current = zoomAndSettle;
  });
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    // Attached by hand rather than through `onWheel`: React registers wheel
    // listeners passively, and a passive listener cannot stop the page
    // scrolling underneath the map.
    function listener(event: WheelEvent) {
      event.preventDefault();
      // Exponential scaling lets both short trackpad deltas and wheel notches zoom continuously.
      latestZoom.current(Math.exp(-event.deltaY * WHEEL_RATE), [event.offsetX, event.offsetY]);
    }
    stage.addEventListener('wheel', listener, { passive: false });
    return () => {
      stage.removeEventListener('wheel', listener);
    };
  }, [stageRef]);

  return { onPointerDown, onPointerMove, onPointerUp: endGesture, onPointerCancel: endGesture };
}
