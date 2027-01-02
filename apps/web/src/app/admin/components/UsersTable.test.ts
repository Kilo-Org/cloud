import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';

const mockAdminFetch = jest.fn<Promise<Response>, [string, RequestInit?]>();
let mockSearchParams = new URLSearchParams();
const mockSearchListeners = new Set<() => void>();
const mockRouterPush = jest.fn<void, [string]>();
const mockHistoryReplaceState = jest.fn<void, [unknown, string, string | URL | null | undefined]>();

function createMockLocation(search: string) {
  return {
    href: `https://example.test/admin/users${search}`,
    origin: 'https://example.test',
    protocol: 'https:',
    host: 'example.test',
    hostname: 'example.test',
    port: '',
    pathname: '/admin/users',
    search,
    hash: '',
  };
}

let mockLocation = createMockLocation('');
let mockHistoryState: unknown = null;

function setMockSearchParams(search: string) {
  mockSearchParams = new URLSearchParams(search);
  for (const listener of mockSearchListeners) listener();
}

jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string, init?: RequestInit) => mockAdminFetch(url, init),
}));

jest.mock('next/navigation', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    useSearchParams: () =>
      ReactActual.useSyncExternalStore(
        listener => {
          mockSearchListeners.add(listener);
          return () => {
            mockSearchListeners.delete(listener);
          };
        },
        () => mockSearchParams,
        () => mockSearchParams
      ),
    useRouter: () => ({ push: mockRouterPush }),
  };
});

jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Input: ({ onChange, ...props }: React.ComponentProps<'input'>) =>
      ReactActual.createElement('input', { ...props, onInput: onChange }),
  };
});

jest.mock('@/components/ui/button', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Button: ({
      variant: _variant,
      size: _size,
      ...props
    }: React.ComponentProps<'button'> & { variant?: string; size?: string }) =>
      ReactActual.createElement('button', { type: 'button', ...props }),
  };
});

jest.mock('@/components/ui/table', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Table: (props: React.ComponentProps<'table'>) => ReactActual.createElement('table', props),
    TableHeader: (props: React.ComponentProps<'thead'>) =>
      ReactActual.createElement('thead', props),
    TableBody: (props: React.ComponentProps<'tbody'>) => ReactActual.createElement('tbody', props),
    TableRow: (props: React.ComponentProps<'tr'>) => ReactActual.createElement('tr', props),
    TableHead: (props: React.ComponentProps<'th'>) => ReactActual.createElement('th', props),
    TableCell: (props: React.ComponentProps<'td'>) => ReactActual.createElement('td', props),
  };
});

jest.mock('@/components/ui/label', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Label: (props: React.ComponentProps<'label'>) => ReactActual.createElement('label', props),
  };
});

jest.mock('@/components/ui/select', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const SelectContext = ReactActual.createContext<{
    onValueChange?: (value: string) => void;
  }>({});
  return {
    Select: ({
      value,
      onValueChange,
      children,
    }: {
      value?: string;
      onValueChange?: (value: string) => void;
      children?: React.ReactNode;
    }) =>
      ReactActual.createElement(
        SelectContext.Provider,
        { value: { onValueChange } },
        ReactActual.createElement('div', { 'data-select-value': value ?? '' }, children)
      ),
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
    SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => {
      const context = ReactActual.useContext(SelectContext);
      return ReactActual.createElement(
        'button',
        {
          type: 'button',
          'data-select-item': value,
          onClick: () => context.onValueChange?.(value),
        },
        children
      );
    },
    SelectTrigger: ({ children, ...props }: React.ComponentProps<'button'>) =>
      ReactActual.createElement('button', { type: 'button', ...props }, children),
    SelectValue: ({ placeholder }: { placeholder?: React.ReactNode }) =>
      ReactActual.createElement('span', null, placeholder),
  };
});

jest.mock('./UserTableBody', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    UserTableBody: () => ReactActual.createElement('tbody', { 'data-testid': 'users-body' }),
  };
});

const defaultResponse = {
  users: [],
  pagination: { page: 1, limit: 25, total: 0, totalPages: 1 },
};

function makeResponse(page = 1, totalPages = 5) {
  return {
    users: [],
    pagination: { page, limit: 25, total: totalPages * 25, totalPages },
  };
}

function parseReplacedUrl(url: string | URL | null | undefined) {
  const parsed = new URL(String(url ?? ''), 'https://example.test');
  return parsed;
}

function lastFetchParams(): URLSearchParams {
  const call = mockAdminFetch.mock.calls[mockAdminFetch.mock.calls.length - 1];
  if (!call) throw new Error('Expected adminFetch to have been called');
  return new URL(call[0], 'https://example.test').searchParams;
}

function lastReplacedUrl(): URL {
  const call = mockHistoryReplaceState.mock.calls[mockHistoryReplaceState.mock.calls.length - 1];
  if (!call) throw new Error('Expected replaceState to have been called');
  return parseReplacedUrl(call[2]);
}

async function flushMicrotasks() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

async function withTable(
  run: (container: HTMLElement, unmount: () => Promise<void>) => Promise<void>,
  initialSearch = '',
  response: unknown = defaultResponse,
  hash = ''
) {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  document.oninput = null;
  const globals = {
    window,
    React,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  mockSearchParams = new URLSearchParams(initialSearch);
  mockSearchListeners.clear();
  mockLocation = createMockLocation(initialSearch ? `?${initialSearch}` : '');
  mockLocation.hash = hash;
  mockHistoryState = { existing: 'history-state' };
  mockRouterPush.mockReset();
  mockHistoryReplaceState.mockReset();
  Object.defineProperty(window, 'location', { configurable: true, value: mockLocation });
  Object.defineProperty(window, 'history', {
    configurable: true,
    value: {
      state: mockHistoryState,
      replaceState: (state: unknown, _title: string, url?: string | URL | null) => {
        mockHistoryReplaceState(state, _title, url);
        if (typeof url === 'string') {
          const parsed = new URL(url, 'https://example.test');
          mockLocation.pathname = parsed.pathname;
          mockLocation.search = parsed.search;
          mockLocation.hash = parsed.hash;
          mockLocation.href = parsed.href;
        }
      },
    },
  });
  mockAdminFetch.mockReset();
  mockAdminFetch.mockImplementation(async () => Response.json(response));

  jest.useFakeTimers();
  try {
    // React DOM probes for input events when loaded, so install the test DOM first.
    const { createRoot } = await import('react-dom/client');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { UsersTable } = await import('./UsersTable');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing root');
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    const root = createRoot(container);
    let unmounted = false;
    const unmount = async () => {
      if (unmounted) return;
      unmounted = true;
      await act(async () => root.unmount());
    };
    try {
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client }, createElement(UsersTable)));
      });
      await act(async () => {
        await jest.runOnlyPendingTimersAsync();
        await flushMicrotasks();
      });
      await run(container, unmount);
    } finally {
      await unmount();
      client.clear();
    }
  } finally {
    jest.useRealTimers();
    mockAdminFetch.mockReset();
    mockRouterPush.mockReset();
    mockHistoryReplaceState.mockReset();
    mockSearchParams = new URLSearchParams();
    mockSearchListeners.clear();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function clickElement(element: Element) {
  await act(async () => {
    element.dispatchEvent(new Event('click', { bubbles: true }));
    await flushMicrotasks();
  });
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    candidate => candidate.textContent?.includes(text)
  );
  if (!button) throw new Error(`Missing button containing "${text}"`);
  return button;
}

function selectWrappers(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-select-value]'));
}

describe('UsersTable URL state synchronization', () => {
  it('syncs filters immediately and preserves unrelated params, hash, and history', async () => {
    await withTable(
      async container => {
        const wrapper = selectWrappers(container)[0];
        if (!wrapper) throw new Error('Missing Stytch filter');
        const option = wrapper.querySelector<HTMLButtonElement>('[data-select-item="true"]');
        if (!option) throw new Error('Missing filter option');

        await clickElement(option);

        expect(mockRouterPush).not.toHaveBeenCalled();
        expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
        expect(mockHistoryReplaceState.mock.calls[0]?.[0]).toBe(mockHistoryState);

        const replaced = lastReplacedUrl();
        expect(replaced.pathname).toBe('/admin/users');
        expect(replaced.hash).toBe('#section');
        expect(replaced.searchParams.get('keep')).toBe('1');
        expect(replaced.searchParams.get('hasValidationStytch')).toBe('true');
        expect(replaced.searchParams.get('page')).toBeNull();

        const rawQuery = replaced.search.slice(1);
        const keys = rawQuery.split('&').map(pair => decodeURIComponent(pair.split('=')[0] ?? ''));
        expect(keys).toEqual([...keys].sort());

        const fetchParams = lastFetchParams();
        expect(fetchParams.get('hasValidationStytch')).toBe('true');
        expect(fetchParams.get('page')).toBe('1');
      },
      'page=3&keep=1',
      defaultResponse,
      '#section'
    );
  });

  it('updates search with a reset page in the API while omitting page from the URL', async () => {
    await withTable(async container => {
      const search = container.querySelector<HTMLInputElement>(
        'input[placeholder="by email/name/ID/referral-code/safety-id..."]'
      );
      if (!search) throw new Error('Missing search input');
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();

      await act(async () => {
        setInputValue(search, 'alice');
      });
      expect(mockHistoryReplaceState).not.toHaveBeenCalled();
      expect(mockAdminFetch).not.toHaveBeenCalled();

      await act(async () => {
        await jest.advanceTimersByTimeAsync(500);
        await flushMicrotasks();
      });

      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
      const replaced = lastReplacedUrl();
      expect(replaced.searchParams.get('search')).toBe('alice');
      expect(replaced.searchParams.get('page')).toBeNull();
      expect(replaced.searchParams.get('keep')).toBe('1');

      const fetchParams = lastFetchParams();
      expect(fetchParams.get('search')).toBe('alice');
      expect(fetchParams.get('page')).toBe('1');
    }, 'page=2&keep=1');
  });

  it('resets page in the API while omitting page from the URL for notes search', async () => {
    await withTable(async container => {
      const notesSearch = container.querySelector<HTMLInputElement>(
        'input[placeholder="substring search..."]'
      );
      if (!notesSearch) throw new Error('Missing notes search input');
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();

      await act(async () => {
        setInputValue(notesSearch, 'vip notes');
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(500);
        await flushMicrotasks();
      });

      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
      const replaced = lastReplacedUrl();
      expect(replaced.searchParams.get('notesSearch')).toBe('vip notes');
      expect(replaced.searchParams.get('page')).toBeNull();

      const fetchParams = lastFetchParams();
      expect(fetchParams.get('notesSearch')).toBe('vip notes');
      expect(fetchParams.get('page')).toBe('1');
    }, 'page=2');
  });

  it('does not lose back-to-back sort updates in the same tick', async () => {
    await withTable(async container => {
      const accountSort = findButtonByText(container, 'Account');
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();

      await act(async () => {
        accountSort.dispatchEvent(new Event('click', { bubbles: true }));
        accountSort.dispatchEvent(new Event('click', { bubbles: true }));
        await flushMicrotasks();
      });

      expect(mockRouterPush).not.toHaveBeenCalled();
      const replaced = lastReplacedUrl();
      expect(replaced.searchParams.get('sortBy')).toBe('google_user_email');
      expect(replaced.searchParams.get('sortOrder')).toBe('desc');
      expect(replaced.searchParams.get('page')).toBeNull();

      const fetchParams = lastFetchParams();
      expect(fetchParams.get('sortBy')).toBe('google_user_email');
      expect(fetchParams.get('sortOrder')).toBe('desc');
      expect(fetchParams.get('page')).toBe('1');
    }, 'page=2');
  });

  it('updates page queries immediately via pagination without router.push', async () => {
    await withTable(
      async container => {
        const nextButton = findButtonByText(container, 'Go to next page');
        mockHistoryReplaceState.mockClear();
        mockAdminFetch.mockClear();

        await clickElement(nextButton);

        expect(mockRouterPush).not.toHaveBeenCalled();
        expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
        const replaced = lastReplacedUrl();
        expect(replaced.searchParams.get('page')).toBe('3');

        const fetchParams = lastFetchParams();
        expect(fetchParams.get('page')).toBe('3');
      },
      'page=2',
      makeResponse(2, 5)
    );
  });

  it('updates pageSize immediately and resets page in the API', async () => {
    await withTable(
      async container => {
        const selects = selectWrappers(container);
        const pageSizeSelect = selects[selects.length - 1];
        if (!pageSizeSelect) throw new Error('Missing page size select');
        const option = pageSizeSelect.querySelector<HTMLButtonElement>('[data-select-item="50"]');
        if (!option) throw new Error('Missing page size option');
        mockHistoryReplaceState.mockClear();
        mockAdminFetch.mockClear();

        await clickElement(option);

        expect(mockRouterPush).not.toHaveBeenCalled();
        expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
        const replaced = lastReplacedUrl();
        expect(replaced.searchParams.get('limit')).toBe('50');
        expect(replaced.searchParams.get('page')).toBeNull();

        const fetchParams = lastFetchParams();
        expect(fetchParams.get('limit')).toBe('50');
        expect(fetchParams.get('page')).toBe('1');
      },
      'page=2',
      makeResponse(2, 5)
    );
  });

  it('still updates table state and fetches when history.replaceState throws', async () => {
    await withTable(async container => {
      const wrapper = selectWrappers(container)[0];
      if (!wrapper) throw new Error('Missing Stytch filter');
      const option = wrapper.querySelector<HTMLButtonElement>('[data-select-item="true"]');
      if (!option) throw new Error('Missing filter option');
      mockHistoryReplaceState.mockImplementation(() => {
        throw new Error('replaceState blocked');
      });
      mockAdminFetch.mockClear();

      await clickElement(option);

      expect(mockRouterPush).not.toHaveBeenCalled();
      expect(lastFetchParams().get('hasValidationStytch')).toBe('true');
      expect(lastFetchParams().get('page')).toBe('1');
      expect(selectWrappers(container)[0]?.getAttribute('data-select-value')).toBe('true');
    }, 'page=2');
  });

  it('falls back to default sort for invalid URL sort parameters', async () => {
    await withTable(async () => {
      const fetchParams = lastFetchParams();
      expect(fetchParams.get('sortBy')).toBe('created_at');
      expect(fetchParams.get('sortOrder')).toBe('desc');
    }, 'sortBy=not_a_field&sortOrder=sideways');
  });

  it('preserves valid URL sort parameters', async () => {
    await withTable(async () => {
      const fetchParams = lastFetchParams();
      expect(fetchParams.get('sortBy')).toBe('microdollars_used');
      expect(fetchParams.get('sortOrder')).toBe('asc');
    }, 'sortBy=microdollars_used&sortOrder=asc');
  });

  it('clears local override state when the external URL search params change', async () => {
    await withTable(
      async container => {
        const nextButton = findButtonByText(container, 'Go to next page');
        await clickElement(nextButton);
        expect(lastFetchParams().get('page')).toBe('3');

        mockHistoryReplaceState.mockClear();
        mockAdminFetch.mockClear();

        await act(async () => {
          setMockSearchParams('page=4&search=external');
          await flushMicrotasks();
        });

        expect(mockHistoryReplaceState).not.toHaveBeenCalled();
        expect(mockRouterPush).not.toHaveBeenCalled();
        const fetchParams = lastFetchParams();
        expect(fetchParams.get('page')).toBe('4');
        expect(fetchParams.get('search')).toBe('external');
      },
      'page=2&search=old',
      makeResponse(2, 5)
    );
  });
});
