import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';
import type { UserDetailProps } from '@/types/admin';
import type { GuiCreditCategory } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';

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
let mockSearchParams = new URLSearchParams();
let mockOnValueChange: ((value: string) => void) | undefined;

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockRouterReplace, refresh: mockRouterRefresh }),
  usePathname: () => mockUsePathname(),
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/components/ui/tabs', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const TabsContext = ReactActual.createContext<{
    value: string;
    onValueChange: (value: string) => void;
  }>({ value: '', onValueChange: () => {} });
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
    }: {
      value: string;
      onValueChange: (value: string) => void;
      children?: ReactNode;
    }) => {
      mockOnValueChange = onValueChange;
      return ReactActual.createElement(
        TabsContext.Provider,
        { value: { value, onValueChange } },
        ReactActual.createElement('div', { 'data-active-tab': value }, children)
      );
    },
    TabsList: ({ children }: { children?: ReactNode }) =>
      ReactActual.createElement('div', null, children),
    TabsTrigger: ({ value, children }: { value: string; children?: ReactNode }) => {
      const context = ReactActual.useContext(TabsContext);
      return ReactActual.createElement(
        'button',
        { type: 'button', 'data-tab': value, onClick: () => context.onValueChange(value) },
        children
      );
    },
    TabsContent: ({ value, children }: { value: string; children?: ReactNode }) => {
      const context = ReactActual.useContext(TabsContext);
      return context.value === value
        ? ReactActual.createElement('div', { 'data-content': value }, children)
        : null;
    },
  };
});

jest.mock('./UserAdminAccountInfo', () => ({
  UserAdminAccountInfo: () => createElement('div', null, 'account-info'),
}));
jest.mock('./UserAdminCreditGrant', () => ({
  UserAdminCreditGrant: () => createElement('div', null, 'credit-grant'),
}));
jest.mock('./UserAdminCreditTransactions', () => ({
  UserAdminCreditTransactions: () => createElement('div', null, 'credit-transactions'),
}));
jest.mock('./UserAdminPaymentMethods', () => ({
  UserAdminPaymentMethods: () => createElement('div', null, 'payment-methods'),
}));
jest.mock('./UserAdminUsageBilling', () => ({
  UserAdminUsageBilling: () => createElement('div', null, 'usage-billing'),
}));
jest.mock('./UserAdminNotes', () => ({
  UserAdminNotes: () => createElement('div', null, 'notes'),
}));
jest.mock('./UserAdminGdprRemoval', () => ({
  UserAdminGdprRemoval: () => createElement('div', null, 'gdpr-removal'),
}));
jest.mock('./UserAdminReferrals', () => ({
  UserAdminReferrals: () => createElement('div', null, 'referrals'),
}));
jest.mock('./UserAdminStytchFingerprints', () => ({
  UserAdminStytchFingerprints: () => createElement('div', null, 'stytch-fingerprints'),
}));
jest.mock('./UserAdminInvoices', () => ({
  UserAdminInvoices: () => createElement('div', null, 'invoices'),
}));
jest.mock('./UserAdminOrganizations', () => ({
  UserAdminOrganizations: () => createElement('div', null, 'organizations'),
}));
jest.mock('./UserAdminKiloPass', () => ({
  UserAdminKiloPass: () => createElement('div', null, 'kilo-pass'),
}));
jest.mock('./UserAdminKiloClaw', () => ({
  UserAdminKiloClaw: () => createElement('div', null, 'kilo-claw'),
}));
jest.mock('./ReleaseEmailAddressButton', () => ({
  ReleaseEmailAddressButton: () => createElement('div', null, 'release-email'),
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
  const globals = globalThis as unknown as Record<string, unknown>;
  Object.assign(globals, {
    React,
    window: pageWindow,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    container: container as HTMLElement,
    window: pageWindow,
    location,
    history,
    mockReplaceState: history.replaceState,
  };
}

const dom = installDom();
const mockReplaceState = dom.mockReplaceState;

const userProps = {
  id: 'user-1',
  google_user_email: '',
  organization_memberships: [],
  promoCreditCategories: [],
} as unknown as UserDetailProps & {
  promoCreditCategories: readonly GuiCreditCategory[];
};

async function renderComponent(search = '', hash = '') {
  mockSearchParams = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  dom.location.pathname = '/admin/users/user-1';
  dom.location.search = search;
  dom.location.hash = hash;
  const { createRoot } = await import('react-dom/client');
  const { UserAdminTabbedSections } = await import('./UserAdminTabbedSections');
  const root = createRoot(dom.container);
  await act(async () => {
    root.render(createElement(UserAdminTabbedSections, userProps));
  });
  return root;
}

function activeTab(): string | null {
  return dom.container.querySelector('[data-active-tab]')?.getAttribute('data-active-tab') ?? null;
}

function activeContent(): string | null {
  return dom.container.querySelector('[data-content]')?.getAttribute('data-content') ?? null;
}

async function selectTab(value: string) {
  const button = dom.container.querySelector(`[data-tab="${value}"]`);
  if (!button) throw new Error(`Missing tab button: ${value}`);
  await act(async () => {
    button.dispatchEvent(new (dom.window.Event as typeof Event)('click', { bubbles: true }));
  });
}

function lastReplaceUrl(): URL {
  const call = mockReplaceState.mock.calls[mockReplaceState.mock.calls.length - 1];
  return new URL(call?.[2] ?? '', 'https://example.test');
}

describe('UserAdminTabbedSections', () => {
  let root: Awaited<ReturnType<typeof renderComponent>> | undefined;

  beforeEach(() => {
    root = undefined;
    mockRouterReplace.mockReset();
    mockRouterRefresh.mockReset();
    mockUsePathname.mockClear();
    mockOnValueChange = undefined;
    mockReplaceState.mockClear();
    mockReplaceState.mockImplementation((state, _title, url) => {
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
    dom.container.innerHTML = '';
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
  });

  it('derives the initial active tab from the tab search parameter', async () => {
    root = await renderComponent('?tab=organizations', '');

    expect(activeTab()).toBe('organizations');
    expect(activeContent()).toBe('organizations');
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(mockReplaceState).not.toHaveBeenCalled();
  });

  it('defaults to billing when the tab parameter is missing', async () => {
    root = await renderComponent('', '');

    expect(activeTab()).toBe('billing');
    expect(activeContent()).toBe('billing');
  });

  it('defaults to billing when the tab parameter is invalid', async () => {
    root = await renderComponent('?tab=unknown', '');

    expect(activeTab()).toBe('billing');
    expect(activeContent()).toBe('billing');
  });

  it('updates state and URL without router navigation while keeping query and hash', async () => {
    root = await renderComponent('?foo=bar', '#section');

    expect(activeTab()).toBe('billing');

    await selectTab('organizations');

    expect(activeTab()).toBe('organizations');
    expect(activeContent()).toBe('organizations');
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(mockReplaceState).toHaveBeenCalledTimes(1);
    expect(mockReplaceState.mock.calls[0]?.[0]).toEqual({ from: 'test' });
    const url = lastReplaceUrl();
    expect(url.pathname).toBe('/admin/users/user-1');
    expect(url.searchParams.get('foo')).toBe('bar');
    expect(url.searchParams.get('tab')).toBe('organizations');
    expect(url.hash).toBe('#section');

    await selectTab('billing');

    expect(activeTab()).toBe('billing');
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(mockReplaceState).toHaveBeenCalledTimes(2);
    const billingUrl = lastReplaceUrl();
    expect(billingUrl.searchParams.get('foo')).toBe('bar');
    expect(billingUrl.searchParams.has('tab')).toBe(false);
    expect(billingUrl.hash).toBe('#section');
  });

  it('skips replaceState when the target URL matches the current URL', async () => {
    root = await renderComponent('?tab=organizations&foo=bar', '');

    await selectTab('organizations');

    expect(activeTab()).toBe('organizations');
    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('still updates the active tab when replaceState throws', async () => {
    mockReplaceState.mockImplementation(() => {
      throw new Error('SecurityError');
    });
    root = await renderComponent('', '');

    await selectTab('admin-tools');

    expect(activeTab()).toBe('admin-tools');
    expect(activeContent()).toBe('admin-tools');
    expect(mockReplaceState).toHaveBeenCalledTimes(1);
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });

  it('re-syncs the active tab on popstate navigation', async () => {
    root = await renderComponent('', '');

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
    root = await renderComponent('?tab=organizations', '');
    const { UserAdminTabbedSections } = await import('./UserAdminTabbedSections');

    mockSearchParams = new URLSearchParams('tab=kiloclaw');
    await act(async () => {
      root?.render(createElement(UserAdminTabbedSections, userProps));
    });
    expect(activeTab()).toBe('kiloclaw');
    expect(activeContent()).toBe('kiloclaw');

    mockSearchParams = new URLSearchParams('');
    await act(async () => {
      root?.render(createElement(UserAdminTabbedSections, userProps));
    });
    expect(activeTab()).toBe('billing');
    expect(activeContent()).toBe('billing');
  });

  it('keeps local tab selection when re-rendered with unchanged search params', async () => {
    root = await renderComponent('', '');
    const { UserAdminTabbedSections } = await import('./UserAdminTabbedSections');

    await selectTab('organizations');
    await act(async () => {
      root?.render(createElement(UserAdminTabbedSections, userProps));
    });

    expect(activeTab()).toBe('organizations');
    expect(activeContent()).toBe('organizations');
  });

  it('ignores invalid tab values', async () => {
    root = await renderComponent('', '');

    await act(async () => {
      mockOnValueChange?.('not-a-tab');
    });

    expect(activeTab()).toBe('billing');
    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
  });
});
