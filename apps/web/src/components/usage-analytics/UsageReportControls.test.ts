import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import type * as UsageReportControlsModule from './UsageReportControls';
import type { CostSource, Dimension, Granularity, MetricKey } from './types';

type SelectInvoker = (value: string) => void;

const selectInvokers = new Map<string, SelectInvoker>();

jest.mock('@/components/ui/select', () => {
  const ReactModule = jest.requireActual('react') as typeof React;
  const SelectContext = ReactModule.createContext<SelectInvoker>(() => {});

  function Select({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: SelectInvoker;
    children?: React.ReactNode;
  }) {
    // The maps key off the current value, which is unique per control in tests.
    selectInvokers.set(value, onValueChange);
    return ReactModule.createElement(
      SelectContext.Provider,
      { value: onValueChange },
      ReactModule.createElement('div', { 'data-slot': 'select', 'data-value': value }, children)
    );
  }

  function SelectTrigger({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & { size?: string }) {
    return ReactModule.createElement('button', props, children);
  }

  function SelectValue({ children }: { children?: React.ReactNode }) {
    return ReactModule.createElement('span', { 'data-slot': 'select-value' }, children);
  }

  function SelectContent({ children }: { children?: React.ReactNode }) {
    return ReactModule.createElement('div', { 'data-slot': 'select-content' }, children);
  }

  function SelectItem({ value, children }: { value: string; children?: React.ReactNode }) {
    const onValueChange = ReactModule.useContext(SelectContext);
    return ReactModule.createElement(
      'button',
      { 'data-option': value, onClick: () => onValueChange(value) },
      children
    );
  }

  return { Select, SelectTrigger, SelectValue, SelectContent, SelectItem };
});

(globalThis as { React?: typeof React }).React = React;

let UsageReportControls: typeof UsageReportControlsModule.UsageReportControls;
let METRIC_OPTIONS: typeof UsageReportControlsModule.METRIC_OPTIONS;

beforeAll(async () => {
  ({ UsageReportControls, METRIC_OPTIONS } = await import('./UsageReportControls'));
});

type ControlProps = UsageReportControlsModule.UsageReportControlsProps & {
  showMetric?: boolean;
};

function baseProps(overrides: Partial<ControlProps> = {}): ControlProps {
  return {
    chartMetric: 'cost',
    onChartMetricChange: () => {},
    costSource: 'cost',
    granularity: 'hour',
    onGranularityChange: () => {},
    granularityOptions: ['hour', 'day'],
    groupBy: 'none',
    onGroupByChange: () => {},
    canGroupByUser: false,
    ...overrides,
  };
}

function renderControls(props: ControlProps) {
  const requireFromHere = createRequire(__filename);
  const { parseHTML } = requireFromHere('linkedom') as {
    parseHTML: (html: string) => { window: Window; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: Reflect.get(globalThis, 'IS_REACT_ACT_ENVIRONMENT'),
  };
  Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const root: Root = createRoot(container);
  React.act(() => root.render(React.createElement(UsageReportControls, props)));

  return {
    container,
    cleanup() {
      React.act(() => root.unmount());
      Object.assign(globalThis, previous);
      selectInvokers.clear();
    },
  };
}

function triggerLabels(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll('button[aria-label]'),
    button => button.getAttribute('aria-label') ?? ''
  );
}

function optionsFor(container: HTMLElement, selectValue: string) {
  const select = container.querySelector(`[data-slot="select"][data-value="${selectValue}"]`);
  if (!select) throw new Error(`Missing select with value "${selectValue}"`);
  return Array.from(select.querySelectorAll('[data-option]')).map(option => ({
    value: option.getAttribute('data-option') ?? '',
    label: option.textContent?.trim() ?? '',
  }));
}

function clickOption(container: HTMLElement, optionValue: string) {
  const option = container.querySelector(`[data-option="${optionValue}"]`) as HTMLElement | null;
  if (!option) throw new Error(`Missing option "${optionValue}"`);
  React.act(() => {
    option.click();
  });
}

describe('UsageReportControls', () => {
  it('omits the Metric selector by default and when showMetric is false', () => {
    for (const showMetric of [undefined, false]) {
      const { container, cleanup } = renderControls(
        baseProps(showMetric === undefined ? {} : { showMetric })
      );
      expect(triggerLabels(container)).toEqual(['Granularity: Hour', 'Group by: None']);
      expect(container.querySelector('[data-slot="select"][data-value="cost"]')).toBeNull();
      cleanup();
    }
  });

  it('renders the Metric selector with every METRIC_OPTIONS entry when showMetric is true', () => {
    const { container, cleanup } = renderControls(baseProps({ showMetric: true }));
    expect(triggerLabels(container)).toEqual([
      'Metric: Cost',
      'Granularity: Hour',
      'Group by: None',
    ]);
    expect(optionsFor(container, 'cost').map(option => option.value)).toEqual(METRIC_OPTIONS);
    expect(optionsFor(container, 'cost').find(option => option.value === 'cost')?.label).toBe(
      'Cost'
    );
    cleanup();
  });

  it('formats cost-dependent metric labels for the market cost source', () => {
    const { container, cleanup } = renderControls(
      baseProps({ showMetric: true, costSource: 'market' as CostSource })
    );
    expect(triggerLabels(container)[0]).toBe('Metric: Estimated Market Cost');
    const labels = optionsFor(container, 'cost');
    expect(labels.find(option => option.value === 'cost')?.label).toBe('Estimated Market Cost');
    expect(labels.find(option => option.value === 'costPerRequest')?.label).toBe(
      'Estimated Market Cost / Request'
    );
    cleanup();
  });

  it('includes the User grouping option only when canGroupByUser is true', () => {
    const withoutUser = renderControls(baseProps({ canGroupByUser: false }));
    expect(optionsFor(withoutUser.container, 'none').map(option => option.value)).toEqual([
      'none',
      'feature',
      'model',
      'mode',
      'provider',
      'project',
    ]);
    expect(optionsFor(withoutUser.container, 'none').some(option => option.label === 'User')).toBe(
      false
    );
    withoutUser.cleanup();

    const withUser = renderControls(baseProps({ canGroupByUser: true }));
    expect(optionsFor(withUser.container, 'none').map(option => option.value)).toEqual([
      'none',
      'feature',
      'model',
      'mode',
      'provider',
      'project',
      'user',
    ]);
    expect(withUser.container.textContent).toContain('User');
    withUser.cleanup();
  });

  it('renders only the provided granularities and all grouping labels', () => {
    const { container, cleanup } = renderControls(
      baseProps({
        granularity: 'day',
        granularityOptions: ['day', 'week'] as Granularity[],
        groupBy: 'feature' as Dimension,
      })
    );
    expect(triggerLabels(container)).toEqual(['Granularity: Day', 'Group by: Feature']);
    expect(optionsFor(container, 'day')).toEqual([
      { value: 'day', label: 'Day' },
      { value: 'week', label: 'Week' },
    ]);
    expect(optionsFor(container, 'feature').find(option => option.value === 'none')?.label).toBe(
      'None'
    );
    cleanup();
  });

  it('forwards valid selections to the matching change handlers', () => {
    const onChartMetricChange = jest.fn();
    const onGranularityChange = jest.fn();
    const onGroupByChange = jest.fn();
    const { container, cleanup } = renderControls(
      baseProps({
        showMetric: true,
        canGroupByUser: true,
        onChartMetricChange,
        onGranularityChange,
        onGroupByChange,
      })
    );

    clickOption(container, 'tokens' as MetricKey);
    clickOption(container, 'day');
    clickOption(container, 'user');

    expect(onChartMetricChange).toHaveBeenCalledWith('tokens');
    expect(onGranularityChange).toHaveBeenCalledWith('day');
    expect(onGroupByChange).toHaveBeenCalledWith('user');
    cleanup();
  });

  it('ignores selections absent from the active options list', () => {
    const onChartMetricChange = jest.fn();
    const onGranularityChange = jest.fn();
    const onGroupByChange = jest.fn();
    const { cleanup } = renderControls(
      baseProps({
        showMetric: true,
        canGroupByUser: false,
        granularityOptions: ['hour', 'day'],
        onChartMetricChange,
        onGranularityChange,
        onGroupByChange,
      })
    );

    const groupByInvoker = selectInvokers.get('none');
    const granularityInvoker = selectInvokers.get('hour');
    const metricInvoker = selectInvokers.get('cost');
    expect(groupByInvoker).toBeDefined();
    expect(granularityInvoker).toBeDefined();
    expect(metricInvoker).toBeDefined();

    groupByInvoker?.('user');
    granularityInvoker?.('month');
    metricInvoker?.('notARealMetric');

    expect(onGroupByChange).not.toHaveBeenCalled();
    expect(onGranularityChange).not.toHaveBeenCalled();
    expect(onChartMetricChange).not.toHaveBeenCalled();
    cleanup();
  });
});
