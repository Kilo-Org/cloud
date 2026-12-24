jest.mock('recharts', () => {
  const react = jest.requireActual<typeof React>('react');
  const record = (name: string, props: unknown) => {
    const store = globalThis as typeof globalThis & {
      __rechartsRenderProps?: { name: string; props: unknown }[];
    };
    store.__rechartsRenderProps?.push({ name, props });
  };
  const Chart = ({ children }: { children?: ReactNode }) =>
    react.createElement('div', null, children);
  const Pie = (props: { children?: ReactNode } & Record<string, unknown>) => {
    record('Pie', props);
    return react.createElement('div', null, props.children);
  };
  const Cell = (props: Record<string, unknown>) => {
    record('Cell', props);
    return null;
  };
  const Tooltip = (props: Record<string, unknown>) => {
    record('Tooltip', props);
    return null;
  };
  return {
    ResponsiveContainer: Chart,
    BarChart: Chart,
    PieChart: Chart,
    Bar: Chart,
    Pie,
    Cell,
    Tooltip,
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

const BREAKDOWN_CENTS: UsageBreakdown = {
  ...BREAKDOWN,
  breakdown: [
    { key: 'code', label: 'Code', value: 7_500_000, percentage: 75 },
    { key: 'chat', label: 'Chat', value: 2_500_000, percentage: 25 },
  ],
};

const TEN_ITEMS_BREAKDOWN: UsageBreakdown = {
  breakdown: Array.from({ length: 10 }, (_, index) => ({
    key: `item-${index + 1}`,
    label: `Item ${index + 1}`,
    value: 1_000_000,
    percentage: 10,
  })),
  totalValue: 10_000_000,
  effectiveGranularity: 'day',
};

type RecordedRechartsProps = { name: string; props: Record<string, unknown> };
type RechartsGlobal = typeof globalThis & { __rechartsRenderProps?: RecordedRechartsProps[] };

type PieSlice = {
  key: string;
  label: string;
  value: number;
  percentage: number | null;
};

function renderPieWithProps(props: Partial<React.ComponentProps<typeof BreakdownPieChart>> = {}): {
  html: string;
  entries: RecordedRechartsProps[];
} {
  const entries: RecordedRechartsProps[] = [];
  (globalThis as RechartsGlobal).__rechartsRenderProps = entries;
  try {
    return { html: renderPie(props), entries };
  } finally {
    delete (globalThis as RechartsGlobal).__rechartsRenderProps;
  }
}

function renderBar(props: Partial<React.ComponentProps<typeof BreakdownBarChart>> = {}): string {
  return renderToStaticMarkup(
    React.createElement(BreakdownBarChart, {
      title: 'Features',
      dimension: 'feature',
      data: undefined,
      limit: 10,
      loading: false,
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

    expect(html).toContain('75.0%');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Try again');
  });

  it('reserves the most rows it can show while loading, so the card never grows', () => {
    const html = renderBar({ loading: true });

    expect(html).toContain('role="status"');
    expect(html).toContain('Loading Features');
    expect(html.match(/data-slot="skeleton"/g)).toHaveLength(10);
  });

  it('shows shares of the scope total and an Other row when the list is capped', () => {
    const html = renderBar({ data: BREAKDOWN_CENTS, limit: 2, cappedTotal: 20_000_000 });

    expect(html).toContain('Top 2');
    expect(html).toContain('37.5%');
    expect(html).toContain('Other');
    expect(html).toContain('50.0%');
  });

  it('hides shares when a capped list has no known total', () => {
    const html = renderBar({ data: BREAKDOWN_CENTS, limit: 2, cappedTotal: null });

    expect(html).toContain('Top 2');
    expect(html).not.toContain('75.0%');
    expect(html).not.toContain('Other');
  });

  it('uses server user labels and falls back to labelFor only for unresolved keys', () => {
    const html = renderBar({
      dimension: 'user',
      data: {
        breakdown: [
          { key: 'user-1', label: 'ada@example.test', value: 2, percentage: 2 / 3 },
          { key: 'user-2', label: 'user-2', value: 1, percentage: 1 / 3 },
        ],
        totalValue: 3,
        effectiveGranularity: 'day',
      },
      labelFor: key => `client:${key}`,
    });

    expect(html).toContain('ada@example.test');
    expect(html).not.toContain('client:user-1');
    expect(html).toContain('client:user-2');
  });

  it('makes values clickable and marks the ones the report is filtered to', () => {
    const html = renderBar({
      data: {
        ...BREAKDOWN,
        breakdown: [...BREAKDOWN.breakdown, { key: '', label: '', value: 1, percentage: 0 }],
      },
      selectedValues: ['chat'],
      onToggleValue: () => {},
    });

    // The value-less row cannot be expressed as a filter, so it stays plain.
    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
  });

  it('renders a retryable error alert without a chart-height void', () => {
    const html = renderBar({ isError: true, onRetry: () => {} });

    expect(html).toContain('role="alert"');
    expect(html).toContain('Try again');
    expect(html).toContain('not an empty period');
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

  it('adds the cost a capped breakdown leaves out to Other', () => {
    const html = renderPie({ data: BREAKDOWN_CENTS, cappedTotal: 20_000_000 });

    expect(html).toContain('37.5%');
    expect(html).toContain('Other');
    expect(html).toContain('50.0%');
  });

  it('labels the Other slice with the hidden count when the breakdown is uncapped', () => {
    const { html } = renderPieWithProps({ data: TEN_ITEMS_BREAKDOWN });

    expect(html).toContain('Other (2)');
    expect(html).toContain('20.0%');
    expect(html).toContain('$2.00');
  });

  it('labels the Other slice without a tail count when the breakdown is capped', () => {
    const overflow = renderPieWithProps({
      data: TEN_ITEMS_BREAKDOWN,
      cappedTotal: 20_000_000,
    });
    expect(overflow.html).toContain('Other');
    expect(overflow.html).not.toContain('Other (');
    expect(overflow.html).toContain('$12.00');
    expect(overflow.html).toContain('60.0%');

    const remainder = renderPieWithProps({
      data: BREAKDOWN_CENTS,
      cappedTotal: 20_000_000,
    });
    expect(remainder.html).toContain('Other');
    expect(remainder.html).not.toContain('Other (');
    expect(remainder.html).toContain('$10.00');
    expect(remainder.html).toContain('50.0%');
  });

  it('omits every percentage when a capped breakdown has no known total', () => {
    const overflow = renderPieWithProps({
      data: TEN_ITEMS_BREAKDOWN,
      cappedTotal: null,
    });
    expect(overflow.html).toContain('Other');
    expect(overflow.html).not.toContain('Other (');
    expect(overflow.html).toContain('$1.00');
    expect(overflow.html).toContain('$2.00');
    expect(overflow.html).not.toContain('%');

    const pie = overflow.entries.find(entry => entry.name === 'Pie');
    const slices = pie?.props.data as PieSlice[];
    expect(slices).toHaveLength(9);
    expect(slices.every(slice => slice.percentage === null)).toBe(true);
    const other = slices.find(slice => slice.key === '__other__');
    expect(other).toBeDefined();

    const tooltip = overflow.entries.find(entry => entry.name === 'Tooltip');
    const formatter = tooltip?.props.formatter as (
      value: number,
      name: string,
      item: { payload: PieSlice }
    ) => [string, string];
    expect(formatter(other!.value, other!.label, { payload: other! })).toEqual(['$2.00', 'Other']);

    const noOverflow = renderPieWithProps({ data: BREAKDOWN_CENTS, cappedTotal: null });
    expect(noOverflow.html).toContain('$7.50');
    expect(noOverflow.html).toContain('$2.50');
    expect(noOverflow.html).not.toContain('%');
    const noOverflowPie = noOverflow.entries.find(entry => entry.name === 'Pie');
    const noOverflowTooltip = noOverflow.entries.find(entry => entry.name === 'Tooltip');
    const noOverflowFormatter = noOverflowTooltip?.props.formatter as (
      value: number,
      name: string,
      item: { payload: PieSlice }
    ) => [string, string];
    const noOverflowSlices = noOverflowPie?.props.data as PieSlice[];
    expect(
      noOverflowFormatter(noOverflowSlices[0].value, noOverflowSlices[0].label, {
        payload: noOverflowSlices[0],
      })
    ).toEqual(['$7.50', 'Code']);
  });

  it('includes a one-decimal percentage in the tooltip when the total is known', () => {
    const { entries } = renderPieWithProps({
      data: BREAKDOWN_CENTS,
      cappedTotal: 20_000_000,
    });
    const pie = entries.find(entry => entry.name === 'Pie');
    const slices = pie?.props.data as PieSlice[];
    const tooltip = entries.find(entry => entry.name === 'Tooltip');
    const formatter = tooltip?.props.formatter as (
      value: number,
      name: string,
      item: { payload: PieSlice }
    ) => [string, string];
    expect(formatter(slices[0].value, slices[0].label, { payload: slices[0] })).toEqual([
      '$7.50 (37.5%)',
      'Code',
    ]);
  });

  it('only makes real slices clickable when toggling is enabled', () => {
    const data: UsageBreakdown = {
      breakdown: [
        { key: 'code', label: 'Code', value: 5_000_000, percentage: 50 },
        { key: 'chat', label: 'Chat', value: 3_000_000, percentage: 30 },
        { key: '', label: '', value: 2_000_000, percentage: 20 },
      ],
      totalValue: 10_000_000,
      effectiveGranularity: 'day',
    };
    const onToggleValue = jest.fn();
    const { html, entries } = renderPieWithProps({
      data,
      selectedValues: ['chat'],
      onToggleValue,
    });

    expect(html.match(/<button/g)).toHaveLength(2);
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    const cells = entries.filter(entry => entry.name === 'Cell');
    expect(cells.map(cell => cell.props.cursor)).toEqual(['pointer', 'pointer', undefined]);

    const pie = entries.find(entry => entry.name === 'Pie');
    const onClick = pie?.props.onClick as (data: unknown, index: number) => void;
    onClick({}, 0);
    expect(onToggleValue).toHaveBeenLastCalledWith('feature', 'code');
    onClick({}, 1);
    expect(onToggleValue).toHaveBeenLastCalledWith('feature', 'chat');
    onClick({}, 2);
    expect(onToggleValue).toHaveBeenCalledTimes(2);
  });

  it('keeps the synthetic Other slice non-interactive', () => {
    const onToggleValue = jest.fn();
    const { html, entries } = renderPieWithProps({
      data: TEN_ITEMS_BREAKDOWN,
      onToggleValue,
    });

    expect(html.match(/<button/g)).toHaveLength(8);
    const cells = entries.filter(entry => entry.name === 'Cell');
    expect(cells).toHaveLength(9);
    expect(cells.slice(0, 8).every(cell => cell.props.cursor === 'pointer')).toBe(true);
    expect(cells[8].props.cursor).toBeUndefined();

    const pie = entries.find(entry => entry.name === 'Pie');
    const onClick = pie?.props.onClick as (data: unknown, index: number) => void;
    onClick({}, 8);
    expect(onToggleValue).not.toHaveBeenCalled();
    onClick({}, 0);
    expect(onToggleValue).toHaveBeenCalledWith('feature', 'item-1');
  });

  it('disables all slice interactions when no toggle handler is provided', () => {
    const { html, entries } = renderPieWithProps({ data: TEN_ITEMS_BREAKDOWN });

    expect(html).not.toContain('<button');
    const cells = entries.filter(entry => entry.name === 'Cell');
    expect(cells).toHaveLength(9);
    expect(cells.every(cell => cell.props.cursor === undefined)).toBe(true);

    const pie = entries.find(entry => entry.name === 'Pie');
    const onClick = pie?.props.onClick as (data: unknown, index: number) => void;
    expect(() => onClick({}, 0)).not.toThrow();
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
