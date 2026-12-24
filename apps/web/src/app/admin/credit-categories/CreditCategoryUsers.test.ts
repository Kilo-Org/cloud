/**
 * Interactive table-state tests. The table's pagination, sorting, search, and page-size
 * controls are stateful, so static markup cannot exercise them.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

const mockPush = jest.fn<(href: string) => void>();
const mockAdminFetch = jest.fn<(url: string, init?: RequestInit) => Promise<Response>>();
let mockSearchParams = new URLSearchParams();

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string, init?: RequestInit) => mockAdminFetch(url, init),
}));

jest.mock('next/link', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    __esModule: true,
    default: ({
      href,
      children,
      ...rest
    }: {
      href: string;
      children?: React.ReactNode;
      [key: string]: unknown;
    }) => ReactActual.createElement('a', { href, ...rest }, children),
  };
});

// Radix select mounts a portal linkedom cannot host; expose the items as clickable buttons.
jest.mock('@/components/ui/select', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const SelectContext = ReactActual.createContext<{
    onValueChange?: (value: string) => void;
  }>({});
  return {
    Select: ({
      children,
      onValueChange,
    }: {
      children?: React.ReactNode;
      onValueChange?: (value: string) => void;
    }) => ReactActual.createElement(SelectContext.Provider, { value: { onValueChange } }, children),
    SelectTrigger: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', null, children),
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', null, children),
    SelectItem: ({ children, value }: { children?: React.ReactNode; value: string }) => {
      const context = ReactActual.useContext(SelectContext);
      return ReactActual.createElement(
        'button',
        {
          type: 'button',
          'data-select-value': value,
          onClick: () => context.onValueChange?.(value),
        },
        children
      );
    },
    SelectValue: () => null,
  };
});

/** Installed once for the whole file, before any renderer import. */
function installDom() {
  const location = new URL('https://example.test/admin/credit-categories/promo');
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

function usersResponse() {
  return new Response(
    JSON.stringify({
      creditCategory: { credit_category: 'promo' },
      users: [
        {
          kilo_user_id: 'user/1',
          credit_transaction_id: 'tx-1',
          google_user_image_url: '',
          google_user_name: 'Alice',
          google_user_email: 'alice@example.com',
          created_at: '2026-01-01T00:00:00.000Z',
          microdollars_used: 0,
          is_admin: false,
          transaction_amount: 1_000_000,
          transaction_date: '2026-01-01T00:00:00.000Z',
          paymentMethodStatus: 'paid',
        },
      ],
      pagination: { page: 1, limit: 25, total: 200, totalPages: 4 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) {
      const rendered = dom.container.textContent?.slice(0, 300);
      throw new Error(`${description} not met; rendered: ${rendered}`);
    }
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
    });
  }
}

async function renderTable(creditCategoryKey = 'promo') {
  const { createRoot } = await import('react-dom/client');
  const { CreditCategoryUsersTable } = await import('./CreditCategoryUsers');
  const root = createRoot(dom.container);
  await act(async () => {
    root.render(createElement(CreditCategoryUsersTable, { creditCategoryKey }));
  });
  await waitFor(() => mockAdminFetch.mock.calls.length >= 1, 'initial fetch');
  await waitFor(
    () => (dom.container.textContent ?? '').includes('alice@example.com'),
    'initial rows'
  );
  return root;
}

async function click(element: Element, description: string) {
  const before = mockAdminFetch.mock.calls.length;
  await act(async () => {
    element.dispatchEvent(new (dom.window.Event as typeof Event)('click', { bubbles: true }));
  });
  await waitFor(() => mockAdminFetch.mock.calls.length > before, description);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function buttonByText(text: string): HTMLElement {
  const button = [...dom.container.querySelectorAll('button')].find(
    candidate => candidate.textContent?.trim() === text
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button as HTMLElement;
}

function lastFetchQuery(): URLSearchParams {
  const url = mockAdminFetch.mock.calls[mockAdminFetch.mock.calls.length - 1]?.[0];
  return new URL(url ?? '', 'https://example.test').searchParams;
}

function lastReplaceUrl(): URL {
  const call = mockReplaceState.mock.calls[mockReplaceState.mock.calls.length - 1];
  return new URL(call?.[2] ?? '', 'https://example.test');
}

describe('CreditCategoryUsersTable', () => {
  let root: Awaited<ReturnType<typeof renderTable>> | undefined;

  beforeEach(() => {
    root = undefined;
    mockPush.mockReset();
    mockAdminFetch.mockReset().mockImplementation(async () => usersResponse());
    mockReplaceState.mockClear();
    mockReplaceState.mockImplementation((state, _title, url) => {
      dom.history.state = state;
      const parsed = new URL(url, 'https://example.test');
      dom.location.pathname = parsed.pathname;
      dom.location.search = parsed.search;
      dom.location.hash = parsed.hash;
    });
    dom.location.pathname = '/admin/credit-categories/promo';
    dom.location.search = '';
    dom.location.hash = '';
    dom.history.state = { from: 'test' };
    mockSearchParams = new URLSearchParams();
    dom.container.innerHTML = '';
  });

  afterEach(async () => {
    if (root) {
      await act(async () => root?.unmount());
    }
  });

  it('hydrates from the initial URL and syncs interactions to the URL', async () => {
    const initial = new URLSearchParams({
      unrelated: 'keep',
      page: '3',
      limit: '50',
      search: 'alice',
      sortBy: 'microdollars_used',
      sortOrder: 'asc',
    }).toString();
    mockSearchParams = new URLSearchParams(initial);
    dom.location.search = `?${initial}`;
    dom.location.hash = '#section';

    root = await renderTable();

    expect(mockAdminFetch).toHaveBeenCalledTimes(1);
    expect(lastFetchQuery().toString()).toBe(
      new URLSearchParams({
        search: 'alice',
        page: '3',
        limit: '50',
        sortBy: 'microdollars_used',
        sortOrder: 'asc',
      }).toString()
    );
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplaceState).not.toHaveBeenCalled();

    await click(buttonByText('User'), 'sort fetch');
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplaceState).toHaveBeenCalledTimes(1);
    expect(mockReplaceState.mock.calls[0]?.[0]).toEqual({ from: 'test' });
    const sortedUrl = lastReplaceUrl();
    expect(sortedUrl.pathname).toBe('/admin/credit-categories/promo');
    expect(sortedUrl.hash).toBe('#section');
    expect(sortedUrl.searchParams.get('unrelated')).toBe('keep');
    expect(sortedUrl.searchParams.get('search')).toBe('alice');
    expect(sortedUrl.searchParams.get('page')).toBe('1');
    expect(sortedUrl.searchParams.get('limit')).toBe('50');
    expect(sortedUrl.searchParams.get('sortBy')).toBe('google_user_email');
    expect(sortedUrl.searchParams.get('sortOrder')).toBe('asc');
    expect(lastFetchQuery().get('sortBy')).toBe('google_user_email');
    expect(lastFetchQuery().get('page')).toBe('1');
    expect(buttonByText('User').className).toContain('text-primary');

    const nextButton = [...dom.container.querySelectorAll('button')].find(candidate =>
      candidate.textContent?.includes('Go to next page')
    );
    if (!nextButton) throw new Error('Missing next page button');
    await click(nextButton, 'page fetch');
    expect(mockAdminFetch).toHaveBeenCalledTimes(3);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplaceState).toHaveBeenCalledTimes(2);
    expect(lastReplaceUrl().searchParams.get('page')).toBe('2');
    expect(lastReplaceUrl().searchParams.get('sortBy')).toBe('google_user_email');
    expect(lastReplaceUrl().searchParams.get('unrelated')).toBe('keep');
    expect(lastFetchQuery().get('page')).toBe('2');
    expect(lastFetchQuery().get('sortBy')).toBe('google_user_email');

    const pageSizeButton = dom.container.querySelector<HTMLButtonElement>(
      'button[data-select-value="100"]'
    );
    if (!pageSizeButton) throw new Error('Missing page size option');
    await click(pageSizeButton, 'page size fetch');
    expect(mockAdminFetch).toHaveBeenCalledTimes(4);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplaceState).toHaveBeenCalledTimes(3);
    expect(lastReplaceUrl().searchParams.get('limit')).toBe('100');
    expect(lastReplaceUrl().searchParams.get('page')).toBe('1');
    expect(lastFetchQuery().get('limit')).toBe('100');

    const clearSearch = dom.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear search"]'
    );
    if (!clearSearch) throw new Error('Missing clear search button');
    await click(clearSearch, 'search clear fetch');
    expect(mockAdminFetch).toHaveBeenCalledTimes(5);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplaceState).toHaveBeenCalledTimes(4);
    expect(lastReplaceUrl().searchParams.has('search')).toBe(false);
    expect(lastReplaceUrl().searchParams.get('limit')).toBe('100');
    expect(lastFetchQuery().get('search')).toBe('');
  });

  it('falls back to defaults for invalid initial URL state', async () => {
    const initial = '?page=999999&limit=999&search=&sortBy=&sortOrder=';
    mockSearchParams = new URLSearchParams(initial);
    dom.location.search = initial;

    root = await renderTable();

    expect(lastFetchQuery().toString()).toBe(
      new URLSearchParams({
        search: '',
        page: '1',
        limit: '25',
        sortBy: 'created_at',
        sortOrder: 'desc',
      }).toString()
    );
    expect(mockReplaceState).not.toHaveBeenCalled();
  });

  it('keeps table state updates and fetching working when replaceState throws', async () => {
    mockReplaceState.mockImplementation(() => {
      throw new Error('SecurityError');
    });

    root = await renderTable();
    await click(buttonByText('User'), 'sort fetch');

    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplaceState).toHaveBeenCalledTimes(1);
    expect(lastFetchQuery().get('sortBy')).toBe('google_user_email');
    expect(buttonByText('User').className).toContain('text-primary');
    expect(dom.container.textContent).toContain('alice@example.com');
  });

  it('navigates to the user detail page when a row is clicked', async () => {
    root = await renderTable();

    const row = dom.container.querySelector('tbody tr');
    if (!row) throw new Error('Missing user row');
    await act(async () => {
      row.dispatchEvent(new (dom.window.Event as typeof Event)('click', { bubbles: true }));
    });

    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenCalledWith('/admin/users/user%2F1');
    expect(mockReplaceState).not.toHaveBeenCalled();
    expect(mockAdminFetch).toHaveBeenCalledTimes(1);
  });
});
