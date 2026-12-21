jest.mock('recharts', () => {
  const react = jest.requireActual<typeof React>('react');
  const Chart = ({ children }: { children?: ReactNode }) =>
    react.createElement('div', null, children);
  return {
    ResponsiveContainer: Chart,
    BarChart: Chart,
    PieChart: Chart,
    Bar: Chart,
    Pie: Chart,
    Cell: () => null,
    Tooltip: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
  };
});

import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BreakdownBarChart } from './BreakdownBarChart';
import { BreakdownPieChart } from './BreakdownPieChart';
import { nextWiderPeriod } from './BreakdownEmptyState';
import type { UsageBreakdown } from './types';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const BREAKDOWN: UsageBreakdown = {
  breakdown: [
    { key: 'code', label: 'Code', value: 750, percentage: 75 },
    { key: 'chat', label: 'Chat', value: 250, percentage: 25 },
  ],
  totalValue: 1000,
  effectiveGranularity: 'day',
};

function renderBar(props: Partial<React.ComponentProps<typeof BreakdownBarChart>> = {}): string {
  return renderToStaticMarkup(
    React.createElement(BreakdownBarChart, {
      title: 'Features',
      dimension: 'feature',
      data: undefined,
      loading: false,
      metric: 'cost',
      ...props,
    })
  );
}

function renderPie(props: Partial<React.ComponentProps<typeof BreakdownPieChart>> = {}): string {
  return renderToStaticMarkup(
    React.createElement(BreakdownPieChart, {
      title: 'Features',
      dimension: 'feature',
      data: undefined,
      loading: false,
      ...props,
    })
  );
}

describe('BreakdownBarChart states', () => {
  it('renders a compact contextual empty state with a wider-period action', () => {
    const html = renderBar({ period: '7d', onExpandPeriod: () => {} });

    expect(html).toContain('No feature usage in Past Week');
    expect(html).toContain('Nothing was recorded in Past Week.');
    expect(html).toContain('View Past Month');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain('bg-muted/20');
    expect(html).not.toContain('No data.');
    expect(html).not.toContain('height:420px');
  });

  it('offers Clear filters instead of widening when filters are active', () => {
    const html = renderBar({
      period: '7d',
      hasActiveFilters: true,
      onExpandPeriod: () => {},
      onClearFilters: () => {},
    });

    expect(html).toContain('No feature usage matches your filters');
    expect(html).toContain('Past Week with the active filters');
    expect(html).toContain('Clear filters');
    expect(html).not.toContain('View Past Month');
  });

  it('omits the wider-period action on the widest period', () => {
    const html = renderBar({ period: '1y', onExpandPeriod: () => {} });

    expect(html).toContain('No feature usage in Past Year');
    expect(html).toContain('Nothing was recorded in Past Year.');
    expect(html).not.toContain('wider date range');
    expect(html).not.toContain('View ');
  });

  it('keeps cached data on screen when a background refetch fails', () => {
    const html = renderBar({ data: BREAKDOWN, isError: true, onRetry: () => {} });

    expect(html).toContain('height:420px');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Try again');
  });

  it('keeps the fixed chart height for loading and loaded states', () => {
    const loadingHtml = renderBar({ loading: true });
    expect(loadingHtml).toContain('role="status"');
    expect(loadingHtml).toContain('Loading Features');
    expect(loadingHtml).toContain('height:420px');
    expect(loadingHtml).not.toContain('No data.');

    const loadedHtml = renderBar({ data: BREAKDOWN });
    expect(loadedHtml).toContain('height:420px');
    expect(loadedHtml).not.toContain('No feature usage');
    expect(loadedHtml).not.toContain('No data.');
  });

  it('renders a retryable error alert without a chart-height void', () => {
    const html = renderBar({ isError: true, onRetry: () => {} });

    expect(html).toContain('role="alert"');
    expect(html).toContain('Try again');
    expect(html).toContain('not an empty period');
    expect(html).not.toContain('height:420px');
    expect(html).not.toContain('No data.');
  });

  it('omits Try again for non-retryable errors', () => {
    const html = renderBar({ isError: true });

    expect(html).toContain('role="alert"');
    expect(html).not.toContain('Try again');
    expect(html).toContain('Refresh the page or try again later.');
  });
});

describe('BreakdownPieChart states', () => {
  it('renders a compact contextual empty state with a wider-period action', () => {
    const html = renderPie({ period: '30d', onExpandPeriod: () => {} });

    expect(html).toContain('No feature usage in Past Month');
    expect(html).toContain('View Past Year');
    expect(html).toContain('min-h-11');
    expect(html).not.toContain('bg-muted/20');
    expect(html).not.toContain('No data.');
  });

  it('offers Clear filters when filters are active', () => {
    const html = renderPie({
      period: '30d',
      hasActiveFilters: true,
      onClearFilters: () => {},
    });

    expect(html).toContain('No feature usage matches your filters');
    expect(html).toContain('Clear filters');
    expect(html).not.toContain('View Past Year');
  });

  it('omits the wider-period action on the widest period', () => {
    const html = renderPie({ period: '1y', onExpandPeriod: () => {} });

    expect(html).toContain('No feature usage in Past Year');
    expect(html).toContain('Nothing was recorded in Past Year.');
    expect(html).not.toContain('wider date range');
    expect(html).not.toContain('View ');
  });

  it('keeps cached data on screen when a background refetch fails', () => {
    const html = renderPie({ data: BREAKDOWN, isError: true, onRetry: () => {} });

    expect(html).toContain('75.0%');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Try again');
  });

  it('renders a labelled loading status', () => {
    const html = renderPie({ loading: true });

    expect(html).toContain('role="status"');
    expect(html).toContain('Loading Features');
    expect(html).not.toContain('No data.');
  });

  it('renders slices and legend in the loaded state', () => {
    const html = renderPie({ data: BREAKDOWN });

    expect(html).toContain('Code');
    expect(html).toContain('75.0%');
    expect(html).not.toContain('No feature usage');
  });

  it('renders retryable and non-retryable error alerts', () => {
    const retryable = renderPie({ isError: true, onRetry: () => {} });
    expect(retryable).toContain('role="alert"');
    expect(retryable).toContain('Try again');
    expect(retryable).not.toContain('No data.');

    const nonRetryable = renderPie({ isError: true });
    expect(nonRetryable).toContain('role="alert"');
    expect(nonRetryable).not.toContain('Try again');
    expect(nonRetryable).toContain('Refresh the page or try again later.');
  });
});

describe('nextWiderPeriod', () => {
  it('walks each period to the next wider window and stops at 1y', () => {
    expect(nextWiderPeriod('today')).toBe('7d');
    expect(nextWiderPeriod('yesterday')).toBe('7d');
    expect(nextWiderPeriod('7d')).toBe('30d');
    expect(nextWiderPeriod('30d')).toBe('1y');
    expect(nextWiderPeriod('1y')).toBeUndefined();
    expect(nextWiderPeriod(undefined)).toBeUndefined();
  });
});
