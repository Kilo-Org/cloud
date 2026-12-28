import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { RevenueKpiResponse } from '@/lib/revenueKpi';
import type AdminRevenuePageComponent from './page';

type DynamicOptions = { ssr?: boolean; loading?: React.ComponentType };
type ContentComponent = React.ComponentType<Record<string, unknown>>;
type QueryResult = {
  data?: RevenueKpiResponse;
  isLoading: boolean;
  error: unknown;
};

const mockDynamicOptions: DynamicOptions[] = [];
let mockLoaderInvocations = 0;
let mockLoadGate: Promise<void> | null = null;
const mockChartProps: Record<string, unknown>[] = [];
let mockQueryResult: QueryResult = { isLoading: true, error: null };

const emptyResponse: RevenueKpiResponse = {
  data: [],
  multiplierCategories: [],
  firstTopupMultiplierCategories: [],
};
const readyResponse: RevenueKpiResponse = {
  data: [
    {
      transaction_day: '2026-08-11',
      paid_transaction_count: 0,
      paid_total_dollars: 0,
      free_transaction_count: 0,
      free_total_dollars: 0,
      multiplied_transaction_count: 0,
      multiplied_total_dollars: 0,
      unmultiplied_transaction_count: 0,
      unmultiplied_total_dollars: 0,
      collected_service_fee_dollars: 0,
      missed_service_fee_dollars: 0,
      exempted_service_fee_dollars: 0,
      disputed_service_fee_dollars: 0,
      service_fee_charged_count: 0,
      service_fee_missed_count: 0,
      service_fee_exempt_count: 0,
    },
  ],
  multiplierCategories: ['promo'],
  firstTopupMultiplierCategories: ['first-topup'],
};

jest.mock('next/dynamic', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: (loader: () => Promise<unknown>, options: DynamicOptions) => {
      mockDynamicOptions.push(options);
      return function MockDynamic(props: Record<string, unknown>) {
        const [Component, setComponent] = react.useState<ContentComponent | null>(null);
        react.useEffect(() => {
          let cancelled = false;
          const load = async () => {
            if (mockLoadGate) await mockLoadGate;
            if (cancelled) return;
            mockLoaderInvocations += 1;
            const result = await loader();
            if (cancelled) return;
            const resolved =
              typeof result === 'function'
                ? (result as ContentComponent)
                : (result as { default?: ContentComponent }).default;
            setComponent(() => resolved ?? null);
          };
          void load();
          return () => {
            cancelled = true;
          };
        }, []);
        if (!Component) {
          const Loading = options.loading;
          return Loading ? react.createElement(Loading) : null;
        }
        return react.createElement(Component, props);
      };
    },
  };
});

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQueryResult,
}));

jest.mock('@/components/ui/skeleton', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Skeleton: ({ className }: { className?: string }) =>
      react.createElement('div', { 'data-testid': 'skeleton', 'data-class': className }),
  };
});

jest.mock('@/app/admin/components/AdminPage', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('main', null, children),
  };
});

jest.mock('@/components/ui/breadcrumb', () => {
  const react = jest.requireActual<typeof React>('react');
  const span = ({ children }: { children?: React.ReactNode }) =>
    react.createElement('span', null, children);
  return { BreadcrumbItem: span, BreadcrumbPage: span };
});

jest.mock('@/app/admin/components/RevenueStats', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    RevenueStats: () => react.createElement('div', { 'data-testid': 'revenue-stats' }),
  };
});

jest.mock('@/app/admin/components/RevenueDailyChart', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    RevenueDailyChart: (props: Record<string, unknown>) => {
      mockChartProps.push(props);
      return react.createElement('div', {
        'data-testid': 'revenue-daily-chart',
        'data-show-free-credits': String(props.showFreeCredits),
      });
    },
  };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('RevenuePage chart code splitting', () => {
  let root: Root;
  let container: HTMLElement;
  let cleanup: () => void;
  let Page: typeof AdminRevenuePageComponent;

  beforeEach(async () => {
    mockLoaderInvocations = 0;
    mockLoadGate = null;
    mockChartProps.length = 0;
    mockQueryResult = { isLoading: true, error: null };
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    const { default: AdminRevenuePage }: { default: typeof AdminRevenuePageComponent } =
      await import('./page');
    Page = AdminRevenuePage;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  async function renderPage() {
    await act(async () => {
      root.render(createElement(Page));
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  it('registers RevenueDailyChart as a client-only dynamic import with a loading fallback', () => {
    expect(mockDynamicOptions).toHaveLength(1);
    expect(mockDynamicOptions[0].ssr).toBe(false);
    expect(typeof mockDynamicOptions[0].loading).toBe('function');
  });

  it('does not load the chart chunk while loading', async () => {
    await renderPage();

    expect(container.textContent).toContain('Loading...');
    expect(mockLoaderInvocations).toBe(0);
    expect(container.querySelector('[data-testid="revenue-daily-chart"]')).toBeNull();
  });

  it('does not load the chart chunk on error', async () => {
    mockQueryResult = { isLoading: false, error: new Error('boom'), data: undefined };
    await renderPage();

    expect(container.textContent).toContain('Error: boom');
    expect(mockLoaderInvocations).toBe(0);
    expect(container.querySelector('[data-testid="revenue-daily-chart"]')).toBeNull();
  });

  it('does not load the chart chunk when the series is empty', async () => {
    mockQueryResult = { isLoading: false, error: null, data: emptyResponse };
    await renderPage();

    expect(container.textContent).toContain('No revenue in this range.');
    expect(mockLoaderInvocations).toBe(0);
    expect(container.querySelector('[data-testid="revenue-daily-chart"]')).toBeNull();
  });

  it('renders the loading fallback while the chart chunk is pending', async () => {
    let release!: () => void;
    mockLoadGate = new Promise<void>(resolve => {
      release = resolve;
    });
    mockQueryResult = { isLoading: false, error: null, data: readyResponse };
    await renderPage();

    expect(container.querySelector('[data-testid="revenue-stats"]')).not.toBeNull();
    const skeleton = container.querySelector('[data-testid="skeleton"]');
    expect(skeleton?.getAttribute('data-class')).toBe('h-[500px] w-full');
    expect(container.querySelector('[data-testid="revenue-daily-chart"]')).toBeNull();
    expect(mockLoaderInvocations).toBe(0);

    await act(async () => {
      release();
      await new Promise(resolve => setTimeout(resolve, 0));
    });

    expect(container.querySelector('[data-testid="skeleton"]')).toBeNull();
    expect(container.querySelector('[data-testid="revenue-daily-chart"]')).not.toBeNull();
    expect(mockLoaderInvocations).toBe(1);
  });

  it('loads the chart when ready and forwards the response and free credits flag', async () => {
    mockQueryResult = { isLoading: false, error: null, data: readyResponse };
    await renderPage();

    expect(mockLoaderInvocations).toBe(1);
    expect(container.querySelector('[data-testid="revenue-stats"]')).not.toBeNull();
    const chart = container.querySelector('[data-testid="revenue-daily-chart"]');
    expect(chart?.getAttribute('data-show-free-credits')).toBe('false');
    const lastProps = mockChartProps[mockChartProps.length - 1];
    expect(lastProps).toEqual({ ...readyResponse, showFreeCredits: false });
  });
});
