import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ReactNode } from 'react';
import type * as AIAdoptionChartModule from './AIAdoptionChart';
import type { OrganizationAIAdoptionProps } from '@/app/api/organizations/hooks';

// Classic JSX runtime resolution, mirroring the other component tests.
(globalThis as { React?: typeof React }).React = React;

const mockRenderCounts = {
  BarChart: 0,
  Bar: 0,
  BackgroundChart: 0,
};

const mockDrawerState: { open: boolean; metric: string | null } = {
  open: false,
  metric: null,
};

const mockDrawerProps: {
  onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
} = {};

const mockBackgroundChartData: [number[], number[]][] = [];

jest.mock('recharts', () => {
  const ReactActual = jest.requireActual('react') as typeof React;

  const counted =
    (name: 'BarChart' | 'Bar') => (props: { className?: string; children?: ReactNode }) => {
      mockRenderCounts[name] += 1;
      return ReactActual.createElement(
        'div',
        { 'data-chart': name, className: props.className },
        props.children
      );
    };

  return {
    ResponsiveContainer: ({ children }: { children?: ReactNode }) =>
      ReactActual.createElement('div', null, children),
    BarChart: counted('BarChart'),
    Bar: counted('Bar'),
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    Tooltip: () => null,
  };
});

jest.mock('./BackgroundChart', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    BackgroundChart: (props: { data: [number[], number[]] }) => {
      mockRenderCounts.BackgroundChart += 1;
      mockBackgroundChartData.push(props.data);
      return ReactActual.createElement('div', { 'data-background-chart': 'true' });
    },
  };
});

jest.mock('./MetricDetailDrawer', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    MetricDetailDrawer: (props: {
      open: boolean;
      metric: string | null;
      onCloseAutoFocus?: (event: { defaultPrevented: boolean; preventDefault: () => void }) => void;
    }) => {
      mockDrawerState.open = props.open;
      mockDrawerState.metric = props.metric;
      mockDrawerProps.onCloseAutoFocus = props.onCloseAutoFocus;
      return ReactActual.createElement('div', {
        'data-drawer-open': String(props.open),
        'data-drawer-metric': props.metric ?? '',
      });
    },
  };
});

jest.mock('./AIAdoptionDistribution', () => ({ AIAdoptionDistribution: () => null }));
jest.mock('./AIAdoptionEmptyState', () => ({ AIAdoptionEmptyState: () => null }));

jest.mock('@/components/ui/tooltip', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const Passthrough = ({ children }: { children?: ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return { Tooltip: Passthrough, TooltipTrigger: Passthrough, TooltipContent: Passthrough };
});

jest.mock('@/components/ui/select', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const Container = ({ children }: { children?: ReactNode }) =>
    ReactActual.createElement('div', null, children);
  const Trigger = ({
    children,
    'aria-label': ariaLabel,
  }: {
    children?: ReactNode;
    'aria-label'?: string;
  }) =>
    ReactActual.createElement(
      'button',
      { type: 'button', role: 'combobox', 'aria-label': ariaLabel },
      children
    );
  return {
    Select: Container,
    SelectTrigger: Trigger,
    SelectValue: Container,
    SelectContent: Container,
    SelectItem: Container,
  };
});

const { AIAdoptionChart } = jest.requireActual<typeof AIAdoptionChartModule>('./AIAdoptionChart');

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

type Mounted = { root: Root; container: HTMLElement; cleanup: () => void };

let mounted: Mounted | undefined;

const WEEKLY_TRENDS: NonNullable<OrganizationAIAdoptionProps['weeklyTrends']> = {
  frequency: { change: 2.5, trend: 'up' },
  depth: { change: -1.2, trend: 'down' },
  coverage: { change: 0, trend: 'neutral' },
  total: { change: 4.1, trend: 'up' },
};

const ADOPTION: OrganizationAIAdoptionProps = {
  timeseries: Array.from({ length: 7 }, (_, index) => ({
    datetime: new Date(Date.UTC(2026, 11, 1 + index)).toISOString(),
    frequency: 40 + index,
    depth: 20 + index,
    coverage: 10 + index,
  })),
  weeklyTrends: WEEKLY_TRENDS,
  userScores: [],
  isNewOrganization: false,
  isLoading: false,
  unavailable: false,
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function mountChart(
  overrides: {
    adoption?: Partial<OrganizationAIAdoptionProps>;
    periodControl?: ReactNode;
  } = {}
): void {
  const dom = installDom();
  const root = createRoot(dom.container);
  const entry: Mounted = {
    root,
    container: dom.container,
    cleanup: () => {
      act(() => entry.root.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    root.render(
      createElement(AIAdoptionChart, {
        adoption: { ...ADOPTION, ...overrides.adoption },
        organizationId: 'org-1',
        periodControl: overrides.periodControl,
      })
    );
  });
}

/** The props React attached, for pointer handlers linkedom cannot dispatch itself. */
function reactProps(element: Element): Record<string, any> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('not a React element');
  return (element as any)[key];
}

function hoverCard(card: Element, phase: 'enter' | 'leave'): void {
  const props = reactProps(card);
  const handlerNames =
    phase === 'enter'
      ? ['onMouseEnter', 'onMouseOver', 'onPointerEnter']
      : ['onMouseLeave', 'onMouseOut', 'onPointerLeave'];

  act(() => {
    for (const name of handlerNames) {
      const handler = props[name];
      if (typeof handler === 'function') {
        handler({ currentTarget: card, target: card, relatedTarget: null });
      }
    }
  });
}

function trendCard(container: HTMLElement, metric: 'frequency' | 'depth' | 'coverage'): Element {
  const card = container.querySelector(`.metric-card-${metric}`);
  if (!card) throw new Error(`missing ${metric} trend card`);
  return card;
}

beforeEach(() => {
  mockRenderCounts.BarChart = 0;
  mockRenderCounts.Bar = 0;
  mockRenderCounts.BackgroundChart = 0;
  mockDrawerState.open = false;
  mockDrawerState.metric = null;
  mockDrawerProps.onCloseAutoFocus = undefined;
  mockBackgroundChartData.length = 0;
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

describe('AIAdoptionChart hover behavior', () => {
  it('uses CSS hover hooks and never re-renders charts when pointer hover moves across trend cards', () => {
    mountChart();
    const container = mounted!.container;
    const timeline = container.querySelector('.ai-adoption-timeline');
    expect(timeline).not.toBeNull();
    const baselineRenderCounts = { ...mockRenderCounts };
    expect(baselineRenderCounts).toEqual({ BarChart: 1, Bar: 3, BackgroundChart: 4 });

    for (const metric of ['frequency', 'depth', 'coverage'] as const) {
      const card = trendCard(container, metric);
      expect(card.className).toContain(`metric-card-${metric}`);
      expect(timeline!.className).toContain(`:has(.metric-card-${metric}:hover)`);
      hoverCard(card, 'enter');
      hoverCard(card, 'leave');
    }

    const bars = Array.from(container.querySelectorAll('[data-chart="Bar"]'));
    expect(bars.map(bar => bar.className)).toEqual([
      expect.stringContaining('ai-adoption-bar-frequency'),
      expect.stringContaining('ai-adoption-bar-depth'),
      expect.stringContaining('ai-adoption-bar-coverage'),
    ]);
    for (const bar of bars) {
      expect(bar.className).toContain('transition-[fill-opacity]');
      expect(bar.className).toContain('duration-200');
      expect(bar.className).toContain('ease-in-out');
    }

    expect(mockRenderCounts).toEqual(baselineRenderCounts);
  });

  it('opens the metric drawer on trend-card click while keeping Total non-interactive', () => {
    mountChart();
    const container = mounted!.container;

    expect(mockDrawerState).toEqual({ open: false, metric: null });
    const totalCard = container.querySelector('.ai-adoption-timeline .grid')?.firstElementChild;
    expect(totalCard).not.toBeNull();
    expect(reactProps(totalCard!).onClick).toBeUndefined();

    act(() => {
      reactProps(trendCard(container, 'frequency')).onClick({});
    });
    expect(mockDrawerState).toEqual({ open: true, metric: 'frequency' });
    expect(
      container.querySelector('[data-drawer-metric]')?.getAttribute('data-drawer-metric')
    ).toBe('frequency');

    act(() => {
      reactProps(trendCard(container, 'depth')).onClick({});
    });
    expect(mockDrawerState).toEqual({ open: true, metric: 'depth' });

    act(() => {
      reactProps(trendCard(container, 'coverage')).onClick({});
    });
    expect(mockDrawerState).toEqual({ open: true, metric: 'coverage' });
  });

  it('keeps the Total sparkline data reference stable across unrelated re-renders', () => {
    mountChart();
    const container = mounted!.container;
    const initialTotalData = mockBackgroundChartData[0];
    expect(initialTotalData).toBeDefined();

    const beforeClickCalls = mockBackgroundChartData.length;
    act(() => {
      reactProps(trendCard(container, 'frequency')).onClick({});
    });

    expect(mockBackgroundChartData.length).toBeGreaterThan(beforeClickCalls);
    expect(mockBackgroundChartData[beforeClickCalls]).toBe(initialTotalData);
  });
});

describe('AIAdoptionChart keyboard activation', () => {
  it('activates metric cards with Enter and Space while keeping Total non-interactive', () => {
    for (const key of ['Enter', ' '] as const) {
      if (mounted) {
        mounted.cleanup();
        mounted = undefined;
      }
      mountChart();
      const freshContainer = mounted!.container;
      const freshTotalCard = freshContainer.querySelector(
        '.ai-adoption-timeline .grid'
      )?.firstElementChild;
      expect(freshTotalCard).not.toBeNull();
      expect(freshTotalCard!.getAttribute('role')).toBeNull();
      expect(freshTotalCard!.getAttribute('tabindex')).toBeNull();
      expect(reactProps(freshTotalCard!).onKeyDown).toBeUndefined();
      expect(mockDrawerState).toEqual({ open: false, metric: null });

      for (const metric of ['frequency', 'depth', 'coverage'] as const) {
        const card = trendCard(freshContainer, metric);
        expect(card.getAttribute('role')).toBe('button');
        expect(card.getAttribute('tabindex')).toBe('0');
        expect(typeof reactProps(card).onKeyDown).toBe('function');
        expect(mockDrawerState.metric).not.toBe(metric);

        const preventDefault = jest.fn();
        act(() => {
          reactProps(card).onKeyDown({ key, preventDefault });
        });
        expect(preventDefault).toHaveBeenCalledTimes(1);
        expect(mockDrawerState).toEqual({ open: true, metric });
        expect(
          freshContainer.querySelector('[data-drawer-metric]')?.getAttribute('data-drawer-metric')
        ).toBe(metric);
      }
    }
  });

  it('ignores non-activation keys without preventing default or changing the drawer', () => {
    mountChart();
    const container = mounted!.container;
    const coverageCard = trendCard(container, 'coverage');

    act(() => {
      reactProps(coverageCard).onKeyDown({ key: 'Enter', preventDefault: jest.fn() });
    });
    expect(mockDrawerState).toEqual({ open: true, metric: 'coverage' });

    for (const metric of ['frequency', 'depth', 'coverage'] as const) {
      const card = trendCard(container, metric);
      for (const key of ['Tab', 'Escape', 'a']) {
        const preventDefault = jest.fn();
        act(() => {
          reactProps(card).onKeyDown({ key, preventDefault });
        });
        expect(preventDefault).not.toHaveBeenCalled();
        expect(mockDrawerState).toEqual({ open: true, metric: 'coverage' });
        expect(
          container.querySelector('[data-drawer-metric]')?.getAttribute('data-drawer-metric')
        ).toBe('coverage');
      }
    }
  });
});

describe('AIAdoptionChart drawer focus restoration', () => {
  it('restores focus to the card that opened the drawer on click and keyboard activation', () => {
    mountChart();
    const container = mounted!.container;

    for (const [metric, activation] of [
      ['frequency', 'click'],
      ['depth', 'keydown'],
      ['coverage', 'click'],
    ] as const) {
      const card = trendCard(container, metric);
      const focus = jest.fn();
      Object.defineProperty(card, 'focus', { configurable: true, value: focus });

      if (activation === 'click') {
        act(() => {
          reactProps(card).onClick({ currentTarget: card });
        });
      } else {
        act(() => {
          reactProps(card).onKeyDown({
            key: 'Enter',
            preventDefault: jest.fn(),
            currentTarget: card,
          });
        });
      }

      expect(mockDrawerState).toEqual({ open: true, metric });
      const onCloseAutoFocus = mockDrawerProps.onCloseAutoFocus;
      expect(typeof onCloseAutoFocus).toBe('function');
      const preventDefault = jest.fn();
      act(() => {
        onCloseAutoFocus?.({ defaultPrevented: false, preventDefault });
      });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(focus).toHaveBeenCalledTimes(1);
    }
  });
});

describe('AIAdoptionChart metric help tooltips', () => {
  it('renders labeled, focusable button triggers with hidden icons for every metric', () => {
    mountChart();
    const container = mounted!.container;

    const expectedLabels: Record<string, string> = {
      Total: 'About Total',
      Frequency: 'About Frequency',
      Depth: 'About Depth',
      Coverage: 'About Coverage',
    };
    const buttons = Array.from(
      container.querySelectorAll('.ai-adoption-timeline button[aria-label]')
    );
    expect(buttons).toHaveLength(4);
    expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(
      Object.values(expectedLabels)
    );

    for (const button of buttons) {
      expect(button.tagName).toBe('BUTTON');
      expect(button.getAttribute('type')).toBe('button');
      expect(button.getAttribute('aria-label')).toBeTruthy();
      expect(button.className).toContain('focus-visible:ring-2');
      expect(button.className).toContain('focus-visible:outline-none');
      expect(button.className).toContain('cursor-help');
      const icon = button.querySelector('svg');
      expect(icon).not.toBeNull();
      expect(icon!.getAttribute('aria-hidden')).toBe('true');
      expect(icon!.getAttribute('class')).toContain('h-3');
      expect(icon!.getAttribute('class')).toContain('w-3');
    }
  });

  it('stops click and activation-key propagation from help buttons inside trend cards', () => {
    mountChart();
    const container = mounted!.container;

    for (const metric of ['frequency', 'depth', 'coverage'] as const) {
      const card = trendCard(container, metric);
      const button = card.querySelector('button[aria-label]');
      expect(button).not.toBeNull();

      const click = {
        stopPropagation: jest.fn(),
        preventDefault: jest.fn(),
      };
      act(() => {
        reactProps(button!).onClick(click);
      });
      expect(click.stopPropagation).toHaveBeenCalledTimes(1);

      for (const key of ['Enter', ' '] as const) {
        const stopPropagation = jest.fn();
        const preventDefault = jest.fn();
        act(() => {
          reactProps(button!).onKeyDown({
            key,
            stopPropagation,
            preventDefault,
          });
        });
        expect(stopPropagation).toHaveBeenCalledTimes(1);
      }

      expect(mockDrawerState).toEqual({ open: false, metric: null });
      expect(reactProps(card).onClick).toBeDefined();
      expect(reactProps(card).onKeyDown).toBeDefined();
    }
  });

  it('does not swallow non-activation keydowns so Escape and Tab still bubble', () => {
    mountChart();
    const container = mounted!.container;

    for (const metric of ['frequency', 'depth', 'coverage'] as const) {
      const card = trendCard(container, metric);
      const button = card.querySelector('button[aria-label]');
      expect(button).not.toBeNull();

      for (const key of ['Escape', 'Tab', 'a'] as const) {
        const stopPropagation = jest.fn();
        const preventDefault = jest.fn();
        const documentKeydown = jest.fn();

        act(() => {
          reactProps(button!).onKeyDown({
            key,
            stopPropagation,
            preventDefault,
          });
          if (stopPropagation.mock.calls.length === 0) {
            reactProps(card).onKeyDown({ key, stopPropagation, preventDefault });
            if (stopPropagation.mock.calls.length === 0) {
              documentKeydown({ key });
            }
          }
        });

        expect(stopPropagation).not.toHaveBeenCalled();
        expect(preventDefault).not.toHaveBeenCalled();
        expect(documentKeydown).toHaveBeenCalledTimes(1);
        expect(mockDrawerState).toEqual({ open: false, metric: null });
      }
    }
  });

  it('keeps every help trigger keyboard-reachable in DOM order without negative tabindex', () => {
    mountChart();
    const container = mounted!.container;

    const buttons = Array.from(
      container.querySelectorAll('.ai-adoption-timeline button[aria-label]')
    );
    expect(buttons).toHaveLength(4);
    for (const button of buttons) {
      expect(button.getAttribute('disabled')).toBeNull();
      expect(button.getAttribute('tabindex')).toBeNull();
      expect(button.getAttribute('aria-label')?.trim()).toBeTruthy();
    }
    expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual([
      'About Total',
      'About Frequency',
      'About Depth',
      'About Coverage',
    ]);
  });
});

describe('AIAdoptionChart view selector accessibility', () => {
  it('labels the view selector combobox with a non-empty accessible name', () => {
    mountChart();
    const combobox = mounted!.container.querySelector('button[role="combobox"]');
    expect(combobox).not.toBeNull();
    expect(combobox!.getAttribute('aria-label')?.trim()).toBe('AI adoption view');
  });
});

describe('AIAdoptionChart period control visibility', () => {
  it('renders periodControl in loading, unavailable, and ready states', () => {
    const states = [
      ['loading', { isLoading: true, unavailable: false }],
      ['unavailable', { isLoading: false, unavailable: true }],
      ['ready', { isLoading: false, unavailable: false }],
    ] as const;

    for (const [, adoptionOverrides] of states) {
      mountChart({
        adoption: adoptionOverrides,
        periodControl: createElement('div', { 'data-period-control': 'true' }, 'Period control'),
      });
      const container = mounted!.container;

      const periodControl = container.querySelector('[data-period-control="true"]');
      expect(periodControl).not.toBeNull();
      expect(periodControl!.textContent).toContain('Period control');

      const headerText = periodControl!.parentElement?.parentElement?.textContent ?? '';
      expect(headerText).toContain('AI Adoption Score');
      if (adoptionOverrides.isLoading || adoptionOverrides.unavailable) {
        expect(headerText).not.toContain('Timeline');
        expect(headerText).not.toContain('Distribution');
        expect(headerText).not.toContain('Current');
      } else {
        expect(headerText).toContain('Timeline');
        expect(headerText).toContain('Current');
      }

      const cleanup = mounted!.cleanup;
      cleanup();
      mounted = undefined;
    }
  });
});
