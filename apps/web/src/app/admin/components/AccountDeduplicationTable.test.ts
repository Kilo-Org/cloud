import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';

const mockAdminFetch = jest.fn<Promise<Response>, [string, RequestInit?]>();
let mockSearchParams = new URLSearchParams();
const mockSearchListeners = new Set<() => void>();
const mockRouterReplace = jest.fn<void, [string]>();
const mockHistoryReplaceState = jest.fn<void, [unknown, string, string | URL | null | undefined]>();
function createMockLocation(search: string) {
  const location = {
    href: `https://example.test/admin/account-deduplication${search}`,
    origin: 'https://example.test',
    protocol: 'https:',
    host: 'example.test',
    hostname: 'example.test',
    port: '',
    pathname: '/admin/account-deduplication',
    search,
    hash: '',
  };
  return location;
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
    useRouter: () => ({ replace: mockRouterReplace }),
    usePathname: () => '/admin/account-deduplication',
  };
});

jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
      ReactActual.createElement('input', { ...props, onInput: onChange }),
  };
});

jest.mock('@/components/ui/checkbox', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Checkbox: ({
      id,
      checked,
      onCheckedChange,
    }: {
      id?: string;
      checked?: boolean;
      onCheckedChange?: (checked: boolean) => void;
    }) =>
      ReactActual.createElement('button', {
        id,
        type: 'button',
        'data-checked': checked ? 'true' : 'false',
        onClick: () => onCheckedChange?.(!checked),
      }),
  };
});

const emptyResponse = {
  groups: [],
  pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
};

function parseReplacedUrl(url: string | URL | null | undefined) {
  const query = String(url ?? '').split('?')[1] ?? '';
  return new URLSearchParams(query);
}

async function withTable(
  run: (container: HTMLElement, unmount: () => Promise<void>) => Promise<void>,
  initialSearch = '',
  response: unknown = emptyResponse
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
  mockHistoryState = { existing: 'history-state' };
  mockRouterReplace.mockReset();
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
    const { AccountDeduplicationTable } = await import('./AccountDeduplicationTable');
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
        root.render(
          createElement(QueryClientProvider, { client }, createElement(AccountDeduplicationTable))
        );
      });
      await act(async () => {
        await jest.runOnlyPendingTimersAsync();
      });
      await run(container, unmount);
    } finally {
      await unmount();
      client.clear();
    }
  } finally {
    jest.useRealTimers();
    mockAdminFetch.mockReset();
    mockRouterReplace.mockReset();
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

describe('AccountDeduplicationTable min accounts input', () => {
  it('debounces rapid keystrokes into one URL update and one request', async () => {
    await withTable(async container => {
      const input = container.querySelector<HTMLInputElement>('input#min-accounts');
      if (!input) throw new Error('Missing min-accounts input');
      mockRouterReplace.mockClear();
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();

      await act(async () => {
        setInputValue(input, '3');
      });
      await act(async () => {
        setInputValue(input, '30');
      });

      expect(input.value).toBe('30');
      expect(mockHistoryReplaceState).not.toHaveBeenCalled();
      expect(mockAdminFetch).not.toHaveBeenCalled();

      await act(async () => {
        await jest.advanceTimersByTimeAsync(299);
      });
      expect(mockHistoryReplaceState).not.toHaveBeenCalled();
      expect(mockAdminFetch).not.toHaveBeenCalled();

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1);
      });

      expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
      expect(mockHistoryReplaceState.mock.calls[0]?.[0]).toBe(mockHistoryState);
      const params = parseReplacedUrl(mockHistoryReplaceState.mock.calls[0]?.[2] ?? '');
      expect(params.get('minAccounts')).toBe('30');
      expect(params.get('page')).toBe('1');
      expect(mockRouterReplace).not.toHaveBeenCalled();
      expect(mockAdminFetch).toHaveBeenCalledTimes(1);
      expect(mockAdminFetch.mock.calls[0]?.[0]).toContain('minAccounts=30');
    });
  });

  it('allows invalid intermediate values and restores the active URL value on blur', async () => {
    await withTable(async container => {
      const input = container.querySelector<HTMLInputElement>('input#min-accounts');
      if (!input) throw new Error('Missing min-accounts input');
      expect(input.value).toBe('5');
      mockRouterReplace.mockClear();
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();

      await act(async () => {
        setInputValue(input, '6');
      });
      await act(async () => {
        setInputValue(input, '');
      });
      await act(async () => {
        setInputValue(input, '1');
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(300);
      });

      expect(input.value).toBe('1');
      expect(mockHistoryReplaceState).not.toHaveBeenCalled();
      expect(mockAdminFetch).not.toHaveBeenCalled();

      await act(async () => {
        input.dispatchEvent(new Event('focusout', { bubbles: true }));
      });
      expect(input.value).toBe('5');
      expect(mockHistoryReplaceState).not.toHaveBeenCalled();
      expect(mockRouterReplace).not.toHaveBeenCalled();
      expect(mockSearchParams.get('minAccounts')).toBe('5');
      expect(mockSearchParams.get('page')).toBe('3');
    }, 'minAccounts=5&page=3');
  });

  it('does not replace the URL when the parsed value is unchanged', async () => {
    await withTable(async container => {
      const input = container.querySelector<HTMLInputElement>('input#min-accounts');
      if (!input) throw new Error('Missing min-accounts input');
      mockRouterReplace.mockClear();
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();

      await act(async () => {
        setInputValue(input, '05');
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(300);
      });

      expect(mockHistoryReplaceState).not.toHaveBeenCalled();
      expect(mockRouterReplace).not.toHaveBeenCalled();
      expect(mockAdminFetch).not.toHaveBeenCalled();
      expect(mockSearchParams.get('minAccounts')).toBe('5');
      expect(mockSearchParams.get('page')).toBe('3');
    }, 'minAccounts=5&page=3');
  });

  it('syncs external URL changes without clobbering newer pending edits', async () => {
    await withTable(async container => {
      const input = container.querySelector<HTMLInputElement>('input#min-accounts');
      if (!input) throw new Error('Missing min-accounts input');

      await act(async () => {
        setMockSearchParams('minAccounts=7&page=2');
      });
      expect(input.value).toBe('7');

      mockRouterReplace.mockClear();
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();

      await act(async () => {
        setInputValue(input, '4');
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(300);
      });
      expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);

      await act(async () => {
        setInputValue(input, '9');
      });
      await act(async () => {
        setMockSearchParams('minAccounts=6&page=2');
      });
      expect(input.value).toBe('9');

      await act(async () => {
        await jest.advanceTimersByTimeAsync(300);
      });
      const calls = mockHistoryReplaceState.mock.calls;
      const params = parseReplacedUrl(calls[calls.length - 1]?.[2] ?? '');
      expect(params.get('minAccounts')).toBe('9');
      expect(mockRouterReplace).not.toHaveBeenCalled();
    });
  });

  it('clears pending debounce timers on unmount', async () => {
    await withTable(async (container, unmount) => {
      const input = container.querySelector<HTMLInputElement>('input#min-accounts');
      if (!input) throw new Error('Missing min-accounts input');
      mockRouterReplace.mockClear();
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();

      await act(async () => {
        setInputValue(input, '8');
      });
      expect(mockHistoryReplaceState).not.toHaveBeenCalled();

      await unmount();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(300);
      });
      expect(mockHistoryReplaceState).not.toHaveBeenCalled();
      expect(mockRouterReplace).not.toHaveBeenCalled();
      expect(mockAdminFetch).not.toHaveBeenCalled();
    });
  });

  it('marks accounts blocked only by blocked_at as blocked in status and row styling', async () => {
    const response = {
      groups: [
        {
          normalized_email: 'blocked@example.com',
          account_count: 2,
          users: [
            {
              id: 'blocked-at-only',
              google_user_email: 'blocked-by-at@example.com',
              normalized_email: 'blocked@example.com',
              google_user_name: 'Blocked At Only',
              google_user_image_url: '',
              created_at: '2025-01-01T00:00:00.000Z',
              blocked_reason: null,
              blocked_at: '2025-01-01T00:00:00.000Z',
              microdollars_used: 0,
              total_microdollars_acquired: 0,
            },
            {
              id: 'active',
              google_user_email: 'active@example.com',
              normalized_email: 'blocked@example.com',
              google_user_name: 'Active User',
              google_user_image_url: '',
              created_at: '2025-01-02T00:00:00.000Z',
              blocked_reason: null,
              blocked_at: null,
              microdollars_used: 0,
              total_microdollars_acquired: 0,
            },
          ],
        },
      ],
      pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
    };

    await withTable(
      async container => {
        const rows = container.querySelectorAll('tbody tr');
        expect(rows).toHaveLength(2);
        expect(rows[0]?.textContent).toContain('Blocked');
        expect(rows[0]?.className).toContain('bg-red-950/30');
        expect(rows[1]?.textContent).toContain('Active');
        expect(rows[1]?.className).not.toContain('bg-red-950/30');
      },
      '',
      response
    );
  });

  it('forwards the query AbortSignal to adminFetch and updates non-debounced controls immediately', async () => {
    await withTable(async container => {
      expect(mockAdminFetch).toHaveBeenCalledTimes(1);
      const signal = mockAdminFetch.mock.calls[0]?.[1]?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(false);

      mockRouterReplace.mockClear();
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();
      const checkbox = container.querySelector<HTMLButtonElement>('button#hide-all-blocked');
      if (!checkbox) throw new Error('Missing hide-all-blocked checkbox');

      await act(async () => {
        checkbox.click();
      });

      expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
      const params = parseReplacedUrl(mockHistoryReplaceState.mock.calls[0]?.[2] ?? '');
      expect(params.get('hideAllBlocked')).toBe('true');
      expect(params.get('page')).toBe('1');
      expect(mockRouterReplace).not.toHaveBeenCalled();
      expect(mockAdminFetch).toHaveBeenCalledTimes(1);
      expect(mockAdminFetch.mock.calls[0]?.[0]).toContain('hideAllBlocked=true');
    });
  });

  it('updates the URL with replaceState while preserving unrelated params, hash, and history state', async () => {
    await withTable(async container => {
      mockLocation.hash = '#section';
      mockRouterReplace.mockClear();
      mockHistoryReplaceState.mockClear();
      mockAdminFetch.mockClear();
      const checkbox = container.querySelector<HTMLButtonElement>('button#hide-all-blocked');
      if (!checkbox) throw new Error('Missing hide-all-blocked checkbox');

      await act(async () => {
        checkbox.click();
      });

      expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
      expect(mockHistoryReplaceState.mock.calls[0]?.[0]).toBe(mockHistoryState);
      const nextUrl = mockHistoryReplaceState.mock.calls[0]?.[2];
      expect(typeof nextUrl).toBe('string');
      const parsed = new URL(String(nextUrl), 'https://example.test');
      expect(parsed.pathname).toBe('/admin/account-deduplication');
      expect(parsed.searchParams.get('unrelated')).toBe('keep');
      expect(parsed.searchParams.get('minAccounts')).toBe('5');
      expect(parsed.searchParams.get('hideAllBlocked')).toBe('true');
      expect(parsed.searchParams.get('page')).toBe('1');
      expect(parsed.hash).toBe('#section');
      expect(mockRouterReplace).not.toHaveBeenCalled();
      expect(mockAdminFetch).toHaveBeenCalledTimes(1);
      expect(mockAdminFetch.mock.calls[0]?.[0]).toContain('hideAllBlocked=true');
      expect(mockAdminFetch.mock.calls[0]?.[0]).toContain('page=1');
    }, 'minAccounts=5&page=3&unrelated=keep');
  });

  it('continues updating state and fetching when replaceState throws', async () => {
    await withTable(async container => {
      mockHistoryReplaceState.mockImplementation(() => {
        throw new Error('history disabled');
      });
      mockRouterReplace.mockClear();
      mockAdminFetch.mockClear();
      const checkbox = container.querySelector<HTMLButtonElement>('button#hide-all-blocked');
      if (!checkbox) throw new Error('Missing hide-all-blocked checkbox');

      await act(async () => {
        checkbox.click();
      });

      expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
      expect(mockRouterReplace).not.toHaveBeenCalled();
      expect(mockAdminFetch).toHaveBeenCalledTimes(1);
      expect(mockAdminFetch.mock.calls[0]?.[0]).toContain('hideAllBlocked=true');
      expect(checkbox.getAttribute('data-checked')).toBe('true');
    });
  });

  it('clears stale local overrides when the external URL changes', async () => {
    await withTable(async container => {
      const checkbox = container.querySelector<HTMLButtonElement>('button#hide-all-blocked');
      if (!checkbox) throw new Error('Missing hide-all-blocked checkbox');

      await act(async () => {
        checkbox.click();
      });
      expect(checkbox.getAttribute('data-checked')).toBe('true');

      await act(async () => {
        setMockSearchParams('minAccounts=7&page=2&hideAllBlocked=false');
      });

      expect(checkbox.getAttribute('data-checked')).toBe('false');
      const input = container.querySelector<HTMLInputElement>('input#min-accounts');
      if (!input) throw new Error('Missing min-accounts input');
      expect(input.value).toBe('7');
      const lastCall = mockAdminFetch.mock.calls[mockAdminFetch.mock.calls.length - 1]?.[0] ?? '';
      expect(lastCall).toContain('minAccounts=7');
      expect(lastCall).toContain('page=2');
      expect(lastCall).toContain('hideAllBlocked=false');
    });
  });

  it('normalizes out-of-range and malformed page params and sends shared defaults', async () => {
    await withTable(async container => {
      const url = mockAdminFetch.mock.calls[0]?.[0] ?? '';
      const params = new URLSearchParams(url.split('?')[1] ?? '');
      expect(params.get('page')).toBe('1');
      expect(params.get('limit')).toBe('20');
      expect(params.get('minAccounts')).toBe('2');
      const input = container.querySelector<HTMLInputElement>('input#min-accounts');
      expect(input?.getAttribute('min')).toBe('2');
    }, 'page=10001');

    await withTable(async () => {
      const url = mockAdminFetch.mock.calls[0]?.[0] ?? '';
      const params = new URLSearchParams(url.split('?')[1] ?? '');
      expect(params.get('page')).toBe('10000');
    }, 'page=10000');

    await withTable(async () => {
      const url = mockAdminFetch.mock.calls[0]?.[0] ?? '';
      const params = new URLSearchParams(url.split('?')[1] ?? '');
      expect(params.get('page')).toBe('1');
    }, 'page=2.5');
  });

  it('updates pagination synchronously through replaceState', async () => {
    const response = {
      groups: [],
      pagination: { page: 1, limit: 20, total: 25, totalPages: 2 },
    };

    await withTable(
      async container => {
        mockRouterReplace.mockClear();
        mockHistoryReplaceState.mockClear();
        mockAdminFetch.mockClear();
        const nextButton = Array.from(container.querySelectorAll('button')).find(
          button => button.textContent === 'Next'
        );
        if (!nextButton) throw new Error('Missing next page button');

        await act(async () => {
          nextButton.click();
        });

        expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
        const params = parseReplacedUrl(mockHistoryReplaceState.mock.calls[0]?.[2] ?? '');
        expect(params.get('page')).toBe('2');
        expect(mockRouterReplace).not.toHaveBeenCalled();
        expect(mockAdminFetch).toHaveBeenCalledTimes(1);
        expect(mockAdminFetch.mock.calls[0]?.[0]).toContain('page=2');
      },
      '',
      response
    );
  });
});
