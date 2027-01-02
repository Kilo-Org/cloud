import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, useContext, useEffect, useState } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { UserDetailProps } from '@/types/admin';
import type { UserAdminTabbedSections as UserAdminTabbedSectionsComponent } from './UserAdminTabbedSections';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockMounts: Record<string, number> = {};
const mockTabListeners = new Set<() => void>();
let mockTabParam: string | null = null;
let mockTabVersion = 0;
const mockRouterReplace = jest.fn<(url: string, options?: { scroll?: boolean }) => void>();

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
  usePathname: () => '/admin/users/user-1',
  useRouter: () => ({
    replace: (url: string, options?: { scroll?: boolean }) => {
      mockRouterReplace(url, options);
      const parsed = new URL(url, 'https://example.test');
      mockSetTabParam(parsed.searchParams.get('tab'));
    },
  }),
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
    children?: React.ReactNode;
  }) =>
    createElement(
      mockTabsContext.Provider,
      { value: { value, onValueChange } },
      createElement('div', null, children)
    );
  const TabsList = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', { role: 'tablist' }, children);
  const TabsTrigger = ({ value, children }: { value: string; children?: React.ReactNode }) => {
    const context = useContext(mockTabsContext);
    const active = context.value === value;
    return createElement(
      'button',
      {
        type: 'button',
        role: 'tab',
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
    children?: React.ReactNode;
  }) => {
    const context = useContext(mockTabsContext);
    const active = context.value === value;
    if (!active && !forceMount) return null;
    return createElement(
      'div',
      {
        'data-panel': value,
        'data-state': active ? 'active' : 'inactive',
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

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const location = new URL('https://example.test/');
  Object.defineProperty(window, 'location', {
    value: location,
    configurable: true,
    writable: true,
  });
  const historyState = { marker: 'preserved' };
  const history = {
    state: historyState as unknown,
    replaceState: jest.fn((state: unknown, _title: string, url?: string | URL | null) => {
      history.state = state;
      if (url !== undefined && url !== null) {
        const next = new URL(String(url), location.href);
        location.href = next.href;
      }
    }),
  };
  Object.defineProperty(window, 'history', {
    value: history,
    configurable: true,
    writable: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  const globals = {
    window,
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
    location: window.location,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

const mockUser = {
  id: 'user-1',
  promoCreditCategories: [],
} as unknown as UserDetailProps & { promoCreditCategories: [] };

describe('UserAdminTabbedSections', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let createRoot: typeof createReactRoot;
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

  async function render() {
    await act(async () => {
      root.render(createElement(UserAdminTabbedSections, { ...mockUser }));
      await Promise.resolve();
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
    jest.clearAllMocks();
    for (const key of Object.keys(mockMounts)) delete mockMounts[key];
    mockTabParam = null;
    mockTabVersion = 0;
    mockTabListeners.clear();
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ UserAdminTabbedSections } = await import('./UserAdminTabbedSections'));
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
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
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(window.history.replaceState).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe('/admin/users/user-1');
    expect(window.location.search).toBe('?tab=organizations');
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
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(window.history.replaceState).toHaveBeenCalledTimes(2);
    expect(window.location.pathname).toBe('/admin/users/user-1');
    expect(window.location.search).toBe('');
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

  it('updates only the tab param through replaceState while preserving state, other params, and hash', async () => {
    window.location.href =
      'https://example.test/admin/users/user-1?filter=active&tab=organizations#activity';
    mockTabParam = 'organizations';
    await render();

    const initialHistoryState = window.history.state;
    await click(trigger('kiloclaw'));

    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(window.history.state).toBe(initialHistoryState);
    expect(window.location.pathname).toBe('/admin/users/user-1');
    expect(window.location.search).toBe('?filter=active&tab=kiloclaw');
    expect(window.location.hash).toBe('#activity');
    expect(panel('kiloclaw')?.getAttribute('data-state')).toBe('active');

    await click(trigger('billing'));

    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(window.history.state).toBe(initialHistoryState);
    expect(window.location.search).toBe('?filter=active');
    expect(window.location.hash).toBe('#activity');
    expect(panel('billing')?.getAttribute('data-state')).toBe('active');
  });

  it('still switches tabs in client state when replaceState throws', async () => {
    await render();

    window.history.replaceState = () => {
      throw new Error('history update blocked');
    };
    await click(trigger('organizations'));

    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(panel('organizations')?.getAttribute('data-state')).toBe('active');
    expect(panel('billing')?.getAttribute('data-state')).toBe('inactive');
    expect(probe('organizations')).not.toBeNull();
    expect(mockMounts).toEqual({ billing: 1, organizations: 1 });

    await click(trigger('billing'));

    expect(panel('billing')?.getAttribute('data-state')).toBe('active');
    expect(panel('organizations')?.getAttribute('data-state')).toBe('inactive');
    expect(mockMounts).toEqual({ billing: 1, organizations: 1 });
  });

  it('lets external URL changes supersede local tab state', async () => {
    await render();

    await click(trigger('organizations'));
    expect(panel('organizations')?.getAttribute('data-state')).toBe('active');

    await act(async () => {
      window.location.href = 'https://example.test/admin/users/user-1?tab=kiloclaw';
      mockSetTabParam('kiloclaw');
    });

    expect(panel('kiloclaw')?.getAttribute('data-state')).toBe('active');
    expect(panel('organizations')?.getAttribute('data-state')).toBe('inactive');
    expect(probe('kiloclaw')).not.toBeNull();
    expect(mockMounts).toEqual({ billing: 1, organizations: 1, kiloclaw: 1 });
  });

  it('uses one history update and zero router navigations per tab switch', async () => {
    await render();

    const switches = ['organizations', 'kiloclaw', 'admin-tools', 'billing'] as const;
    for (const tab of switches) {
      await click(trigger(tab));
    }

    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(window.history.replaceState).toHaveBeenCalledTimes(switches.length);
    expect(mockMounts).toEqual({
      billing: 1,
      organizations: 1,
      kiloclaw: 1,
      'admin-tools': 1,
    });
  });
});
