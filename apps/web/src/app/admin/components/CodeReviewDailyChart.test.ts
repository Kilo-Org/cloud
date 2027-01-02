import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, jest } from '@jest/globals';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockChartState: { data: Array<Record<string, unknown>> } = { data: [] };

jest.mock('recharts', () => {
  const ReactActual = jest.requireActual('react') as typeof React;

  return {
    ResponsiveContainer: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', null, children),
    ComposedChart: (props: {
      data: Array<Record<string, unknown>>;
      children?: React.ReactNode;
    }) => {
      mockChartState.data = props.data;
      return ReactActual.createElement(
        'div',
        { 'data-chart-data': JSON.stringify(props.data) },
        props.children
      );
    },
    Tooltip: ({ content }: { content?: React.ReactElement<Record<string, unknown>> }) => {
      const first = mockChartState.data[0];
      if (!first || !content) return null;
      return ReactActual.cloneElement(content, {
        active: true,
        label: first.day,
        payload: [
          {
            payload: first,
            dataKey: 'completed',
            value: first.completed,
            name: 'Completed',
            color: '#16a34a',
          },
        ],
      });
    },
    Bar: () => null,
    Line: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Legend: () => null,
  };
});

function makeDay(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    day: '2026-01-01T00:00:00.000Z',
    total: 10,
    completed: 5,
    failed: 0,
    cancelled: 0,
    interrupted: 0,
    inProgress: 5,
    billingErrors: 0,
    ...overrides,
  };
}

function extractChartData(html: string): Array<Record<string, unknown>> {
  const match = html.match(/data-chart-data="([^"]*)"/);
  return JSON.parse(match?.[1]?.replaceAll('&quot;', '"') ?? '[]');
}

describe('CodeReviewDailyChart', () => {
  it('computes successRate over terminal reviews only, excluding inProgress', async () => {
    const { CodeReviewDailyChart } = await import('./CodeReviewDailyChart');
    const html = renderToStaticMarkup(
      React.createElement(CodeReviewDailyChart, { data: [makeDay()] })
    );

    const chartData = extractChartData(html);
    expect(chartData[0].successRate).toBe(100);
    expect(html).toContain('100.0%');
  });

  it('reports a zero success rate when a day has only inProgress reviews', async () => {
    const { CodeReviewDailyChart } = await import('./CodeReviewDailyChart');
    const html = renderToStaticMarkup(
      React.createElement(CodeReviewDailyChart, {
        data: [makeDay({ total: 3, completed: 0, inProgress: 3 })],
      })
    );

    const chartData = extractChartData(html);
    expect(chartData[0].successRate).toBe(0);
    expect(html).toContain('0.0%');
  });
});
