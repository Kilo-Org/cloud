import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { AdminCreditTransactionsPage } from '@/types/admin';
import { adminUserCreditTransactionsQueryKey } from './credit-transactions-query-key';
import type { UserAdminCreditTransactions as UserAdminCreditTransactionsComponent } from './UserAdminCreditTransactions';

// The component is compiled with the classic JSX transform in the Jest SWC pipeline.
(globalThis as { React: typeof React }).React = React;

const mockAdminFetch = jest.fn<(url: string) => Promise<Response>>();

jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string) => mockAdminFetch(url),
}));
jest.mock('lucide-react', () => ({ ExternalLinkIcon: () => null }));
jest.mock('@/components/ui/card', () => {
  const Container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Card: Container,
    CardContent: Container,
    CardDescription: Container,
    CardHeader: Container,
    CardTitle: Container,
  };
});
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
}));
jest.mock('@/components/ui/boolean-badge', () => ({
  BooleanBadge: ({ children }: { children?: React.ReactNode }) =>
    createElement('span', null, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => createElement('button', { onClick, disabled }, children),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

type Transaction = AdminCreditTransactionsPage['credit_transactions'][number];

function transaction(id: string, amount_microdollars = 1_000_000): Transaction {
  return {
    id,
    amount_microdollars,
    expiration_baseline_microdollars_used: null,
    is_free: false,
    description: null,
    stripe_payment_id: null,
    credit_category: null,
    expiry_date: null,
    paid_credit_policy: null,
    credit_source: null,
    created_at: '2026-01-01T00:00:00.000Z',
    created_by_kilo_user_id: null,
    created_by_user_name: null,
    created_by_user_email: null,
  };
}

function page(overrides: Partial<AdminCreditTransactionsPage> = {}): AdminCreditTransactionsPage {
  return {
    credit_transactions: [transaction('tx-1')],
    next_cursor: null,
    has_more: false,
    summary: { total_count: 1, total_microdollars: 1_000_000 },
    ...overrides,
  };
}

function jsonResponse(body: AdminCreditTransactionsPage): Response {
  return { ok: true, json: async () => body } as Response;
}

function installDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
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
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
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

async function settle(action: () => void = () => {}) {
  await act(async () => {
    action();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    await settle();
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
  }
}

describe('UserAdminCreditTransactions', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let queryClient: QueryClient;
  let createRoot: typeof createReactRoot;
  let UserAdminCreditTransactions: typeof UserAdminCreditTransactionsComponent;

  function button(text: string) {
    const found = Array.from(dom.container.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === text
    );
    if (!found) throw new Error(`Button missing: ${text}`);
    return found;
  }

  function containerText() {
    return dom.container.textContent?.replace(/\s+/g, ' ') ?? '';
  }

  function renderFor(id: string) {
    root.render(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(UserAdminCreditTransactions, { id } as ComponentProps<
          typeof UserAdminCreditTransactions
        >)
      )
    );
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ UserAdminCreditTransactions } = await import('./UserAdminCreditTransactions'));
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    queryClient.clear();
    dom.cleanup();
  });

  it('displays server-side totals rather than page-slice totals', async () => {
    mockAdminFetch.mockResolvedValue(
      jsonResponse(
        page({
          summary: { total_count: 42, total_microdollars: 42_000_000 },
        })
      )
    );

    await settle(() => renderFor('user-1'));
    await waitFor(() => containerText().includes('tx-1'), 'transactions');

    expect(containerText()).toContain('Total transactions: 42 ($42.00)');
    expect(containerText()).not.toContain('Total transactions: 1');
  });

  it('navigates with Next and Previous cursor controls and keeps the query key prefix', async () => {
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('cursor=')) {
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-page-2')],
            summary: null,
          })
        );
      }
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-page-1')],
          next_cursor: 'cursor-2',
          has_more: true,
          summary: { total_count: 2, total_microdollars: 2_000_000 },
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-page-1') ?? false, 'page 1');

    await settle(() => button('Next').click());
    await waitFor(() => dom.container.textContent?.includes('tx-page-2') ?? false, 'page 2');
    expect(containerText()).toContain('Total transactions: 2 ($2.00)');
    const firstPageUrl = mockAdminFetch.mock.calls
      .map(([url]) => url)
      .find(url => !url.includes('cursor='));
    const cursorPageUrl = mockAdminFetch.mock.calls
      .map(([url]) => url)
      .find(url => url.includes('cursor=cursor-2'));
    expect(firstPageUrl).toBeDefined();
    expect(firstPageUrl).not.toContain('include_summary');
    expect(cursorPageUrl).toBeDefined();
    expect(cursorPageUrl).toContain('include_summary=false');
    expect(button('Previous').disabled).toBe(false);

    await settle(() => button('Previous').click());
    await waitFor(
      () => dom.container.textContent?.includes('tx-page-1') ?? false,
      'back to page 1'
    );
    expect(button('Previous').disabled).toBe(true);

    const queryKeys = queryClient
      .getQueryCache()
      .getAll()
      .map(query => query.queryKey);
    expect(queryKeys).toContainEqual(['admin-user-credit-transactions', 'user-1', null]);
    expect(queryKeys).toContainEqual(['admin-user-credit-transactions', 'user-1', 'cursor-2']);
    for (const key of queryKeys) {
      expect(key.slice(0, 2)).toEqual(['admin-user-credit-transactions', 'user-1']);
    }
  });

  it('derives paginated reader keys from the shared invalidation prefix', () => {
    expect(adminUserCreditTransactionsQueryKey('user-1')).toEqual([
      'admin-user-credit-transactions',
      'user-1',
    ]);
    expect(adminUserCreditTransactionsQueryKey('user-1', null).slice(0, 2)).toEqual(
      adminUserCreditTransactionsQueryKey('user-1')
    );
    expect(adminUserCreditTransactionsQueryKey('user-1', 'cursor-2')).toEqual([
      'admin-user-credit-transactions',
      'user-1',
      'cursor-2',
    ]);
  });

  it('resets cursor history when the user id prop changes', async () => {
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('kilo_user_id=user-1')) {
        if (url.includes('cursor=')) {
          return jsonResponse(
            page({
              credit_transactions: [transaction('tx-user-1-page-2')],
              summary: { total_count: 2, total_microdollars: 2_000_000 },
            })
          );
        }
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-user-1')],
            next_cursor: 'cursor-user-1',
            has_more: true,
            summary: { total_count: 2, total_microdollars: 2_000_000 },
          })
        );
      }
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-user-2')],
          summary: { total_count: 1, total_microdollars: 1_000_000 },
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-user-1') ?? false, 'user 1');
    await settle(() => button('Next').click());
    await waitFor(
      () => dom.container.textContent?.includes('tx-user-1-page-2') ?? false,
      'user 1 page 2'
    );

    await settle(() => renderFor('user-2'));
    await waitFor(() => dom.container.textContent?.includes('tx-user-2') ?? false, 'user 2');

    const user2Calls = mockAdminFetch.mock.calls
      .map(([url]) => url)
      .filter(url => url.includes('kilo_user_id=user-2'));
    expect(user2Calls.length).toBeGreaterThan(0);
    expect(user2Calls.every(url => !url.includes('cursor='))).toBe(true);
  });

  it('retains page 1 totals across forward and back cursor pages and refreshes them on return', async () => {
    let pageOneSummary = { total_count: 3, total_microdollars: 3_000_000 };
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('cursor=page-2')) {
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-page-2')],
            next_cursor: 'page-3',
            has_more: true,
            summary: null,
          })
        );
      }
      if (url.includes('cursor=page-3')) {
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-page-3')],
            summary: null,
          })
        );
      }
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-page-1')],
          next_cursor: 'page-2',
          has_more: true,
          summary: pageOneSummary,
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-page-1') ?? false, 'page 1');
    expect(containerText()).toContain('Total transactions: 3 ($3.00)');

    await settle(() => button('Next').click());
    await waitFor(() => dom.container.textContent?.includes('tx-page-2') ?? false, 'page 2');
    expect(containerText()).toContain('Total transactions: 3 ($3.00)');

    await settle(() => button('Next').click());
    await waitFor(() => dom.container.textContent?.includes('tx-page-3') ?? false, 'page 3');
    expect(containerText()).toContain('Total transactions: 3 ($3.00)');

    await settle(() => button('Previous').click());
    await waitFor(
      () => dom.container.textContent?.includes('tx-page-2') ?? false,
      'back to page 2'
    );
    expect(containerText()).toContain('Total transactions: 3 ($3.00)');

    const cursorUrls = mockAdminFetch.mock.calls
      .map(([url]) => url)
      .filter(url => url.includes('cursor='));
    expect(cursorUrls.length).toBeGreaterThanOrEqual(3);
    expect(cursorUrls.every(url => url.includes('include_summary=false'))).toBe(true);

    await settle(() => button('Previous').click());
    await waitFor(
      () => dom.container.textContent?.includes('tx-page-1') ?? false,
      'back to page 1'
    );

    pageOneSummary = { total_count: 5, total_microdollars: 5_000_000 };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: adminUserCreditTransactionsQueryKey('user-1'),
      });
    });
    await waitFor(
      () => dom.container.textContent?.includes('Total transactions: 5 ($5.00)') ?? false,
      'refreshed page 1 totals'
    );
    expect(containerText()).not.toContain('Total transactions: 3');
  });

  it('never leaks a previous user summary across user id changes and hides a null summary', async () => {
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('kilo_user_id=user-1')) {
        if (url.includes('cursor=cursor-user-1')) {
          return jsonResponse(
            page({
              credit_transactions: [transaction('tx-user-1-page-2')],
              summary: null,
            })
          );
        }
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-user-1')],
            next_cursor: 'cursor-user-1',
            has_more: true,
            summary: { total_count: 42, total_microdollars: 42_000_000 },
          })
        );
      }
      if (url.includes('kilo_user_id=user-2')) {
        if (url.includes('cursor=cursor-user-2')) {
          return jsonResponse(
            page({
              credit_transactions: [transaction('tx-user-2-page-2')],
              summary: null,
            })
          );
        }
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-user-2')],
            next_cursor: 'cursor-user-2',
            has_more: true,
            summary: null,
          })
        );
      }
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-user-3')],
          summary: null,
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-user-1') ?? false, 'user 1');
    expect(containerText()).toContain('Total transactions: 42 ($42.00)');
    await settle(() => button('Next').click());
    await waitFor(
      () => dom.container.textContent?.includes('tx-user-1-page-2') ?? false,
      'user 1 page 2'
    );
    expect(containerText()).toContain('Total transactions: 42 ($42.00)');

    await settle(() => renderFor('user-2'));
    await waitFor(() => dom.container.textContent?.includes('tx-user-2') ?? false, 'user 2');
    expect(containerText()).not.toContain('Total transactions');
    expect(containerText()).not.toContain('$0.00');

    await settle(() => button('Next').click());
    await waitFor(
      () => dom.container.textContent?.includes('tx-user-2-page-2') ?? false,
      'user 2 page 2'
    );
    expect(containerText()).not.toContain('Total transactions: 42');
    expect(containerText()).not.toContain('$42.00');
    expect(containerText()).not.toContain('Total transactions');
    expect(containerText()).not.toContain('$0.00');

    await settle(() => renderFor('user-3'));
    await waitFor(() => dom.container.textContent?.includes('tx-user-3') ?? false, 'user 3');
    expect(containerText()).not.toContain('Total transactions');
    expect(containerText()).not.toContain('$0.00');
  });

  it('refreshes and clears page 1 totals on invalidation while viewing a cursor page', async () => {
    let pageOneSummary: AdminCreditTransactionsPage['summary'] = {
      total_count: 2,
      total_microdollars: 2_000_000,
    };
    let cursorRequests = 0;
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('cursor=cursor-2')) {
        cursorRequests += 1;
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-page-2')],
            summary: null,
          })
        );
      }
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-page-1')],
          next_cursor: 'cursor-2',
          has_more: true,
          summary: pageOneSummary,
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-page-1') ?? false, 'page 1');
    await settle(() => button('Next').click());
    await waitFor(() => dom.container.textContent?.includes('tx-page-2') ?? false, 'page 2');
    expect(containerText()).toContain('Total transactions: 2 ($2.00)');

    const cursorRequestsBeforeInvalidation = cursorRequests;
    pageOneSummary = { total_count: 4, total_microdollars: 4_000_000 };
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: adminUserCreditTransactionsQueryKey('user-1'),
      });
    });
    await waitFor(
      () => dom.container.textContent?.includes('Total transactions: 4 ($4.00)') ?? false,
      'refreshed totals on page 2'
    );
    expect(containerText()).toContain('tx-page-2');
    expect(containerText()).not.toContain('Total transactions: 2');
    expect(cursorRequests).toBeGreaterThan(cursorRequestsBeforeInvalidation);
    const cursorUrls = mockAdminFetch.mock.calls
      .map(([url]) => url)
      .filter(url => url.includes('cursor='));
    expect(cursorUrls.length).toBeGreaterThan(0);
    expect(cursorUrls.every(url => url.includes('include_summary=false'))).toBe(true);

    pageOneSummary = null;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: adminUserCreditTransactionsQueryKey('user-1'),
      });
    });
    await waitFor(() => !containerText().includes('Total transactions'), 'cleared null totals');
    expect(containerText()).not.toContain('$4.00');
    expect(containerText()).toContain('tx-page-2');
  });

  it('hides stale page 1 totals when the invalidated page 1 refetch fails on a cursor page', async () => {
    let failFirstPage = false;
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('cursor=cursor-2')) {
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-page-2')],
            summary: null,
          })
        );
      }
      if (failFirstPage) {
        return { ok: false, json: async () => ({ error: 'failed' }) } as Response;
      }
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-page-1')],
          next_cursor: 'cursor-2',
          has_more: true,
          summary: { total_count: 2, total_microdollars: 2_000_000 },
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-page-1') ?? false, 'page 1');
    await settle(() => button('Next').click());
    await waitFor(() => dom.container.textContent?.includes('tx-page-2') ?? false, 'page 2');
    expect(containerText()).toContain('Total transactions: 2 ($2.00)');

    failFirstPage = true;
    await act(async () => {
      await queryClient.invalidateQueries({
        queryKey: adminUserCreditTransactionsQueryKey('user-1'),
      });
    });
    await waitFor(() => !containerText().includes('Total transactions'), 'hidden failing totals');
    expect(containerText()).not.toContain('$2.00');
    expect(containerText()).toContain('tx-page-2');
  });

  it('renders the empty state when the server returns no rows', async () => {
    mockAdminFetch.mockResolvedValue(
      jsonResponse(
        page({ credit_transactions: [], summary: { total_count: 0, total_microdollars: 0 } })
      )
    );

    await settle(() => renderFor('user-empty'));
    await waitFor(
      () =>
        dom.container.textContent?.includes('No credit transactions found for this user.') ?? false,
      'empty state'
    );
  });

  it('keeps Previous pagination controls available on an empty later page', async () => {
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('cursor=')) {
        return jsonResponse(
          page({
            credit_transactions: [],
            summary: { total_count: 2, total_microdollars: 2_000_000 },
          })
        );
      }
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-page-1')],
          next_cursor: 'cursor-2',
          has_more: true,
          summary: { total_count: 2, total_microdollars: 2_000_000 },
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-page-1') ?? false, 'page 1');

    await settle(() => button('Next').click());
    await waitFor(
      () =>
        dom.container.textContent?.includes('No credit transactions found for this user.') ?? false,
      'empty page 2'
    );

    expect(button('Previous').disabled).toBe(false);
    await settle(() => button('Previous').click());
    await waitFor(
      () => dom.container.textContent?.includes('tx-page-1') ?? false,
      'back to page 1'
    );
  });

  it('keeps Previous pagination controls available when a later page fails', async () => {
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('cursor=')) {
        return { ok: false, json: async () => ({ error: 'failed' }) } as Response;
      }
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-page-1')],
          next_cursor: 'cursor-2',
          has_more: true,
          summary: { total_count: 2, total_microdollars: 2_000_000 },
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-page-1') ?? false, 'page 1');

    await settle(() => button('Next').click());
    await waitFor(
      () => dom.container.textContent?.includes('Failed to load credit transactions') ?? false,
      'page 2 error'
    );

    expect(button('Previous').disabled).toBe(false);
    await settle(() => button('Previous').click());
    await waitFor(
      () => dom.container.textContent?.includes('tx-page-1') ?? false,
      'back to page 1'
    );
  });

  it('refetches stale page 1 data when navigating back from a cursor page', async () => {
    let pageOneSummary = { total_count: 2, total_microdollars: 2_000_000 };
    let firstPageRequests = 0;
    mockAdminFetch.mockImplementation(async url => {
      if (url.includes('cursor=cursor-2')) {
        return jsonResponse(
          page({
            credit_transactions: [transaction('tx-page-2')],
            summary: null,
          })
        );
      }
      firstPageRequests += 1;
      return jsonResponse(
        page({
          credit_transactions: [transaction('tx-page-1')],
          next_cursor: 'cursor-2',
          has_more: true,
          summary: pageOneSummary,
        })
      );
    });

    await settle(() => renderFor('user-1'));
    await waitFor(() => dom.container.textContent?.includes('tx-page-1') ?? false, 'page 1');
    expect(firstPageRequests).toBe(1);

    await settle(() => button('Next').click());
    await waitFor(() => dom.container.textContent?.includes('tx-page-2') ?? false, 'page 2');

    pageOneSummary = { total_count: 4, total_microdollars: 4_000_000 };
    await settle(() => button('Previous').click());
    await waitFor(
      () => dom.container.textContent?.includes('Total transactions: 4 ($4.00)') ?? false,
      'refreshed page 1 totals'
    );
    expect(firstPageRequests).toBe(2);
  });
});
