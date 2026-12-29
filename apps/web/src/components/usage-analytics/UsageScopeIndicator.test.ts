import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { UsageScopeIndicator } from './UsageScopeIndicator';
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
let scopeState!: typeof UsageDashboardStateModule;

beforeAll(async () => {
  scopeState = await import('./useUsageDashboardState');
});

// The web Jest transform compiles JSX with the classic runtime, so components
// without an explicit React import resolve `React` as a free variable.
(globalThis as { React?: typeof React }).React = React;

describe('UsageScopeIndicator', () => {
  it('shows an organization-wide action to admins viewing My Usage', () => {
    const html = renderToStaticMarkup(
      createElement(UsageScopeIndicator, {
        organizationName: 'Acme',
        canSwitchToOrganization: true,
        onSwitchToOrganization: () => {},
      })
    );

    expect(html).toContain('My Usage');
    expect(html).toContain('Acme');
    expect(html).toContain('View organization-wide usage');
  });

  it('shows only the informational indicator to non-admin members', () => {
    const html = renderToStaticMarkup(
      createElement(UsageScopeIndicator, { organizationName: 'Acme' })
    );

    expect(html).toContain('My Usage');
    expect(html).not.toContain('View organization-wide usage');
  });
});

describe('organization scope defaults and URL params', () => {
  it('defaults admins to the page organization and everyone else to self', () => {
    expect(scopeState.resolveDefaultOrgScope({ orgScope: 'org-1' })).toBe('org-1');
    expect(scopeState.resolveDefaultOrgScope()).toBe(scopeState.ORG_SCOPE_SELF);
  });

  it('restores explicit scope params but falls back to the caller default', () => {
    expect(scopeState.resolveOrgScopeFromParams(new URLSearchParams('scope=self'), 'org-1')).toBe(
      scopeState.ORG_SCOPE_SELF
    );
    expect(
      scopeState.resolveOrgScopeFromParams(new URLSearchParams('scope=child-1'), 'org-1')
    ).toBe('child-1');
    expect(scopeState.resolveOrgScopeFromParams(new URLSearchParams(), 'org-1')).toBe('org-1');
    expect(
      scopeState.resolveOrgScopeFromParams(new URLSearchParams(), scopeState.ORG_SCOPE_SELF)
    ).toBe(scopeState.ORG_SCOPE_SELF);
  });

  it('keeps the default scope out of the URL but persists explicit self for admins', () => {
    const params = new URLSearchParams('period=30d');
    scopeState.serializeOrgScopeParam(params, scopeState.ORG_SCOPE_SELF, 'org-1');
    expect(params.get('scope')).toBe(scopeState.ORG_SCOPE_SELF);
    expect(params.get('period')).toBe('30d');

    scopeState.serializeOrgScopeParam(params, 'org-1', 'org-1');
    expect(params.has('scope')).toBe(false);
    expect(params.get('period')).toBe('30d');
  });
});

describe('useUsageDashboardState organization scope persistence', () => {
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
    let latest: ReturnType<typeof scopeState.useUsageDashboardState> | undefined;
    function Probe() {
      latest = scopeState.useUsageDashboardState(defaultState);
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

  it('persists an admin selecting My Usage and keeps the org default URL clean', () => {
    const current = renderHook({ orgScope: 'org-1' });
    expect(current().state.orgScope).toBe('org-1');
    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();

    act(() => {
      current().setState({ orgScope: scopeState.ORG_SCOPE_SELF });
    });
    const selfUrl = new URL(String(mockReplaceState.mock.calls.at(-1)?.[2] ?? ''));
    expect(selfUrl.searchParams.get('scope')).toBe(scopeState.ORG_SCOPE_SELF);
    expect(mockReplaceState.mock.calls.at(-1)?.[0]).toBe(historyState);
    expect(mockReplaceState.mock.calls.at(-1)?.[1]).toBe('');

    act(() => {
      current().setState({ orgScope: 'org-1' });
    });
    const defaultUrl = new URL(String(mockReplaceState.mock.calls.at(-1)?.[2] ?? ''));
    expect(defaultUrl.searchParams.has('scope')).toBe(false);
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('restores the caller default on popstate to a URL without scope', () => {
    mockSearchParams = new URLSearchParams('scope=self');
    location.search = '?scope=self';
    const current = renderHook({ orgScope: 'org-1' });
    expect(current().state.orgScope).toBe(scopeState.ORG_SCOPE_SELF);

    location.search = '';
    act(() => {
      window.dispatchEvent(new Event('popstate'));
    });
    expect(current().state.orgScope).toBe('org-1');

    location.search = '?scope=self';
    act(() => {
      window.dispatchEvent(new Event('popstate'));
    });
    expect(current().state.orgScope).toBe(scopeState.ORG_SCOPE_SELF);
  });

  it('serializes scope after popstate restoration to the org default', () => {
    mockSearchParams = new URLSearchParams('scope=self');
    location.search = '?scope=self';
    const current = renderHook({ orgScope: 'org-1' });
    expect(current().state.orgScope).toBe(scopeState.ORG_SCOPE_SELF);

    location.search = '';
    mockSearchParams = new URLSearchParams();
    act(() => {
      window.dispatchEvent(new Event('popstate'));
    });
    expect(current().state.orgScope).toBe('org-1');
    expect(mockReplaceState).not.toHaveBeenCalled();

    rafCallbacks.splice(0).forEach(callback => callback(0));

    act(() => {
      current().setState({ orgScope: scopeState.ORG_SCOPE_SELF });
    });
    expect(mockReplaceState).toHaveBeenCalledTimes(1);
    const url = new URL(String(mockReplaceState.mock.calls[0]?.[2] ?? ''));
    expect(url.searchParams.get('scope')).toBe(scopeState.ORG_SCOPE_SELF);
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('defaults non-admin organization members to self', () => {
    const current = renderHook();
    expect(current().state.orgScope).toBe(scopeState.ORG_SCOPE_SELF);
  });

  it('restores dashboard filter defaults from a ?view=ai-usage deep-link reload', () => {
    mockSearchParams = new URLSearchParams('view=ai-usage');
    location.search = '?view=ai-usage';

    const current = renderHook({ orgScope: 'org-1' });

    expect(current().state).toMatchObject({
      period: '7d',
      granularity: 'hour',
      costSource: 'cost',
      chartMetric: 'cost',
      groupBy: 'none',
      personalView: 'personal-only',
      orgScope: 'org-1',
      usageView: 'ai-usage',
    });
    expect(current().state.filters.features).toEqual([]);
    expect(current().state.filters.models).toEqual([]);
    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });
});
