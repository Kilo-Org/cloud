'use client';
import { useMemo } from 'react';
import styles from './BackgroundChart.module.css';

type Props = {
  data: [number[], number[]];
  color?: string;
  className?: string;
};

const VIEW_WIDTH = 100;
const VIEW_HEIGHT = 100;
const PLOT_TOP = 10;
const PLOT_BOTTOM = 100;
const PLOT_HEIGHT = PLOT_BOTTOM - PLOT_TOP;
const MAX_DATA_POINTS = 20;

type SampledPoint = {
  /** Position in the sampled series, used for categorical X spacing. */
  index: number;
  y: number | null;
};

type Paths = {
  fill: string;
  stroke: string;
};

const round = (value: number) => Math.round(value * 100) / 100;

/** Formats finite numbers only; non-finite values never reach an SVG attribute. */
const fmt = (value: number) => String(round(value));

/**
 * Builds monotone cubic Hermite curves (Fritsch-Butland weighted harmonic
 * interior tangents with clamped endpoint slopes) in viewBox coordinates.
 * The vertical flip preserves monotonicity, so curves stay within the plot
 * bounds without overshoot.
 */
function buildSegmentCurve(points: { x: number; y: number }[]): string {
  const n = points.length;
  const dx: number[] = [];
  const slopes: number[] = [];

  for (let i = 0; i < n - 1; i++) {
    const deltaX = points[i + 1].x - points[i].x;
    dx.push(deltaX);
    slopes.push((points[i + 1].y - points[i].y) / deltaX);
  }

  const tangents = new Array<number>(n).fill(0);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];

  for (let i = 1; i < n - 1; i++) {
    const s0 = slopes[i - 1];
    const s1 = slopes[i];
    if (s0 * s1 <= 0) {
      tangents[i] = 0;
      continue;
    }
    const h0 = dx[i - 1];
    const h1 = dx[i];
    const w1 = 2 * h1 + h0;
    const w2 = h1 + 2 * h0;
    tangents[i] = (w1 + w2) / (w1 / s0 + w2 / s1);
  }

  let path = `M ${fmt(points[0].x)} ${fmt(points[0].y)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i];
    const c1x = points[i].x + h / 3;
    const c1y = points[i].y + (tangents[i] * h) / 3;
    const c2x = points[i + 1].x - h / 3;
    const c2y = points[i + 1].y - (tangents[i + 1] * h) / 3;
    path += ` C ${fmt(c1x)} ${fmt(c1y)}, ${fmt(c2x)} ${fmt(c2y)}, ${fmt(points[i + 1].x)} ${fmt(points[i + 1].y)}`;
  }
  return path;
}

function buildSparklinePaths(data: [number[], number[]]): Paths | null {
  const [xData, yData] = data;
  if (!xData || xData.length === 0) return null;

  const rawValues = xData.map((_, i) => {
    const raw = yData?.[i];
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  });

  // Sample data to max 20 points for performance (background chart preset behavior)
  let values = rawValues;
  if (values.length > MAX_DATA_POINTS) {
    const step = Math.ceil(values.length / MAX_DATA_POINTS);
    const length = values.length;
    values = values.filter((_, i) => i % step === 0 || i === length - 1);
  }
  const points: SampledPoint[] = values.map((y, index) => ({ index, y }));

  let minFinite = Infinity;
  let maxFinite = -Infinity;
  for (const point of points) {
    if (point.y === null) continue;
    if (point.y < minFinite) minFinite = point.y;
    if (point.y > maxFinite) maxFinite = point.y;
  }
  if (!Number.isFinite(minFinite) || !Number.isFinite(maxFinite)) return null;

  // Anchor the domain to include zero, matching the baseline of the area chart.
  const yMin = Math.min(0, minFinite);
  const yMax = Math.max(0, maxFinite);
  const yRange = yMax - yMin;

  const total = points.length;
  const toX = (index: number) => (total > 1 ? (index / (total - 1)) * VIEW_WIDTH : 0);
  const toY = (value: number) => {
    if (yRange === 0) return PLOT_BOTTOM;
    return PLOT_BOTTOM - ((value - yMin) / yRange) * PLOT_HEIGHT;
  };

  // Split into contiguous segments of finite values (Recharts connectNulls=false).
  const segments: { x: number; y: number }[][] = [];
  let current: { x: number; y: number }[] = [];
  for (const point of points) {
    if (point.y === null) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    const x = toX(point.index);
    const y = toY(point.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    current.push({ x, y });
  }
  if (current.length > 0) segments.push(current);

  const drawable = segments.filter(segment => segment.length >= 2);
  if (drawable.length === 0) return null;

  const fillParts: string[] = [];
  const strokeParts: string[] = [];
  for (const segment of drawable) {
    const curve = buildSegmentCurve(segment);
    strokeParts.push(curve);
    const first = segment[0];
    const last = segment[segment.length - 1];
    fillParts.push(`${curve} L ${fmt(last.x)} ${PLOT_BOTTOM} L ${fmt(first.x)} ${PLOT_BOTTOM} Z`);
  }

  return {
    fill: fillParts.join(' '),
    stroke: strokeParts.join(' '),
  };
}

export function BackgroundChart({ data, color = '#3b82f6', className = '' }: Props) {
  const paths = useMemo(() => buildSparklinePaths(data), [data]);

  return (
    <div className={`${styles['card-chart']} ${className}`} aria-hidden="true">
      {paths ? (
        <svg
          viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
          preserveAspectRatio="none"
          className="block h-full w-full"
          focusable="false"
        >
          <path d={paths.fill} fill={`${color}10`} stroke="none" />
          <path
            d={paths.stroke}
            fill="none"
            stroke={`${color}40`}
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : null}
    </div>
  );
}
