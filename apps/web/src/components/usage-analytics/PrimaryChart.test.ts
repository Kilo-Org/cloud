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
import { OTHER_COLOR } from './colors';
import { PrimaryChart } from './PrimaryChart';
import { OTHER_KEY } from './trend-data';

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

const manySeries = Array.from({ length: 12 }, (_, i) => ({
  datetime: '2026-12-12',
  label: `model-${i}`,
  value: 100 - i,
}));

describe('PrimaryChart error state', () => {
  it('shows the error fallback with retry only when a retry handler is provided', () => {
    const withRetry = render({ data: undefined, isError: true, onRetry: () => {} });
    expect(withRetry).toContain('role="alert"');
    expect(withRetry).toContain('Trends could not be loaded.');
    expect(withRetry).toContain('Try again');
    expect(withRetry).not.toContain('No data for the selected period.');

    const withoutRetry = render({ data: undefined, isError: true });
    expect(withoutRetry).toContain('role="alert"');
    expect(withoutRetry).toContain('Trends could not be loaded.');
    expect(withoutRetry).not.toContain('Try again');
    expect(withoutRetry).not.toContain('No data for the selected period.');
  });

  it('keeps rendering cached data and its legend when a refetch fails', () => {
    const html = render({
      data: {
        effectiveGranularity: 'day',
        timeseries: [
          { datetime: '2026-12-12', label: 'model-a', value: 7 },
          { datetime: '2026-12-12', label: 'model-b', value: 3 },
        ],
      },
      splitByLabel: 'Model',
      isError: true,
      onRetry: () => {},
    });

    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Trends could not be loaded.');
    expect(html).not.toContain('Try again');
    expect(html).not.toContain('No data for the selected period.');
    expect(html).toContain('Split by Model');
    expect(html).toContain('model-a');
    expect(html).toContain('model-b');
  });
});

describe('PrimaryChart hidden series count', () => {
  it('reports how many series are shown when a non-additive metric drops overflow', () => {
    const html = render({
      metric: 'errorRate',
      data: { effectiveGranularity: 'day', timeseries: manySeries },
      splitByLabel: 'Model',
    });

    expect(html).toContain('Split by Model, showing 10 of 12');
  });

  it('omits the hidden count when overflow series fold into Other', () => {
    const html = render({
      metric: 'cost',
      data: { effectiveGranularity: 'day', timeseries: manySeries },
      splitByLabel: 'Model',
    });

    expect(html).toContain('Split by Model');
    expect(html).not.toContain(', showing ');
  });
});

describe('PrimaryChart Other legend', () => {
  it('keeps overflow series non-interactive and outside custom series labels', () => {
    const seriesLabelFor = jest.fn((key: string) =>
      key === OTHER_KEY ? 'mapped-other' : `mapped-${key}`
    );
    const html = render({
      metric: 'cost',
      data: { effectiveGranularity: 'day', timeseries: manySeries },
      splitByLabel: 'Model',
      onToggleSeries: () => {},
      seriesLabelFor,
    });

    expect(html.match(/<button\b/g) ?? []).toHaveLength(10);
    expect(html).toContain('Other (2)');
    expect(html).toContain(OTHER_COLOR);
    expect(html).not.toContain('mapped-other');
    expect(seriesLabelFor).toHaveBeenCalledWith('model-0');
    expect(seriesLabelFor).not.toHaveBeenCalledWith(OTHER_KEY);
  });
});
