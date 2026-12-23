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
