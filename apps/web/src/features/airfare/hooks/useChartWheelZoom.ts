import { useEffect, useEffectEvent, useRef } from 'react';

import { spanFactorForWheel } from '../lib/viewport';
import { pointerInView, type PlotSize } from '@/shared/lib/chartCrosshair';

/** A native, non-passive listener lets the plot consume the wheel instead of scrolling the page. */
export function useChartWheelZoom(
  enabled: boolean,
  plot: PlotSize & { pad: { left: number; right: number } },
  zoom: (factor: number, anchor: number) => void,
) {
  const svg = useRef<SVGSVGElement>(null);
  const onWheel = useEffectEvent((event: WheelEvent) => {
    const node = svg.current;
    if (!node || !event.deltaY) return;
    const at = pointerInView(node.getBoundingClientRect(), plot, event.clientX, event.clientY);
    if (!at) return;
    event.preventDefault();
    const track = plot.width - plot.pad.left - plot.pad.right;
    zoom(spanFactorForWheel(event.deltaY, event.deltaMode), (at.x - plot.pad.left) / track);
  });

  useEffect(() => {
    const node = svg.current;
    if (!enabled || !node) return;
    const handleWheel = (event: WheelEvent) => onWheel(event);
    node.addEventListener('wheel', handleWheel, { passive: false });
    return () => node.removeEventListener('wheel', handleWheel);
  }, [enabled]);
  return svg;
}
