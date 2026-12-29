jest.mock('./BackgroundChart.module.css', () => ({ 'card-chart': 'card-chart' }));

import { createElement } from 'react';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BackgroundChart } from './BackgroundChart';

// The web Jest transform compiles JSX with the classic runtime, so an app
// component written for Next.js's automatic runtime resolves `React` as a free
// variable at render time. Provide it for this render-only test.
(globalThis as { React?: typeof React }).React = React;

function renderChart(
  data: [number[], number[]],
  props: { color?: string; className?: string } = {}
) {
  return renderToStaticMarkup(createElement(BackgroundChart, { data, ...props }));
}

function extractPathD(markup: string, attr: 'fill' | 'stroke'): string[] {
  const paths: string[] = [];
  const pathRe = /<path\b[^>]*>/g;
  for (const match of markup.matchAll(pathRe)) {
    const tag = match[0];
    const d = /\bd="([^"]*)"/.exec(tag)?.[1];
    if (d === undefined) continue;
    if (attr === 'fill' && /\bfill="none"/.test(tag)) continue;
    if (attr === 'stroke' && /\bstroke="none"/.test(tag)) continue;
    paths.push(d);
  }
  return paths;
}

/** Parses SVG path commands into coordinate pairs, asserting all numbers are finite. */
function parsePathPoints(d: string): { x: number; y: number }[] {
  expect(d).not.toMatch(/NaN|Infinity/);
  const points: { x: number; y: number }[] = [];
  const commandRe = /([MCLZ])([^MCLZ]*)/g;
  for (const match of d.matchAll(commandRe)) {
    const command = match[1];
    if (command === 'Z') continue;
    const nums = (match[2].match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi) ?? []).map(Number);
    const coords = command === 'C' ? 3 : 1;
    expect(nums.length).toBe(coords * 2);
    for (let i = 0; i < coords; i++) {
      const x = nums[i * 2];
      const y = nums[i * 2 + 1];
      expect(Number.isFinite(x)).toBe(true);
      expect(Number.isFinite(y)).toBe(true);
      points.push({ x, y });
    }
  }
  return points;
}

function countCommands(d: string, command: string): number {
  return (d.match(new RegExp(`\\b${command}\\b`, 'g')) ?? []).length;
}

describe('BackgroundChart', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders a decorative container with inline SVG area fill and curve stroke', () => {
    const markup = renderChart(
      [
        [0, 1, 2],
        [1, 3, 2],
      ],
      {
        color: '#ff0000',
        className: 'custom-class',
      }
    );

    expect(markup).toContain('card-chart custom-class');
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).not.toContain('recharts');
    expect(markup).not.toContain('ResizeObserver');

    const svg = /<svg\b[^>]*>/.exec(markup)?.[0] ?? '';
    expect(svg).toContain('viewBox="0 0 100 100"');
    expect(svg).toContain('preserveAspectRatio="none"');
    expect(svg).toContain('class="block h-full w-full"');
    expect(svg).toContain('focusable="false"');

    const paths = markup.match(/<path\b[^>]*>/g) ?? [];
    expect(paths).toHaveLength(2);

    const fillPath = paths.find(tag => tag.includes('fill="#ff000010"'));
    expect(fillPath).toBeDefined();
    expect(fillPath).toContain('stroke="none"');

    const strokePath = paths.find(tag => tag.includes('fill="none"'));
    expect(strokePath).toBeDefined();
    expect(strokePath).toContain('stroke="#ff000040"');
    expect(strokePath).toContain('stroke-width="1.5"');
    expect(strokePath).toContain('vector-effect="non-scaling-stroke"');
    expect(strokePath).toContain('stroke-linecap="round"');
    expect(strokePath).toContain('stroke-linejoin="round"');

    // Fill closes along the bottom edge without adding a stroke on the baseline.
    expect(fillPath).toContain('Z');
    expect(strokePath).not.toContain('Z');
  });

  it('uses default color and empty className when not provided', () => {
    const markup = renderChart([
      [0, 1],
      [1, 2],
    ]);
    expect(markup).toContain('card-chart ');
    expect(markup).toContain('fill="#3b82f610"');
    expect(markup).toContain('stroke="#3b82f640"');
  });

  it('does not instantiate ResizeObserver while rendering', () => {
    const observer = jest.fn();
    const original = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = observer;
    try {
      const xData = Array.from({ length: 60 }, (_, i) => i);
      renderChart([xData, xData.map(i => Math.sin(i / 5))]);
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = original;
    }
    expect(observer).not.toHaveBeenCalled();
  });

  it('downsamples 60 points to at most 20 strides plus the final point', () => {
    const xData = Array.from({ length: 60 }, (_, i) => i);
    const yData = xData.map(i => Math.sin(i / 5));
    const markup = renderChart([xData, yData]);
    const [stroke] = extractPathD(markup, 'stroke');
    const points = parsePathPoints(stroke);
    // step = ceil(60 / 20) = 3 => indices 0, 3, ..., 57 plus 59 => 21 points.
    // parsePathPoints yields one move point plus three points per cubic segment.
    expect(points).toHaveLength(1 + 20 * 3);
    expect(countCommands(stroke, 'C')).toBe(20);
    expect(points[0].x).toBe(0);
    expect(points[points.length - 1].x).toBe(100);
  });

  it('keeps monotone curves within the padded plot bounds without overshoot', () => {
    const markup = renderChart([
      [0, 1, 2, 3, 4, 5, 6],
      [0, 0, 0, 100, 0, 0, 0],
    ]);
    const [stroke] = extractPathD(markup, 'stroke');
    const points = parsePathPoints(stroke);
    for (const point of points) {
      expect(point.y).toBeGreaterThanOrEqual(10);
      expect(point.y).toBeLessThanOrEqual(100);
    }
  });

  it('renders all-zero data flat at the bottom edge without NaN', () => {
    const markup = renderChart([
      [0, 1, 2, 3],
      [0, 0, 0, 0],
    ]);
    const [fill] = extractPathD(markup, 'fill');
    const [stroke] = extractPathD(markup, 'stroke');
    for (const point of parsePathPoints(stroke)) {
      expect(point.y).toBe(100);
    }
    expect(parsePathPoints(fill).length).toBeGreaterThan(0);
  });

  it('handles negative data by anchoring the domain to include zero', () => {
    const markup = renderChart([
      [0, 1, 2, 3],
      [-10, -5, -2, -8],
    ]);
    const [stroke] = extractPathD(markup, 'stroke');
    const points = parsePathPoints(stroke);
    expect(points.length).toBeGreaterThan(0);
    for (const point of points) {
      expect(point.y).toBeGreaterThanOrEqual(10);
      expect(point.y).toBeLessThanOrEqual(100);
    }
    // The most negative value sits at the bottom edge.
    expect(points[0].y).toBe(100);
  });

  it('splits subpaths across missing and non-finite gaps', () => {
    const markup = renderChart([
      [0, 1, 2, 3, 4, 5, 6],
      [1, 2, Number.NaN, 4, 5, Number.POSITIVE_INFINITY, 7],
    ]);
    const [fill] = extractPathD(markup, 'fill');
    const [stroke] = extractPathD(markup, 'stroke');
    parsePathPoints(fill);
    parsePathPoints(stroke);
    // Two valid segments: [1, 2] and [4, 5]. The lone trailing finite point is dropped.
    expect(countCommands(stroke, 'M')).toBe(2);
    expect(countCommands(fill, 'Z')).toBe(2);
  });

  it('omits the SVG for empty, single-point, and all-non-finite inputs', () => {
    for (const data of [
      [[], []],
      [[0], [5]],
      [
        [0, 1, 2],
        [Number.NaN, Number.POSITIVE_INFINITY, Number.NaN],
      ],
    ] as [number[], number[]][]) {
      const markup = renderChart(data);
      expect(markup).toContain('card-chart');
      expect(markup).not.toContain('<svg');
      expect(markup).not.toContain('NaN');
      expect(markup).not.toContain('Infinity');
    }
  });

  it('drops single-point segments while keeping neighboring valid segments', () => {
    const markup = renderChart([
      [0, 1, 2, 3, 4, 5, 6],
      [1, 2, null, 3, null, 4, 5],
    ] as unknown as [number[], number[]]);
    const [stroke] = extractPathD(markup, 'stroke');
    parsePathPoints(stroke);
    expect(countCommands(stroke, 'M')).toBe(2);
  });
});
