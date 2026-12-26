import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  METRIC_OPTIONS,
  UsageReportControls,
  type UsageReportControlsProps,
} from './UsageReportControls';
import { groupByOptionsFor } from './control-derivations';
import {
  metricLabelForCostSource,
  type Dimension,
  type Granularity,
  type MetricKey,
} from './types';

type SelectProps = {
  value?: string;
  onValueChange?: (value: string) => void;
  children?: React.ReactNode;
};

let mockSelectCalls: SelectProps[] = [];

// Radix Select does not render its closed popup during SSR and mounts a portal
// linkedom cannot host. Expose the trigger, selected value, options and
// onValueChange handler as plain markup so the control behavior can be tested.
jest.mock('@/components/ui/select', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const SelectContext = ReactActual.createContext<(value: string) => void>(() => {});

  return {
    Select: (props: SelectProps) => {
      mockSelectCalls.push(props);
      return ReactActual.createElement(
        SelectContext.Provider,
        { value: props.onValueChange ?? (() => {}) },
        ReactActual.createElement(
          'div',
          { 'data-select': 'true', 'data-value': props.value ?? '' },
          props.children
        )
      );
    },
    SelectTrigger: ({
      children,
      size: _size,
      ...props
    }: React.ButtonHTMLAttributes<HTMLButtonElement> & { size?: 'sm' | 'default' }) =>
      ReactActual.createElement(
        'button',
        { type: 'button', 'data-slot': 'select-trigger', ...props },
        children
      ),
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', { 'data-slot': 'select-content' }, children),
    SelectItem: ({ children, value }: { children?: React.ReactNode; value: string }) => {
      const onValueChange = ReactActual.useContext(SelectContext);
      return ReactActual.createElement(
        'button',
        {
          type: 'button',
          'data-slot': 'select-item',
          'data-value': value,
          onClick: () => onValueChange(value),
        },
        children
      );
    },
    SelectValue: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('span', { 'data-slot': 'select-value' }, children),
  };
});

// The web Jest transform compiles JSX with the classic runtime, so components
// without an explicit React import resolve `React` as a free variable.
(globalThis as { React?: typeof React }).React = React;

const { parseHTML } = createRequire(__filename)('linkedom') as {
  parseHTML: (html: string) => { document: Document };
};

type TestProps = UsageReportControlsProps & { showMetric?: boolean };

function baseProps(): UsageReportControlsProps {
  return {
    chartMetric: 'cost',
    onChartMetricChange: jest.fn(),
    costSource: 'cost',
    granularity: 'day',
    onGranularityChange: jest.fn(),
    granularityOptions: ['hour', 'day'],
    groupBy: 'model',
    onGroupByChange: jest.fn(),
    canGroupByUser: false,
  };
}

function renderControls(overrides: Partial<TestProps> = {}) {
  mockSelectCalls = [];
  const props = { ...baseProps(), ...overrides };
  const markup = renderToStaticMarkup(React.createElement(UsageReportControls, props));
  const { document } = parseHTML(`<html><body>${markup}</body></html>`);
  return { document, markup, calls: mockSelectCalls };
}

function selectTriggerLabels(document: Document): string[] {
  return Array.from(
    document.querySelectorAll('[data-slot="select-trigger"]'),
    element => element.getAttribute('aria-label') ?? ''
  );
}

function selectValueLabels(document: Document): string[] {
  return Array.from(
    document.querySelectorAll('[data-slot="select-value"]'),
    element => element.textContent?.trim() ?? ''
  );
}

function selectOptions(document: Document, label: string): string[] {
  const wrapper = Array.from(document.querySelectorAll('[data-select]')).find(element =>
    element
      .querySelector('[data-slot="select-trigger"]')
      ?.getAttribute('aria-label')
      ?.startsWith(`${label}: `)
  );
  if (!wrapper) throw new Error(`Missing select: ${label}`);
  return Array.from(
    wrapper.querySelectorAll('[data-slot="select-item"]'),
    element => element.textContent?.trim() ?? ''
  );
}

describe('UsageReportControls', () => {
  it('omits the Metric selector unless showMetric is enabled', () => {
    const defaultRender = renderControls();
    expect(selectTriggerLabels(defaultRender.document)).toEqual([
      'Granularity: Day',
      'Group by: Model',
    ]);

    const hiddenRender = renderControls({ showMetric: false });
    expect(selectTriggerLabels(hiddenRender.document)).toEqual([
      'Granularity: Day',
      'Group by: Model',
    ]);

    const trendsRender = renderControls({ showMetric: true });
    expect(selectTriggerLabels(trendsRender.document)).toEqual([
      'Metric: Cost',
      'Granularity: Day',
      'Group by: Model',
    ]);
  });

  it.each([
    ['cost', 'Cost', 'Cost / Request'],
    ['market', 'Estimated Market Cost', 'Estimated Market Cost / Request'],
  ] as const)(
    'labels the %s metric selector and options from the cost source',
    (costSource, costLabel, costPerRequestLabel) => {
      const costRender = renderControls({
        showMetric: true,
        costSource,
        chartMetric: 'cost',
      });
      expect(selectTriggerLabels(costRender.document)[0]).toBe(`Metric: ${costLabel}`);
      expect(selectValueLabels(costRender.document)[0]).toBe(costLabel);
      expect(selectOptions(costRender.document, 'Metric')).toEqual(
        METRIC_OPTIONS.map(metric => metricLabelForCostSource(metric, costSource))
      );

      const perRequestRender = renderControls({
        showMetric: true,
        costSource,
        chartMetric: 'costPerRequest',
      });
      expect(selectTriggerLabels(perRequestRender.document)[0]).toBe(
        `Metric: ${costPerRequestLabel}`
      );
      expect(selectValueLabels(perRequestRender.document)[0]).toBe(costPerRequestLabel);
    }
  );

  it('offers the User grouping only when canGroupByUser is enabled', () => {
    const withoutUser = renderControls({ canGroupByUser: false });
    expect(selectOptions(withoutUser.document, 'Group by')).toEqual([
      'None',
      'Feature',
      'Model',
      'Mode',
      'Provider',
      'Project',
    ]);

    const withUser = renderControls({ canGroupByUser: true });
    expect(selectOptions(withUser.document, 'Group by')).toEqual([
      'None',
      'Feature',
      'Model',
      'Mode',
      'Provider',
      'Project',
      'User',
    ]);
  });

  it('reuses precomputed group-by option lists across renders', () => {
    const withoutUser = groupByOptionsFor(false);
    const withUser = groupByOptionsFor(true);

    expect(groupByOptionsFor(false)).toBe(withoutUser);
    expect(groupByOptionsFor(true)).toBe(withUser);
    expect(withoutUser).not.toContain('user');
    expect(withUser).toContain('user');
  });

  it('renders only the supplied granularity options', () => {
    const { document } = renderControls({
      granularity: 'month',
      granularityOptions: ['week', 'month'],
    });

    expect(selectTriggerLabels(document)).toEqual(['Granularity: Month', 'Group by: Model']);
    expect(selectValueLabels(document)).toEqual(['Month', 'Model']);
    expect(selectOptions(document, 'Granularity')).toEqual(['Week', 'Month']);
  });

  it('forwards valid selections and ignores values outside the active options', () => {
    const onChartMetricChange = jest.fn<void, [MetricKey]>();
    const onGranularityChange = jest.fn<void, [Granularity]>();
    const onGroupByChange = jest.fn<void, [Dimension | 'none']>();

    const { calls } = renderControls({
      showMetric: true,
      granularityOptions: ['day', 'week'],
      canGroupByUser: false,
      onChartMetricChange,
      onGranularityChange,
      onGroupByChange,
    });

    expect(calls).toHaveLength(3);
    const [metric, granularity, groupBy] = calls;

    metric.onValueChange?.('costPerRequest');
    metric.onValueChange?.('not-a-metric' as MetricKey);
    expect(onChartMetricChange).toHaveBeenCalledTimes(1);
    expect(onChartMetricChange).toHaveBeenCalledWith('costPerRequest');

    granularity.onValueChange?.('week');
    granularity.onValueChange?.('month' as Granularity);
    granularity.onValueChange?.('not-a-granularity' as Granularity);
    expect(onGranularityChange).toHaveBeenCalledTimes(1);
    expect(onGranularityChange).toHaveBeenCalledWith('week');

    groupBy.onValueChange?.('feature');
    groupBy.onValueChange?.('user' as Dimension);
    groupBy.onValueChange?.('unknown' as Dimension);
    expect(onGroupByChange).toHaveBeenCalledTimes(1);
    expect(onGroupByChange).toHaveBeenCalledWith('feature');
  });

  it('forwards the User grouping when canGroupByUser is enabled', () => {
    const onGroupByChange = jest.fn<void, [Dimension | 'none']>();
    const { calls } = renderControls({ canGroupByUser: true, onGroupByChange });

    const groupBy = calls[1];
    groupBy.onValueChange?.('user');
    expect(onGroupByChange).toHaveBeenCalledWith('user');
  });
});
