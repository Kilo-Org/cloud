jest.mock('recharts', () => {
  const react = jest.requireActual<typeof React>('react');
  const Chart = ({ children }: { children?: ReactNode }) =>
    react.createElement('div', null, children);
  return {
    ResponsiveContainer: Chart,
    AreaChart: () => null,
    Area: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
    XAxis: () => null,
    YAxis: () => null,
  };
});

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { PrimaryChart } from './PrimaryChart';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const range = { startDate: '2026-12-12T00:00:00Z', endDate: '2026-12-13T00:00:00Z' };

function render(props: Partial<React.ComponentProps<typeof PrimaryChart>>) {
  return renderToStaticMarkup(
    React.createElement(PrimaryChart, {
      metric: 'cost',
      costSource: 'cost',
      data: {
        effectiveGranularity: 'day',
        timeseries: [{ datetime: '2026-12-12', value: 5, label: 'model-a' }],
      },
      dateRange: range,
      coverage: range,
      loading: false,
      period: '7d',
      granularity: 'day',
      ...props,
    })
  );
}

describe('PrimaryChart legend', () => {
  it('keeps the only series left by a filter clickable, so the filter can be cleared', () => {
    const html = render({
      splitByLabel: 'Model',
      selectedSeries: ['model-a'],
      onToggleSeries: () => {},
    });

    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('model-a');
  });

  it('offers no filter when no usage has a value for the grouping', () => {
    const html = render({
      data: {
        effectiveGranularity: 'day',
        timeseries: [{ datetime: '2026-12-12', value: 5, label: '' }],
      },
      splitByLabel: 'Project',
      selectedSeries: [],
      onToggleSeries: () => {},
    });

    expect(html).not.toContain('<button');
  });

  it('has no legend without a grouping', () => {
    const html = render({
      data: {
        effectiveGranularity: 'day',
        timeseries: [{ datetime: '2026-12-12', value: 5 }],
      },
    });

    expect(html).not.toContain('<ul');
  });
});

describe('PrimaryChart error fallback', () => {
  it('shows the panel error with retry when no data is available', () => {
    const html = render({ data: undefined, isError: true, onRetry: () => {} });

    expect(html).toContain('role="alert"');
    expect(html).toContain('Trends could not be loaded.');
    expect(html).toContain('Try again');
  });

  it('omits the retry button when no retry handler is provided', () => {
    const html = render({ data: undefined, isError: true });

    expect(html).toContain('role="alert"');
    expect(html).not.toContain('Try again');
  });

  it('keeps cached data and legend visible when a refetch fails', () => {
    const html = render({
      isError: true,
      onRetry: () => {},
      splitByLabel: 'Model',
      selectedSeries: ['model-a'],
      onToggleSeries: () => {},
    });

    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Try again');
    expect(html).toContain('model-a');
  });
});

describe('PrimaryChart hidden series count', () => {
  const timeseries = Array.from({ length: 12 }, (_, i) => ({
    datetime: '2026-12-12',
    value: 12 - i,
    label: `model-${i + 1}`,
  }));

  it('shows how many series are hidden for non-total metrics', () => {
    const html = render({
      metric: 'errorRate',
      data: { effectiveGranularity: 'day', timeseries },
      splitByLabel: 'Model',
    });

    expect(html).toContain(', showing 10 of 12');
  });

  it('omits the hidden suffix when overflow series are aggregated into Other', () => {
    const html = render({
      metric: 'cost',
      data: { effectiveGranularity: 'day', timeseries },
      splitByLabel: 'Model',
    });

    expect(html).not.toContain(', showing');
    expect(html).toContain('Other (2)');
  });
});

describe('PrimaryChart Other legend item', () => {
  const timeseries = Array.from({ length: 12 }, (_, i) => ({
    datetime: '2026-12-12',
    value: 12 - i,
    label: `model-${i + 1}`,
  }));

  it('renders Other as non-interactive while keeping named series clickable', () => {
    const html = render({
      metric: 'cost',
      data: { effectiveGranularity: 'day', timeseries },
      splitByLabel: 'Model',
      onToggleSeries: () => {},
    });

    expect(html.match(/<button/g)).toHaveLength(10);
    expect(html).toContain('<span class="flex items-center gap-1.5 px-1 py-0.5">');
    expect(html).toContain('Other (2)');
  });
});
