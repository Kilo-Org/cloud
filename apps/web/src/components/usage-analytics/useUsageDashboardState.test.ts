import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { parseDashboardStateFromParams } from './dashboard-state';
import type * as UsageDashboardStateModule from './useUsageDashboardState';
import type { DashboardState } from './useUsageDashboardState';

const mockReplaceState = jest.fn<
  void,
  [data: unknown, unused: string, url?: string | URL | null]
>();
const mockRouterReplace = jest.fn<void, [url: string, options?: unknown]>();
let mockSearchParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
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
  let historyState: { marker: string };
  let rafCallbacks: FrameRequestCallback[];

  beforeEach(async () => {
    mockReplaceState.mockReset();
    mockRouterReplace.mockReset();
    mockSearchParams = new URLSearchParams();
    historyState = { marker: 'next-router-state' };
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
    // Feed the URL written by `history.replaceState` back into the navigation
    // mock so subsequent renders read the updated search params, as a browser
    // would on the next render.
    mockReplaceState.mockImplementation((_data, _unused, url) => {
      if (!url) return;
      const search = new URL(String(url)).search;
      location.search = search;
      mockSearchParams = new URLSearchParams(search);
    });
    Object.defineProperty(window, 'location', { value: location, configurable: true });
    Object.defineProperty(window, 'history', {
      value: { state: historyState, replaceState: mockReplaceState },
      configurable: true,
    });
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
    let rerenderProbe: (() => void) | undefined;
    function Probe() {
      const [, setRevision] = React.useState(0);
      rerenderProbe = () => setRevision(revision => revision + 1);
      latest = dashboardState.useUsageDashboardState(defaultState);
      return null;
    }
    act(() => {
      root.render(createElement(Probe));
    });
    if (!latest) throw new Error('Hook did not render');
    const current = () => {
      if (!latest) throw new Error('Hook did not render');
      return latest;
    };
    return Object.assign(current, {
      rerender: () => {
        act(() => {
          rerenderProbe?.();
        });
      },
    });
  }

  it('hydrates the account filter from the accounts search param', () => {
    mockSearchParams = new URLSearchParams('accounts=bots');
    location.search = '?accounts=bots';
    const current = renderHook({ orgScope: 'org-1' });

    expect(current().state.accountFilter).toBe('bots');
    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('serializes non-default account filters and removes accounts for all', () => {
    const current = renderHook({ orgScope: 'org-1' });

    act(() => {
      current().setState({ accountFilter: 'people' });
    });
    expect(
      new URL(String(mockReplaceState.mock.calls.at(-1)?.[2] ?? '')).searchParams.get('accounts')
    ).toBe('people');
    expect(mockReplaceState.mock.calls.at(-1)?.[0]).toBe(historyState);
    expect(mockReplaceState.mock.calls.at(-1)?.[1]).toBe('');

    act(() => {
      current().setState({ accountFilter: 'bots' });
    });
    expect(
      new URL(String(mockReplaceState.mock.calls.at(-1)?.[2] ?? '')).searchParams.get('accounts')
    ).toBe('bots');

    act(() => {
      current().setState({ accountFilter: 'all' });
    });
    expect(
      new URL(String(mockReplaceState.mock.calls.at(-1)?.[2] ?? '')).searchParams.has('accounts')
    ).toBe(false);
    expect(mockRouterReplace).not.toHaveBeenCalled();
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
    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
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
    expect(mockReplaceState).not.toHaveBeenCalled();

    location.search = '';
    mockSearchParams = new URLSearchParams();
    act(() => {
      window.dispatchEvent(new Event('popstate'));
    });
    expect(current().state.accountFilter).toBe('all');
    expect(mockReplaceState).not.toHaveBeenCalled();

    rafCallbacks.splice(0).forEach(callback => callback(0));

    act(() => {
      current().setState({ accountFilter: 'people' });
    });
    expect(mockReplaceState).toHaveBeenCalledTimes(1);
    expect(
      new URL(String(mockReplaceState.mock.calls[0]?.[2] ?? '')).searchParams.get('accounts')
    ).toBe('people');
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('re-syncs the full state on same-page search param navigation without rewriting the URL', () => {
    const current = renderHook({ orgScope: 'org-1' });

    mockSearchParams = new URLSearchParams(
      'period=30d&granularity=day&group=model&accounts=bots&view=ai-usage'
    );
    location.search = `?${mockSearchParams.toString()}`;
    current.rerender();

    expect(current().state).toMatchObject({
      period: '30d',
      granularity: 'day',
      groupBy: 'model',
      accountFilter: 'bots',
      usageView: 'ai-usage',
    });
    expect(mockReplaceState).not.toHaveBeenCalled();

    mockSearchParams = new URLSearchParams('period=7d');
    location.search = '?period=7d';
    current.rerender();

    expect(current().state).toMatchObject({
      period: '7d',
      groupBy: 'none',
      accountFilter: 'all',
      usageView: 'overview',
    });
    expect(mockReplaceState).not.toHaveBeenCalled();
  });

  it('keeps state updates working when history.replaceState throws', () => {
    const current = renderHook({ orgScope: 'org-1' });
    mockReplaceState.mockImplementationOnce(() => {
      throw new Error('SecurityError');
    });

    act(() => {
      current().setState({ accountFilter: 'people' });
    });
    expect(current().state.accountFilter).toBe('people');

    act(() => {
      current().setState({ accountFilter: 'bots' });
    });
    expect(current().state.accountFilter).toBe('bots');
    expect(
      new URL(String(mockReplaceState.mock.calls.at(-1)?.[2] ?? '')).searchParams.get('accounts')
    ).toBe('bots');
  });
});
