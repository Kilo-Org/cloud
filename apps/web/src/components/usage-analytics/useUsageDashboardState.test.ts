import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { parseDashboardStateFromParams } from './dashboard-state';
import type * as UsageDashboardStateModule from './useUsageDashboardState';
import type { DashboardState } from './useUsageDashboardState';

const mockReplace = jest.fn<void, [url: string, options?: unknown]>();
let mockSearchParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => mockSearchParams,
}));

// @swc/jest does not hoist `jest.mock` above static imports, so the hook module
// is imported after the navigation mock is registered.
let dashboardState!: typeof UsageDashboardStateModule;

beforeAll(async () => {
  dashboardState = await import('./useUsageDashboardState');
});

describe('parseDashboardStateFromParams grouping', () => {
  it.each(['provider', 'inferenceProvider'])('opens group=%s by inference provider', group => {
    expect(parseDashboardStateFromParams(new URLSearchParams({ group })).groupBy).toBe(
      'inferenceProvider'
    );
  });
});

describe('parseDashboardStateFromParams account filter', () => {
  it('parses valid accounts values and falls back to all', () => {
    expect(
      parseDashboardStateFromParams(new URLSearchParams('accounts=people')).accountFilter
    ).toBe('people');
    expect(parseDashboardStateFromParams(new URLSearchParams('accounts=bots')).accountFilter).toBe(
      'bots'
    );
    expect(parseDashboardStateFromParams(new URLSearchParams('accounts=all')).accountFilter).toBe(
      'all'
    );
    expect(
      parseDashboardStateFromParams(new URLSearchParams('accounts=invalid')).accountFilter
    ).toBe('all');
    expect(parseDashboardStateFromParams(new URLSearchParams()).accountFilter).toBe('all');
  });
});

describe('useUsageDashboardState account filter persistence', () => {
  let root: Root;
  let cleanup: () => void;
  let location: { origin: string; pathname: string; search: string };
  let rafCallbacks: FrameRequestCallback[];

  beforeEach(async () => {
    mockReplace.mockReset();
    mockSearchParams = new URLSearchParams();
    rafCallbacks = [];

    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    location = {
      origin: 'https://example.test',
      pathname: '/organizations/org-1/usage-details',
      search: '',
    };
    // Feed the URL written by `router.replace` back into the navigation mock so
    // subsequent renders read the updated search params, as Next.js would.
    mockReplace.mockImplementation((url: string) => {
      const search = new URL(url).search;
      location.search = search;
      mockSearchParams = new URLSearchParams(search);
    });
    Object.defineProperty(window, 'location', { value: location, configurable: true });
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        rafCallbacks.push(callback);
        return rafCallbacks.length;
      },
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };

    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(element);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function renderHook(defaultState?: Partial<DashboardState>) {
    let latest: ReturnType<typeof dashboardState.useUsageDashboardState> | undefined;
    function Probe() {
      latest = dashboardState.useUsageDashboardState(defaultState);
      return null;
    }
    act(() => {
      root.render(createElement(Probe));
    });
    if (!latest) throw new Error('Hook did not render');
    return () => {
      if (!latest) throw new Error('Hook did not render');
      return latest;
    };
  }

  it('hydrates the account filter from the accounts search param', () => {
    mockSearchParams = new URLSearchParams('accounts=bots');
    location.search = '?accounts=bots';
    const current = renderHook({ orgScope: 'org-1' });

    expect(current().state.accountFilter).toBe('bots');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('serializes non-default account filters and removes accounts for all', () => {
    const current = renderHook({ orgScope: 'org-1' });

    act(() => {
      current().setState({ accountFilter: 'people' });
    });
    expect(new URL(mockReplace.mock.calls.at(-1)?.[0] ?? '').searchParams.get('accounts')).toBe(
      'people'
    );

    act(() => {
      current().setState({ accountFilter: 'bots' });
    });
    expect(new URL(mockReplace.mock.calls.at(-1)?.[0] ?? '').searchParams.get('accounts')).toBe(
      'bots'
    );

    act(() => {
      current().setState({ accountFilter: 'all' });
    });
    expect(new URL(mockReplace.mock.calls.at(-1)?.[0] ?? '').searchParams.has('accounts')).toBe(
      false
    );
  });

  it('opens an old provider grouping link by inference provider on popstate', () => {
    const current = renderHook();
    location.search = '?group=provider';
    act(() => {
      window.dispatchEvent(new Event('popstate'));
    });
    expect(current().state.groupBy).toBe('inferenceProvider');
  });

  it('restores caller defaults on popstate instead of prior state values', () => {
    const defaults: Partial<DashboardState> = {
      period: '30d',
      granularity: 'month',
      costSource: 'market',
      chartMetric: 'tokens',
      groupBy: 'model',
      personalView: 'all-usage',
      orgScope: 'org-1',
      usageView: 'ai-usage',
    };
    mockSearchParams = new URLSearchParams(
      'period=7d&granularity=hour&costSource=cost&metric=cost&group=project&personalView=personal-only&scope=self&view=overview'
    );
    location.search = `?${mockSearchParams.toString()}`;
    const current = renderHook(defaults);
    expect(current().state).toMatchObject({
      period: '7d',
      granularity: 'hour',
      costSource: 'cost',
      chartMetric: 'cost',
      groupBy: 'project',
      personalView: 'personal-only',
      orgScope: 'self',
      usageView: 'overview',
    });

    location.search = '';
    mockSearchParams = new URLSearchParams();
    act(() => {
      window.dispatchEvent(new Event('popstate'));
    });
    expect(current().state).toMatchObject(defaults);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('restores the account filter on popstate and re-serializes later updates', () => {
    mockSearchParams = new URLSearchParams('accounts=people');
    location.search = '?accounts=people';
    const current = renderHook({ orgScope: 'org-1' });
    expect(current().state.accountFilter).toBe('people');

    location.search = '?accounts=bots';
    mockSearchParams = new URLSearchParams('accounts=bots');
    act(() => {
      window.dispatchEvent(new Event('popstate'));
    });
    expect(current().state.accountFilter).toBe('bots');
    expect(mockReplace).not.toHaveBeenCalled();

    location.search = '';
    mockSearchParams = new URLSearchParams();
    act(() => {
      window.dispatchEvent(new Event('popstate'));
    });
    expect(current().state.accountFilter).toBe('all');
    expect(mockReplace).not.toHaveBeenCalled();

    rafCallbacks.splice(0).forEach(callback => callback(0));

    act(() => {
      current().setState({ accountFilter: 'people' });
    });
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(new URL(mockReplace.mock.calls[0]?.[0] ?? '').searchParams.get('accounts')).toBe(
      'people'
    );
  });
});
