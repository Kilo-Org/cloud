let mockChartData: Array<Record<string, unknown>> = [];

jest.mock('recharts', () => {
  const react = jest.requireActual<typeof React>('react');
  const Chart = ({ children }: { children?: ReactNode }) =>
    react.createElement('div', null, children);
  return {
    ResponsiveContainer: Chart,
    ComposedChart: ({
      children,
      data,
    }: {
      children?: ReactNode;
      data: Array<Record<string, unknown>>;
    }) => {
      mockChartData = data;
      return react.createElement('div', null, children);
    },
    Line: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
    XAxis: () => null,
    YAxis: () => null,
    Legend: () => null,
  };
});

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from '@jest/globals';

import type { CodeReviewWaitTimeRow } from '@/app/admin/api/code-reviews/contracts';
import { CodeReviewWaitTimeChart } from './CodeReviewWaitTimeChart';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function row(overrides: Partial<CodeReviewWaitTimeRow>): CodeReviewWaitTimeRow {
  return {
    day: '2026-01-01',
    ownershipType: 'personal',
    avgSeconds: 10,
    p50Seconds: 8,
    p95Seconds: 20,
    count: 2,
    ...overrides,
  };
}

function renderChart(data: CodeReviewWaitTimeRow[], splitByOwnership: boolean) {
  mockChartData = [];
  renderToStaticMarkup(React.createElement(CodeReviewWaitTimeChart, { data, splitByOwnership }));
  return mockChartData;
}

describe('CodeReviewWaitTimeChart', () => {
  it('pivots personal and organization rows into separate series by day', () => {
    const chartData = renderChart(
      [
        row({}),
        row({
          ownershipType: 'organization',
          avgSeconds: 100,
          p50Seconds: 80,
          p95Seconds: 200,
          count: 5,
        }),
      ],
      true
    );

    expect(chartData).toEqual([
      {
        day: '01/01',
        personalAvg: 10,
        personalP50: 8,
        personalP95: 20,
        personalCount: 2,
        organizationAvg: 100,
        organizationP50: 80,
        organizationP95: 200,
        organizationCount: 5,
      },
    ]);
  });

  it('skips unknown ownership values instead of bucketing them into personal', () => {
    const chartData = renderChart(
      [
        row({}),
        row({
          ownershipType: 'unknown' as CodeReviewWaitTimeRow['ownershipType'],
          avgSeconds: 999,
          p50Seconds: 999,
          p95Seconds: 999,
          count: 99,
        }),
        row({
          day: '2026-01-02',
          ownershipType: 'unknown' as CodeReviewWaitTimeRow['ownershipType'],
        }),
      ],
      true
    );

    expect(chartData).toHaveLength(1);
    expect(chartData[0]).toMatchObject({
      day: '01/01',
      personalAvg: 10,
      personalCount: 2,
    });
    expect(chartData[0]).not.toHaveProperty('personalAvg', 999);
  });
});
