import { useEffect, useEffectEvent, useId, useMemo, useRef, useState } from 'react';
import { useElementSize } from '@/shared/lib/useElementSize';
import type { History } from './types';
import { FxCrosshair } from './FxCrosshair';
import { FxPlotSeries } from './FxPlotSeries';
import {
  chartTimeline,
  fullView,
  plotX,
  plotY,
  priceExtent,
  visibleTimeline,
  zoomView,
} from './plot';
import { price, time } from './model';
import styles from './FxChart.module.css';
type Series = { history: History; color?: string };
const WHEEL_STEP = 1.15;
export function FxChart({
  history,
  sourceName,
  comparison,
}: {
  history: History;
  sourceName: string;
  comparison?: Series[];
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const [hoverActive, setHoverActive] = useState(false);
  const [keyboardActive, setKeyboardActive] = useState(false);
  const [touchActive, setTouchActive] = useState(false);
  const active = hoverActive || keyboardActive || touchActive;
  const [container, size] = useElementSize<HTMLDivElement>(history.points.length > 0);
  useEffect(() => {
    if (!touchActive) return;
    const dismiss = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) setTouchActive(false);
    };
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [touchActive, container]);
  const width = size.width || 320;
  const height = size.height || 160;
  const plotLeft = 52;
  const plotRight = width - 12;
  const plotTop = 36; // The range controls sit above the data inside the plot.
  const plotBottom = height - 22;
  const plotWidth = Math.max(1, plotRight - plotLeft);
  const points = history.points;
  const axis = useMemo(
    () => chartTimeline(comparison ? comparison.map((s) => s.history) : [history]),
    [comparison, history],
  );
  const [view, setView] = useState(fullView);
  const timeline = useMemo(() => visibleTimeline(axis, view), [axis, view]);
  const svg = useRef<SVGSVGElement>(null);
  const clipId = useId();
  const { canZoom } = axis;
  function selectAt(x: number) {
    const wanted = (x - plotLeft) / plotWidth;
    let nearest = 0;
    let distance = Infinity;
    points.forEach((p, i) => {
      const delta = Math.abs(timeline.position(Date.parse(p.effective_at)) - wanted);
      if (delta < distance) {
        nearest = i;
        distance = delta;
      }
    });
    setSelected(nearest);
    setHoverActive(true);
  }
  function select(clientX: number, target: SVGSVGElement) {
    const rect = target.getBoundingClientRect();
    selectAt(((clientX - rect.left) / rect.width) * width);
  }
  const onWheel = useEffectEvent((event: WheelEvent) => {
    const node = svg.current;
    if (!node || !event.deltaY || event.ctrlKey || event.metaKey) return;
    const rect = node.getBoundingClientRect();
    if (!rect.width) return;
    const x = ((event.clientX - rect.left) / rect.width) * width;
    const anchor = Math.max(0, Math.min(1, (x - plotLeft) / plotWidth));
    event.preventDefault();
    selectAt(x);
    const factor = event.deltaY < 0 ? 1 / WHEEL_STEP : WHEEL_STEP;
    setView((current) => zoomView(current, anchor, factor, axis));
  });
  useEffect(() => {
    const node = svg.current;
    if (!node || !canZoom) return;
    const handle = (event: WheelEvent) => onWheel(event);
    node.addEventListener('wheel', handle, { passive: false });
    return () => node.removeEventListener('wheel', handle);
  }, [canZoom]);
  if (!points.length) return null;
  const index = Math.min(selected ?? points.length - 1, points.length - 1),
    point = points[index];
  const series = comparison ?? [{ history }];
  const { first, last, ticks: xTicks } = timeline;
  const lo = Math.min(...series.map((s) => priceExtent(s.history).low)) - 0.002;
  const hi = Math.max(...series.map((s) => priceExtent(s.history).high)) + 0.002;
  const bounds = {
    timeline,
    lo,
    hi,
    left: plotLeft,
    width: plotWidth,
    top: plotTop,
    bottom: plotBottom,
  };
  const yDivisions = 5;
  const yTicks = Array.from(
    { length: yDivisions + 1 },
    (_, index) => lo + ((hi - lo) * index) / yDivisions,
  );
  const tickX = (timestamp: number) => plotX(timestamp, bounds);
  const selectedX = tickX(Date.parse(point.effective_at));
  const y = (n: number) => plotY(n, bounds);
  const intraday =
    series.some((s) => s.history.aggregation === 'observations') && last - first < 86400_000;
  const limaDay = (timestamp: number) =>
    new Date(timestamp).toLocaleDateString('en-US', {
      timeZone: 'America/Lima',
      month: 'short',
      day: 'numeric',
    });
  const crossesLimaDay = limaDay(first) !== limaDay(last);
  const tickLabel = (timestamp: number, index: number) => {
    if (intraday) {
      const hour = new Date(timestamp).toLocaleTimeString('en-US', {
        timeZone: 'America/Lima',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
      return crossesLimaDay && (index === 0 || index === xTicks.length - 1)
        ? `${limaDay(timestamp)} ${hour}`
        : hour;
    }
    return new Date(timestamp).toLocaleDateString('en-US', {
      timeZone: 'America/Lima',
      month: 'short',
      day: 'numeric',
      ...(last - first > 365 * 86400_000 ? { year: '2-digit' as const } : {}),
    });
  };
  return (
    <div
      className={styles.chart}
      role="region"
      aria-label={`${comparison ? 'All sources' : sourceName} USD/PEN history`}
    >
      <div ref={container} className={styles.plot}>
        <svg
          ref={svg}
          aria-description="Scroll to zoom at the pointer. Double-click or press 0 to reset. Use + and - to zoom."
          onDoubleClick={() => setView(fullView)}
          viewBox={`0 0 ${width} ${height}`}
          role="slider"
          aria-label={comparison ? `${sourceName} history point` : 'History point'}
          aria-valuemin={1}
          aria-valuemax={points.length}
          aria-valuenow={index + 1}
          aria-valuetext={`${time(point.effective_at)}; buy ${point.buy}; sell ${point.sell}`}
          tabIndex={0}
          onPointerMove={(e) => select(e.clientX, e.currentTarget)}
          onPointerDown={(e) => {
            setKeyboardActive(false);
            setTouchActive(false);
            select(e.clientX, e.currentTarget);
          }}
          onPointerUp={(e) => {
            if (e.pointerType === 'touch') setTouchActive(true);
          }}
          onPointerCancel={() => setHoverActive(false)}
          onPointerLeave={() => setHoverActive(false)}
          onFocus={(e) => setKeyboardActive(e.currentTarget.matches(':focus-visible'))}
          onBlur={() => setKeyboardActive(false)}
          onKeyDown={(e) => {
            if (e.ctrlKey || e.metaKey) return;
            if (e.key === '0') {
              setView(fullView);
              return;
            }
            if (canZoom && ['+', '=', '-'].includes(e.key)) {
              e.preventDefault();
              const anchor = Math.max(0, Math.min(1, (selectedX - plotLeft) / plotWidth));
              const factor = e.key === '-' ? WHEEL_STEP : 1 / WHEEL_STEP;
              setView((current) => zoomView(current, anchor, factor, axis));
              return;
            }
            const next =
              e.key === 'Home'
                ? 0
                : e.key === 'End'
                  ? points.length - 1
                  : e.key === 'ArrowLeft'
                    ? Math.max(0, index - 1)
                    : e.key === 'ArrowRight'
                      ? Math.min(points.length - 1, index + 1)
                      : null;
            if (next !== null) {
              e.preventDefault();
              const x = tickX(Date.parse(points[next].effective_at));
              if (x < plotLeft || x > plotRight) setView(fullView);
              setSelected(next);
              setKeyboardActive(true);
            }
          }}
        >
          {yTicks.map((n) => (
            <g key={n}>
              <line x1={plotLeft} x2={plotRight} y1={y(n)} y2={y(n)} className={styles.grid} />
              <text className={styles.axis} x={plotLeft - 7} y={y(n) + 3} textAnchor="end">
                {price(n)}
              </text>
            </g>
          ))}
          <line
            className={styles.axisLine}
            x1={plotLeft}
            x2={plotLeft}
            y1={plotTop}
            y2={plotBottom}
          />
          <line
            className={styles.axisLine}
            x1={plotLeft}
            x2={plotRight}
            y1={plotBottom}
            y2={plotBottom}
          />
          {xTicks.map((timestamp, index) => (
            <g key={timestamp}>
              <line
                className={styles.axisLine}
                x1={tickX(timestamp)}
                x2={tickX(timestamp)}
                y1={plotBottom}
                y2={plotBottom + 4}
              />
              <text
                className={styles.axis}
                x={tickX(timestamp)}
                y={plotBottom + 16}
                textAnchor={index === 0 ? 'start' : index === xTicks.length - 1 ? 'end' : 'middle'}
              >
                {tickLabel(timestamp, index)}
              </text>
            </g>
          ))}
          <defs>
            <clipPath id={clipId}>
              <rect
                x={plotLeft}
                y={plotTop}
                width={plotWidth}
                height={Math.max(1, plotBottom - plotTop)}
              />
            </clipPath>
          </defs>
          <g clipPath={view === fullView ? undefined : `url(#${clipId})`}>
            {series.map((s) => (
              <FxPlotSeries key={s.history.points[0].source} {...bounds} {...s} />
            ))}
          </g>
          {active && selectedX >= plotLeft && selectedX <= plotRight ? (
            <FxCrosshair
              point={point}
              daily={history.aggregation === 'daily'}
              x={selectedX}
              buyY={y(point.buy)}
              sellY={y(point.sell)}
              left={plotLeft}
              right={plotRight}
              top={plotTop}
              bottom={plotBottom}
            />
          ) : null}
        </svg>
      </div>
    </div>
  );
}
