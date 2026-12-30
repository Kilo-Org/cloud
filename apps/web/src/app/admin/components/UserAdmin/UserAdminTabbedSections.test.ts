import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useContext, useEffect, useState, type ReactNode } from 'react';
import type { UserDetailProps } from '@/types/admin';
import type { GuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import type { createRoot as createRootFactory } from 'react-dom/client';
import type { UserAdminTabbedSections as UserAdminTabbedSectionsComponent } from './UserAdminTabbedSections';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

const mockRouterReplace = jest.fn<(href: string, options?: { scroll?: boolean }) => void>();
const mockRouterRefresh = jest.fn();
const mockUsePathname = jest.fn(() => '/admin/users/user-1');
let mockOnValueChange: ((value: string) => void) | undefined;

const mockMounts: Record<string, number> = {};
const mockTabListeners = new Set<() => void>();
let mockTabParam: string | null = null;
let mockTabVersion = 0;

function mockSetTabParam(value: string | null) {
  mockTabParam = value;
  mockTabVersion += 1;
  for (const listener of mockTabListeners) listener();
}

function mockGetTabVersion() {
  return mockTabVersion;
}

function mockSubscribeTab(listener: () => void) {
  mockTabListeners.add(listener);
  return () => {
    mockTabListeners.delete(listener);
  };
}

function mockProbe(name: string) {
  return function Probe() {
    const [draft, setDraft] = useState(0);
    useEffect(() => {
      mockMounts[name] = (mockMounts[name] ?? 0) + 1;
    }, []);
    return createElement(
      'div',
      { 'data-probe': name },
      createElement('span', { 'data-draft': name }, String(draft)),
      createElement(
        'button',
        {
          type: 'button',
          'data-increment': name,
          onClick: () => setDraft(value => value + 1),
        },
        'increment'
      )
    );
  };
}

jest.mock('next/navigation', () => ({
  useSearchParams: () => {
    React.useSyncExternalStore(mockSubscribeTab, mockGetTabVersion, mockGetTabVersion);
    return new URLSearchParams(mockTabParam ? `tab=${mockTabParam}` : '');
  },
  useRouter: () => ({ replace: mockRouterReplace, refresh: mockRouterRefresh }),
  usePathname: () => mockUsePathname(),
}));

const mockTabsContext = React.createContext<{
  value: string;
  onValueChange: (value: string) => void;
}>({ value: '', onValueChange: () => {} });

jest.mock('@/components/ui/tabs', () => {
  const Tabs = ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children?: ReactNode;
  }) => {
    mockOnValueChange = onValueChange;
    return createElement(
      mockTabsContext.Provider,
      { value: { value, onValueChange } },
      createElement('div', { 'data-active-tab': value }, children)
    );
  };
  const TabsList = ({ children }: { children?: ReactNode }) =>
    createElement('div', { role: 'tablist' }, children);
  const TabsTrigger = ({ value, children }: { value: string; children?: ReactNode }) => {
    const context = useContext(mockTabsContext);
    const active = context.value === value;
    return createElement(
      'button',
      {
        type: 'button',
        role: 'tab',
        'data-tab': value,
        'data-tab-trigger': value,
        'data-state': active ? 'active' : 'inactive',
        onClick: () => context.onValueChange(value),
      },
      children
    );
  };
  const TabsContent = ({
    value,
    forceMount,
    hidden,
    className,
    children,
  }: {
    value: string;
    forceMount?: boolean;
    hidden?: boolean;
    className?: string;
    children?: ReactNode;
  }) => {
    const context = useContext(mockTabsContext);
    const active = context.value === value;
    if (!active && !forceMount) return null;
    return createElement(
      'div',
      {
        'data-panel': value,
        'data-state': active ? 'active' : 'inactive',
        'data-content': active ? value : undefined,
        hidden: active ? undefined : hidden,
        className,
      },
      children
    );
  };
  return { Tabs, TabsList, TabsTrigger, TabsContent };
});

jest.mock('./UserAdminAccountInfo', () => ({
  UserAdminAccountInfo: () => createElement('div', { 'data-account-info': true }),
}));
jest.mock('./UserAdminUsageBilling', () => ({
  UserAdminUsageBilling: mockProbe('billing'),
}));
jest.mock('./UserAdminCreditGrant', () => ({ UserAdminCreditGrant: () => null }));
jest.mock('./UserAdminCreditTransactions', () => ({ UserAdminCreditTransactions: () => null }));
jest.mock('./UserAdminPaymentMethods', () => ({ UserAdminPaymentMethods: () => null }));
jest.mock('./UserAdminInvoices', () => ({ UserAdminInvoices: () => null }));
jest.mock('./UserAdminKiloPass', () => ({ UserAdminKiloPass: () => null }));
jest.mock('./UserAdminOrganizations', () => ({
  UserAdminOrganizations: mockProbe('organizations'),
}));
jest.mock('./UserAdminKiloClaw', () => ({
  UserAdminKiloClaw: mockProbe('kiloclaw'),
}));
jest.mock('./UserAdminNotes', () => ({ UserAdminNotes: () => null }));
jest.mock('./UserAdminStytchFingerprints', () => ({ UserAdminStytchFingerprints: () => null }));
jest.mock('./UserAdminReferrals', () => ({ UserAdminReferrals: () => null }));
jest.mock('./ReleaseEmailAddressButton', () => ({ ReleaseEmailAddressButton: () => null }));
jest.mock('./UserAdminGdprRemoval', () => ({
  UserAdminGdprRemoval: mockProbe('admin-tools'),
}));

function installDom() {
  const location = new URL('https://example.test/admin/users/user-1');
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location }
  );
  const history = {
    state: null as unknown,
    replaceState: jest.fn((state: unknown, _title: string, url: string) => {
      history.state = state;
      const parsed = new URL(url, location.href);
      location.pathname = parsed.pathname;
      location.search = parsed.search;
      location.hash = parsed.hash;
    }),
  };
  Object.defineProperty(window, 'history', {
    configurable: true,
    writable: true,
    value: history,
  });
  const pageWindow = new Proxy(window, {
    get(target, property, receiver) {
      if (property === 'location') return location;
      return Reflect.get(target, property, receiver);
    },
  }) as typeof window;
  const globals: Record<string, unknown> = {
    React,
    window: pageWindow,
    document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    location,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    container: container as HTMLElement,
    window: pageWindow,
    location,
    history,
    mockReplaceState: history.replaceState,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

const userProps = {
  id: 'user-1',
  google_user_email: '',
  organization_memberships: [],
  promoCreditCategories: [],
} as unknown as UserDetailProps & {
  promoCreditCategories: readonly GuiCreditCategory[];
};

describe('UserAdminTabbedSections', () => {
  let dom: ReturnType<typeof installDom>;
  let root: ReturnType<typeof createRootFactory> | undefined;
  let createRoot: typeof createRootFactory;
  let UserAdminTabbedSections: typeof UserAdminTabbedSectionsComponent;

  function panel(tab: string) {
    return dom.container.querySelector(`[data-panel="${tab}"]`);
  }

  function trigger(tab: string) {
    const found = dom.container.querySelector<HTMLButtonElement>(`[data-tab-trigger="${tab}"]`);
    if (!found) throw new Error(`Tab trigger missing: ${tab}`);
    return found;
  }

  function probe(tab: string) {
    return dom.container.querySelector(`[data-probe="${tab}"]`);
  }

  function activeTab(): string | null {
    return (
      dom.container.querySelector('[data-active-tab]')?.getAttribute('data-active-tab') ?? null
    );
  }

  function activeContent(): string | null {
    return dom.container.querySelector('[data-content]')?.getAttribute('data-content') ?? null;
  }

  function lastReplaceUrl(): URL {
    const call = dom.mockReplaceState.mock.calls[dom.mockReplaceState.mock.calls.length - 1];
    return new URL(call?.[2] ?? '', 'https://example.test');
  }

  async function renderComponent(search = '', hash = '') {
    const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
    mockSetTabParam(params.get('tab'));
    dom.location.pathname = '/admin/users/user-1';
    dom.location.search = search;
    dom.location.hash = hash;
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(createElement(UserAdminTabbedSections, userProps));
    });
  }

  async function render() {
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(createElement(UserAdminTabbedSections, userProps));
      await Promise.resolve();
    });
  }

  async function selectTab(value: string) {
    const button = dom.container.querySelector(`[data-tab="${value}"]`);
    if (!button) throw new Error(`Missing tab button: ${value}`);
    await act(async () => {
      button.dispatchEvent(new (dom.window.Event as typeof Event)('click', { bubbles: true }));
    });
  }

  async function click(element: Element | null) {
    if (!element) throw new Error('Element missing');
    await act(async () => {
      (element as HTMLElement).click();
      await Promise.resolve();
    });
  }

  beforeEach(async () => {
    root = undefined;
    jest.clearAllMocks();
    mockRouterReplace.mockReset();
    mockRouterRefresh.mockReset();
    mockUsePathname.mockClear();
    mockOnValueChange = undefined;
    for (const key of Object.keys(mockMounts)) delete mockMounts[key];
    mockTabParam = null;
    mockTabVersion = 0;
    mockTabListeners.clear();
    dom = installDom();
    dom.mockReplaceState.mockClear();
    dom.mockReplaceState.mockImplementation((state, _title, url) => {
      dom.history.state = state;
      const parsed = new URL(url, 'https://example.test');
      dom.location.pathname = parsed.pathname;
      dom.location.search = parsed.search;
      dom.location.hash = parsed.hash;
    });
    dom.location.pathname = '/admin/users/user-1';
    dom.location.search = '';
    dom.location.hash = '';
    dom.history.state = { from: 'test' };
    ({ createRoot } = await import('react-dom/client'));
    ({ UserAdminTabbedSections } = await import('./UserAdminTabbedSections'));
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
    dom.cleanup();
  });

  it('derives the initial active tab from the tab search parameter', async () => {
    await renderComponent('?tab=organizations', '');

    expect(activeTab()).toBe('organizations');
    expect(activeContent()).toBe('organizations');
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(dom.mockReplaceState).not.toHaveBeenCalled();
  });

  it('defaults to billing when the tab parameter is missing', async () => {
    await renderComponent('', '');

    expect(activeTab()).toBe('billing');
    expect(activeContent()).toBe('billing');
  });

  it('defaults to billing when the tab parameter is invalid', async () => {
    await renderComponent('?tab=unknown', '');

    expect(activeTab()).toBe('billing');
    expect(activeContent()).toBe('billing');
  });

  it('updates state and URL without router navigation while keeping query and hash', async () => {
    await renderComponent('?foo=bar', '#section');

    expect(activeTab()).toBe('billing');

    await selectTab('organizations');

    expect(activeTab()).toBe('organizations');
    expect(activeContent()).toBe('organizations');
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(dom.mockReplaceState).toHaveBeenCalledTimes(1);
    expect(dom.mockReplaceState.mock.calls[0]?.[0]).toEqual({ from: 'test' });
    const url = lastReplaceUrl();
    expect(url.pathname).toBe('/admin/users/user-1');
    expect(url.searchParams.get('foo')).toBe('bar');
    expect(url.searchParams.get('tab')).toBe('organizations');
    expect(url.hash).toBe('#section');

    await selectTab('billing');

    expect(activeTab()).toBe('billing');
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(dom.mockReplaceState).toHaveBeenCalledTimes(2);
    const billingUrl = lastReplaceUrl();
    expect(billingUrl.searchParams.get('foo')).toBe('bar');
    expect(billingUrl.searchParams.has('tab')).toBe(false);
    expect(billingUrl.hash).toBe('#section');
  });

  it('skips replaceState when the target URL matches the current URL', async () => {
    await renderComponent('?tab=organizations&foo=bar', '');

    await selectTab('organizations');

    expect(activeTab()).toBe('organizations');
    expect(dom.mockReplaceState).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('still updates the active tab when replaceState throws', async () => {
    dom.mockReplaceState.mockImplementation(() => {
      throw new Error('SecurityError');
    });
    await renderComponent('', '');

    await selectTab('admin-tools');

    expect(activeTab()).toBe('admin-tools');
    expect(activeContent()).toBe('admin-tools');
    expect(dom.mockReplaceState).toHaveBeenCalledTimes(1);
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('re-syncs the active tab on popstate navigation', async () => {
    await renderComponent('', '');

    dom.location.search = '?tab=kiloclaw';
    await act(async () => {
      dom.window.dispatchEvent(new (dom.window.Event as typeof Event)('popstate'));
    });
    expect(activeTab()).toBe('kiloclaw');
    expect(activeContent()).toBe('kiloclaw');

    dom.location.search = '';
    await act(async () => {
      dom.window.dispatchEvent(new (dom.window.Event as typeof Event)('popstate'));
    });
    expect(activeTab()).toBe('billing');
    expect(activeContent()).toBe('billing');
  });

  it('re-syncs the active tab when search params change externally', async () => {
    await renderComponent('?tab=organizations', '');

    await act(async () => {
      mockSetTabParam('kiloclaw');
    });
    expect(activeTab()).toBe('kiloclaw');
    expect(activeContent()).toBe('kiloclaw');

    await act(async () => {
      mockSetTabParam(null);
    });
    expect(activeTab()).toBe('billing');
    expect(activeContent()).toBe('billing');
  });

  it('keeps local tab selection when re-rendered with unchanged search params', async () => {
    await renderComponent('', '');

    await selectTab('organizations');
    await act(async () => {
      root?.render(createElement(UserAdminTabbedSections, userProps));
    });

    expect(activeTab()).toBe('organizations');
    expect(activeContent()).toBe('organizations');
  });

  it('ignores invalid tab values', async () => {
    await renderComponent('', '');

    await act(async () => {
      mockOnValueChange?.('not-a-tab');
    });

    expect(activeTab()).toBe('billing');
    expect(dom.mockReplaceState).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('mounts only the billing panel initially and falls back to billing for invalid tabs', async () => {
    await render();

    expect(panel('billing')?.getAttribute('data-state')).toBe('active');
    expect(probe('billing')).not.toBeNull();
    expect(mockMounts).toEqual({ billing: 1 });
    expect(panel('organizations')).toBeNull();
    expect(panel('kiloclaw')).toBeNull();
    expect(panel('admin-tools')).toBeNull();

    await act(async () => {
      mockSetTabParam('not-a-tab');
    });
    expect(panel('billing')?.getAttribute('data-state')).toBe('active');
    expect(mockMounts).toEqual({ billing: 1 });
    expect(panel('organizations')).toBeNull();
    expect(panel('kiloclaw')).toBeNull();
    expect(panel('admin-tools')).toBeNull();
  });

  it('mounts only the panel named by a valid tab search param', async () => {
    mockTabParam = 'kiloclaw';
    await render();

    expect(panel('kiloclaw')?.getAttribute('data-state')).toBe('active');
    expect(probe('kiloclaw')).not.toBeNull();
    expect(mockMounts).toEqual({ kiloclaw: 1 });
    expect(panel('billing')).toBeNull();
    expect(panel('organizations')).toBeNull();
    expect(panel('admin-tools')).toBeNull();
  });

  it('retains visited panels, hidden state, and child state across tab switches', async () => {
    await render();

    await click(probe('billing')?.querySelector('[data-increment="billing"]') ?? null);
    await click(probe('billing')?.querySelector('[data-increment="billing"]') ?? null);
    expect(probe('billing')?.querySelector('[data-draft="billing"]')?.textContent).toBe('2');

    await click(trigger('organizations'));
    expect(dom.location.search).toBe('?tab=organizations');
    expect(panel('billing')?.getAttribute('data-state')).toBe('inactive');
    expect(panel('billing')?.hasAttribute('hidden')).toBe(true);
    expect(panel('billing')?.className).toContain('data-[state=inactive]:hidden');
    expect(probe('billing')?.querySelector('[data-draft="billing"]')?.textContent).toBe('2');
    expect(probe('organizations')).not.toBeNull();
    expect(mockMounts).toEqual({ billing: 1, organizations: 1 });

    await click(probe('organizations')?.querySelector('[data-increment="organizations"]') ?? null);
    expect(probe('organizations')?.querySelector('[data-draft="organizations"]')?.textContent).toBe(
      '1'
    );

    await click(trigger('billing'));
    expect(dom.location.search).toBe('');
    expect(panel('billing')?.getAttribute('data-state')).toBe('active');
    expect(panel('billing')?.hasAttribute('hidden')).toBe(false);
    expect(panel('organizations')?.getAttribute('data-state')).toBe('inactive');
    expect(panel('organizations')?.hasAttribute('hidden')).toBe(true);
    expect(probe('billing')?.querySelector('[data-draft="billing"]')?.textContent).toBe('2');
    expect(probe('organizations')?.querySelector('[data-draft="organizations"]')?.textContent).toBe(
      '1'
    );
    expect(mockMounts).toEqual({ billing: 1, organizations: 1 });
    expect(panel('kiloclaw')).toBeNull();
    expect(panel('admin-tools')).toBeNull();
  });

  it('lazily mounts url-selected tabs and keeps previously visited tabs mounted', async () => {
    await render();

    await act(async () => {
      mockSetTabParam('admin-tools');
    });
    expect(panel('admin-tools')?.getAttribute('data-state')).toBe('active');
    expect(probe('admin-tools')).not.toBeNull();
    expect(panel('billing')?.getAttribute('data-state')).toBe('inactive');
    expect(panel('billing')?.hasAttribute('hidden')).toBe(true);
    expect(panel('organizations')).toBeNull();
    expect(panel('kiloclaw')).toBeNull();
    expect(mockMounts).toEqual({ billing: 1, 'admin-tools': 1 });

    await act(async () => {
      mockSetTabParam('kiloclaw');
    });
    expect(panel('kiloclaw')?.getAttribute('data-state')).toBe('active');
    expect(probe('kiloclaw')).not.toBeNull();
    expect(panel('admin-tools')?.getAttribute('data-state')).toBe('inactive');
    expect(panel('admin-tools')?.hasAttribute('hidden')).toBe(true);
    expect(panel('billing')?.hasAttribute('hidden')).toBe(true);
    expect(panel('organizations')).toBeNull();
    expect(mockMounts).toEqual({ billing: 1, 'admin-tools': 1, kiloclaw: 1 });

    await click(trigger('billing'));
    expect(panel('billing')?.getAttribute('data-state')).toBe('active');
    expect(panel('kiloclaw')?.getAttribute('data-state')).toBe('inactive');
    expect(panel('admin-tools')?.getAttribute('data-state')).toBe('inactive');
    expect(mockMounts).toEqual({ billing: 1, 'admin-tools': 1, kiloclaw: 1 });
  });
});
