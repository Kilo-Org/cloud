/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest mocks must be registered before loading the page. */
// The web Jest config matches `*.test.ts`, so the page is rendered through
// `createElement` and the module mocks below must be registered before it loads.
import { afterEach, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  dehydrate,
  HydrationBoundary,
  QueryClient,
  QueryClientProvider,
  type DehydratedState,
} from '@tanstack/react-query';
import type * as TanStackQuery from '@tanstack/react-query';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryResult = {
  data: unknown;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => void;
};

let queryResults: Record<string, QueryResult> = {};
let mockUseRealQueries = false;
let mockSearchParams = new URLSearchParams();
let mockQueryOptions: { queryKey: readonly unknown[]; refetchInterval?: unknown }[] = [];
const mockRouterReplace = jest.fn();

function mockQueryResponse(key: string): unknown {
  switch (key) {
    case 'creditSummary':
      return {
        totalBalance_mUsd: 0,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      };
    case 'creditDeductions':
      return { deductions: [], hasMore: false, nextCursor: null };
    case 'purchaseHistory':
      return { entries: [], previousCursor: null, nextCursor: null };
    case 'creditGrants':
      return { grants: [], hasMore: false };
    case 'policy':
      return { creditExpiryPolicy: 'one_year' };
    default:
      return null;
  }
}

const mockQueryFetch = jest.fn(async (key: string) => mockQueryResponse(key));

jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual('@tanstack/react-query') as typeof TanStackQuery;
  return {
    ...actual,
    useQuery: (options: { queryKey: readonly unknown[]; refetchInterval?: unknown }) => {
      if (mockUseRealQueries) {
        mockQueryOptions.push(options);
        return (actual.useQuery as (queryOptions: unknown) => unknown)(options);
      }
      return (
        queryResults[String(options.queryKey[0])] ?? {
          data: undefined,
          isLoading: false,
          isError: false,
          error: undefined,
          refetch: () => {},
        }
      );
    },
    useMutation: () => ({ mutateAsync: async () => ({ url: null }), isPending: false }),
  };
});

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => {
    const queryOptions = (key: string) => (input?: unknown, options?: Record<string, unknown>) => ({
      ...options,
      queryKey: [key, input],
      queryFn: () => mockQueryFetch(key),
    });
    return {
      user: {
        getCreditSummary: { queryOptions: queryOptions('creditSummary') },
        getCreditDeductionHistory: { queryOptions: queryOptions('creditDeductions') },
        getCreditPurchaseHistory: { queryOptions: queryOptions('purchaseHistory') },
        getCreditGrantHistory: { queryOptions: queryOptions('creditGrants') },
        getCreditPurchaseConfirmation: { queryOptions: queryOptions('confirmation') },
        getPaidCreditPolicy: { queryOptions: queryOptions('policy') },
        getCreditPurchaseReceipt: { mutationOptions: () => ({}) },
      },
    };
  },
}));

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => {}, replace: mockRouterReplace }),
  useSearchParams: () => mockSearchParams,
}));

jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({
    children,
    headerActions,
  }: {
    children: ReactElement;
    headerActions?: ReactElement;
  }) => createElement(React.Fragment, null, headerActions, children),
}));

jest.mock('@/components/payment/CreditPurchaseOptions', () => ({
  __esModule: true,
  default: ({
    showExpiryNotice,
    isFirstPurchase,
  }: {
    showExpiryNotice?: boolean;
    isFirstPurchase?: boolean;
  }) =>
    createElement(
      'div',
      {
        'data-show-expiry-notice': String(showExpiryNotice),
        'data-first-purchase': String(isFirstPurchase),
      },
      'Buy credits'
    ),
}));

jest.mock('@/components/payment/AutoTopUpToggle', () => ({
  AutoTopUpToggle: ({ showExpiryNotice }: { showExpiryNotice?: boolean }) =>
    createElement(
      'div',
      { 'data-show-expiry-notice': String(showExpiryNotice) },
      'Automatic top-up'
    ),
}));

jest.mock('sonner', () => ({ toast: { error: () => {} } }));

const { default: CreditsPageClient } = require('./CreditsPageClient') as {
  default: () => ReactElement;
};

const deductions = [
  {
    id: 'expiry-1',
    date: '2026-09-01T00:00:00Z',
    description: 'Expired: Promotional credits',
    amount_mUsd: -50_000_000,
    kind: 'adjustment',
    purchase: {
      id: 'grant-1',
      date: '2025-09-01T00:00:00Z',
      description: 'Promotional credits',
      amount_mUsd: 50_000_000,
      is_free: true,
      credit_source: null,
    },
  },
  {
    id: 'usage-1',
    date: '2026-09-15T00:00:00Z',
    description: 'Usage charge',
    amount_mUsd: -3_000_000,
    kind: 'deduction',
    purchase: null,
  },
];

type PageOverrides = {
  creditSummary?: Partial<QueryResult>;
  creditDeductions?: Partial<QueryResult>;
  purchaseHistory?: Partial<QueryResult>;
  creditGrants?: Partial<QueryResult>;
  policy?: Partial<QueryResult>;
};

function renderPage(
  policy: { creditExpiryPolicy: 'one_year' | 'never' } | undefined,
  overrides: PageOverrides = {}
): string {
  queryResults = {
    creditSummary: {
      data: {
        totalBalance_mUsd: 0,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      },
      isLoading: false,
      isError: false,
      error: undefined,
      refetch: () => {},
      ...overrides.creditSummary,
    },
    creditDeductions: {
      data: { deductions, hasMore: false, nextCursor: null },
      isLoading: false,
      isError: false,
      error: undefined,
      refetch: () => {},
      ...overrides.creditDeductions,
    },
    purchaseHistory: {
      data: { entries: [], previousCursor: null, nextCursor: null },
      isLoading: false,
      isError: false,
      error: undefined,
      refetch: () => {},
      ...overrides.purchaseHistory,
    },
    creditGrants: {
      data: { grants: [], hasMore: false },
      isLoading: false,
      isError: false,
      error: undefined,
      refetch: () => {},
      ...overrides.creditGrants,
    },
    confirmation: {
      data: undefined,
      isLoading: false,
      isError: false,
      error: undefined,
      refetch: () => {},
    },
    policy: {
      data: policy,
      isLoading: false,
      isError: false,
      error: undefined,
      refetch: () => {},
      ...overrides.policy,
    },
  };

  return renderToStaticMarkup(createElement(CreditsPageClient));
}

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.location?.pathname) {
    Object.defineProperty(window, 'location', {
      value: { pathname: '/credits' },
      configurable: true,
    });
  }
  const installed = {
    window,
    self: window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MouseEvent: window.MouseEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type Mounted = { container: HTMLElement; root?: Root; cleanup: () => void };

let mounted: Mounted | undefined;

function mountCreditsPage(search: string, client: QueryClient, state: DehydratedState) {
  const dom = installDom();
  mockSearchParams = new URLSearchParams(search);
  const entry: Mounted = {
    container: dom.container,
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
      client.clear();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(HydrationBoundary, { state }, createElement(CreditsPageClient))
      )
    );
  });
  return entry;
}

async function flush() {
  await act(async () => {
    // React Query batches observer notifications through a macrotask, so drain
    // pending timers as well as microtasks before asserting on refetches.
    for (let i = 0; i < 5; i++) {
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  });
}

function buildHydratedState(
  extra: { key: readonly unknown[]; data: unknown }[] = [],
  staleMs = 0
): DehydratedState {
  const server = new QueryClient();
  server.setQueryData(['creditSummary', {}], mockQueryResponse('creditSummary'));
  server.setQueryData(['creditDeductions', {}], mockQueryResponse('creditDeductions'));
  server.setQueryData(['purchaseHistory', { cursor: 0 }], mockQueryResponse('purchaseHistory'));
  server.setQueryData(['creditGrants', {}], mockQueryResponse('creditGrants'));
  server.setQueryData(['policy', undefined], mockQueryResponse('policy'));
  for (const { key, data } of extra) server.setQueryData(key, data);
  const state = dehydrate(server);
  if (staleMs > 0) {
    const updatedAt = Date.now() - staleMs;
    for (const query of state.queries) query.state.dataUpdatedAt = updatedAt;
  }
  return state;
}

function createQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
  });
}

function fetchedKeys(): string[] {
  return mockQueryFetch.mock.calls.map(([key]) => key);
}

function latestRefetchInterval(key: string): unknown {
  return [...mockQueryOptions].reverse().find(options => options.queryKey[0] === key)
    ?.refetchInterval;
}

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  mockUseRealQueries = false;
  mockSearchParams = new URLSearchParams();
  mockQueryFetch.mockClear();
  mockQueryOptions = [];
  mockRouterReplace.mockClear();
});

describe('CreditsPage top-up return', () => {
  it('does not immediately refetch fresh hydrated queries on a transaction-id return', async () => {
    mockUseRealQueries = true;
    const transactionId = '00000000-0000-0000-0000-000000000000';
    const state = buildHydratedState([
      {
        key: ['confirmation', { transactionId }],
        data: { amount_mUsd: 5_000_000, expiryDate: null },
      },
    ]);

    const entry = mountCreditsPage(
      `?topup-transaction-id=${transactionId}`,
      createQueryClient(),
      state
    );
    await flush();

    expect(fetchedKeys()).not.toContain('creditSummary');
    expect(fetchedKeys()).not.toContain('creditDeductions');
    expect(fetchedKeys()).not.toContain('purchaseHistory');
    expect(entry.container.textContent).toContain('in credits added');
  });

  it('does not immediately refetch fresh hydrated queries on a pending return', async () => {
    mockUseRealQueries = true;
    const entry = mountCreditsPage(
      '?topup-status=pending',
      createQueryClient(),
      buildHydratedState()
    );
    await flush();

    expect(fetchedKeys()).not.toContain('creditSummary');
    expect(fetchedKeys()).not.toContain('creditDeductions');
    expect(fetchedKeys()).not.toContain('purchaseHistory');
    expect(entry.container.textContent).toContain('Payment is still processing');
  });

  it('polls only the credit summary every five seconds until dismissed', async () => {
    mockUseRealQueries = true;
    const client = createQueryClient();
    const entry = mountCreditsPage('?topup-status=pending', client, buildHydratedState());
    await flush();
    expect(latestRefetchInterval('creditSummary')).toBe(5000);
    expect(latestRefetchInterval('purchaseHistory')).toBe(false);
    expect(fetchedKeys()).not.toContain('creditSummary');
    expect(fetchedKeys()).not.toContain('creditDeductions');
    expect(fetchedKeys()).not.toContain('purchaseHistory');

    const dismiss = entry.container.querySelector(
      'button[aria-label="Dismiss payment status"]'
    ) as HTMLButtonElement | null;
    expect(dismiss).not.toBeNull();
    act(() => {
      dismiss?.click();
    });
    await flush();
    expect(latestRefetchInterval('creditSummary')).toBe(false);
    expect(latestRefetchInterval('purchaseHistory')).toBe(false);

    act(() => {
      client.setQueryData(['creditSummary', {}], {
        totalBalance_mUsd: 5_000_000,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      });
    });
    await flush();
    expect(fetchedKeys()).not.toContain('purchaseHistory');
  });

  it('refetches purchase history once when a fresh hydrated balance is newer than purchase history', async () => {
    mockUseRealQueries = true;
    const client = createQueryClient();
    const state = buildHydratedState([
      {
        key: ['creditSummary', {}],
        data: { totalBalance_mUsd: 5_000_000, expiringCreditGroups: [], isFirstPurchase: false },
      },
    ]);
    const now = Date.now();
    for (const query of state.queries) {
      if (query.queryKey[0] === 'creditSummary') query.state.dataUpdatedAt = now;
      if (query.queryKey[0] === 'purchaseHistory') query.state.dataUpdatedAt = now - 1000;
    }

    mountCreditsPage('?topup-status=pending', client, state);
    await flush();

    expect(fetchedKeys().filter(key => key === 'purchaseHistory')).toHaveLength(1);

    act(() => {
      client.setQueryData(['creditSummary', {}], {
        totalBalance_mUsd: 5_000_000,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      });
    });
    await flush();

    expect(fetchedKeys().filter(key => key === 'purchaseHistory')).toHaveLength(1);
  });

  it('refetches purchase history when the first pending balance arrives after fresh purchase history', async () => {
    mockUseRealQueries = true;
    const client = createQueryClient();
    const state = buildHydratedState();
    state.queries = state.queries.filter(query => query.queryKey[0] !== 'creditSummary');
    for (const query of state.queries) {
      if (query.queryKey[0] === 'purchaseHistory') query.state.dataUpdatedAt = Date.now() - 5000;
    }
    mockQueryFetch.mockImplementationOnce(async () => ({
      totalBalance_mUsd: 5_000_000,
      expiringCreditGroups: [],
      isFirstPurchase: false,
    }));

    mountCreditsPage('?topup-status=pending', client, state);
    await flush();

    expect(fetchedKeys().filter(key => key === 'purchaseHistory')).toHaveLength(1);

    act(() => {
      client.setQueryData(['creditSummary', {}], {
        totalBalance_mUsd: 5_000_000,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      });
    });
    await flush();

    expect(fetchedKeys().filter(key => key === 'purchaseHistory')).toHaveLength(1);
  });

  it('refetches purchase history once when the pending balance changes', async () => {
    mockUseRealQueries = true;
    const client = createQueryClient();
    mountCreditsPage('?topup-status=pending', client, buildHydratedState());
    await flush();
    expect(fetchedKeys()).not.toContain('purchaseHistory');

    act(() => {
      client.setQueryData(['creditSummary', {}], {
        totalBalance_mUsd: 5_000_000,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      });
    });
    await flush();

    expect(fetchedKeys().filter(key => key === 'purchaseHistory')).toHaveLength(1);

    act(() => {
      client.setQueryData(['creditSummary', {}], {
        totalBalance_mUsd: 5_000_000,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      });
    });
    await flush();

    expect(fetchedKeys().filter(key => key === 'purchaseHistory')).toHaveLength(1);
  });

  it('refetches purchase history again on a second distinct pending balance change', async () => {
    mockUseRealQueries = true;
    const client = createQueryClient();
    mountCreditsPage('?topup-status=pending', client, buildHydratedState());
    await flush();
    expect(fetchedKeys()).not.toContain('purchaseHistory');

    act(() => {
      client.setQueryData(['creditSummary', {}], {
        totalBalance_mUsd: 5_000_000,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      });
    });
    await flush();

    expect(fetchedKeys().filter(key => key === 'purchaseHistory')).toHaveLength(1);

    act(() => {
      client.setQueryData(['creditSummary', {}], {
        totalBalance_mUsd: 10_000_000,
        expiringCreditGroups: [],
        isFirstPurchase: false,
      });
    });
    await flush();

    expect(fetchedKeys().filter(key => key === 'purchaseHistory')).toHaveLength(2);
  });

  it('refetches hydrated queries that are older than staleTime', async () => {
    mockUseRealQueries = true;
    mountCreditsPage('?topup-status=pending', createQueryClient(), buildHydratedState([], 120_000));
    await flush();

    expect(fetchedKeys()).toContain('creditSummary');
    expect(fetchedKeys()).toContain('creditDeductions');
    expect(fetchedKeys()).toContain('purchaseHistory');
  });

  it('refetches unhydrated queries on mount', async () => {
    mockUseRealQueries = true;
    mountCreditsPage('?topup-status=pending', createQueryClient(), {
      mutations: [],
      queries: [],
    });
    await flush();

    expect(fetchedKeys()).toContain('creditSummary');
    expect(fetchedKeys()).toContain('creditDeductions');
    expect(fetchedKeys()).toContain('purchaseHistory');
  });
});

describe('CreditsPage', () => {
  it('states the live purchased-credit term and pairs an expiry with its grant', () => {
    const html = renderPage({ creditExpiryPolicy: 'one_year' });

    expect(html).toContain('Purchased credits');
    expect(html).toContain('Expire one year after purchase');
    // The grant leads the pair, the expiry follows as its second line.
    const grantAt = html.indexOf('Promotional credits');
    const expiryAt = html.indexOf('Expired: Promotional credits');
    expect(grantAt).toBeGreaterThan(-1);
    expect(expiryAt).toBeGreaterThan(grantAt);
    expect(html.slice(grantAt, expiryAt)).toContain('Credit grant');
    expect(html.slice(grantAt, expiryAt)).toContain('+$50.00');
    // The marker and the expiry amount sit in the expiry's own row.
    const expiryRow = html.slice(
      html.lastIndexOf('<tr', expiryAt),
      html.indexOf('</tr>', expiryAt)
    );
    expect(expiryRow).toContain('└');
    expect(expiryRow).toContain('Expired: Promotional credits');
    expect(expiryRow).toContain('-$50.00');
    // Both lines live in one group, so one zebra stripe and one divider.
    const group = html.slice(
      html.lastIndexOf('<tbody', expiryAt),
      html.indexOf('</tbody>', expiryAt)
    );
    expect(group).toContain('Promotional credits');
    expect(group).toContain('Expired: Promotional credits');
    expect(group).not.toContain('Usage charge');
    // An unpaired charge keeps its own row.
    expect(html).toContain('Usage charge');
    expect(html).toContain('-$3.00');
  });

  it('never promises expiry while the policy is off', () => {
    const html = renderPage({ creditExpiryPolicy: 'never' });

    expect(html).toContain('Do not expire');
    expect(html).not.toContain('Expire one year after purchase');
  });

  it('does not claim a term before the policy answers', () => {
    const html = renderPage(undefined);

    expect(html).toContain('Loading terms...');
    expect(html).not.toContain('Do not expire');
  });

  it('offers a retry near the balance card when credit terms fail to load', () => {
    const html = renderPage(undefined, { policy: { isError: true } });

    expect(html).toContain('Terms unavailable');
    expect(html).toContain('Retry loading terms');
  });

  it('renders the empty state with deduped terms and sentence-case headings', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditDeductions: {
          data: { deductions: [], hasMore: false, nextCursor: null },
        },
      }
    );

    expect(html).toContain('$0.00');
    expect(html).toContain('No credit purchases yet.');
    expect(html).toContain('No credit deductions or adjustments yet.');
    expect(html).toContain('Your credit balance');
    expect(html).toContain('Automatic top-up');
    expect(html).not.toContain('<table');
    expect(html).not.toContain('<thead');
    expect(html).not.toContain('Purchase date');
    expect(html).not.toContain('Credits added');
    expect(html).not.toContain('Purchase Date');
    expect(html).not.toContain('Credits Added');
    expect(html).not.toContain('Automatic Top Up');
    // The purchase surface delegates expiry disclosure to the balance card.
    expect(html.match(/data-show-expiry-notice="false"/g)).toHaveLength(2);
    expect(html.split('Expire one year after purchase')).toHaveLength(2);
  });

  it('renders loading skeletons for the page before data arrives', () => {
    const html = renderPage(undefined, {
      creditSummary: { data: undefined, isLoading: true },
      purchaseHistory: { data: undefined, isLoading: true },
    });

    expect(html).toContain('data-slot="skeleton"');
    expect(html).toContain('Purchase date');
    expect(html).toContain('Expires');
    expect(html).not.toContain('Try again');
    expect(html).not.toContain('No credit purchases yet.');
  });

  it('renders populated purchase history with monospace tabular amounts and dates', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        purchaseHistory: {
          data: {
            entries: [
              {
                id: 'purchase-1',
                date: '2026-09-01T00:00:00Z',
                kind: 'credit_purchase',
                amount_mUsd: 25_000_000,
                expiryDate: '2027-09-01T00:00:00Z',
                creditSource: 'stripe',
              },
            ],
            previousCursor: null,
            nextCursor: null,
          },
        },
      }
    );

    expect(html).toContain('Credit purchase');
    expect(html).toContain('$25.00');
    expect(html).toContain('View invoice');
    expect(html).toContain('Purchase date');
    expect(html).toContain('Expires');
    const rowStart = html.lastIndexOf('<tr', html.indexOf('$25.00'));
    const row = html.slice(rowStart, html.indexOf('</tr>', rowStart));
    // Date, credits added, and expiry are all tabular monospace figures.
    expect(row.match(/font-mono tabular-nums/g)).toHaveLength(3);
    expect(html).not.toContain('No credit purchases yet.');
  });

  it('renders store receipts for app-store and Google Play purchases and invoices otherwise', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        purchaseHistory: {
          data: {
            entries: [
              {
                id: 'purchase-apple',
                date: '2026-09-01T00:00:00Z',
                kind: 'credit_purchase',
                amount_mUsd: 25_000_000,
                expiryDate: null,
                creditSource: 'apple',
              },
              {
                id: 'purchase-google',
                date: '2026-09-02T00:00:00Z',
                kind: 'credit_purchase',
                amount_mUsd: 30_000_000,
                expiryDate: null,
                creditSource: 'google_play',
              },
              {
                id: 'purchase-card',
                date: '2026-09-03T00:00:00Z',
                kind: 'credit_purchase',
                amount_mUsd: 35_000_000,
                expiryDate: null,
                creditSource: null,
              },
            ],
            previousCursor: null,
            nextCursor: null,
          },
        },
      }
    );

    const appleRow = html.slice(
      html.lastIndexOf('<tr', html.indexOf('Receipt from the App Store')),
      html.indexOf('</tr>', html.indexOf('Receipt from the App Store'))
    );
    const googleRow = html.slice(
      html.lastIndexOf('<tr', html.indexOf('Receipt from Google Play')),
      html.indexOf('</tr>', html.indexOf('Receipt from Google Play'))
    );
    const cardRow = html.slice(
      html.lastIndexOf('<tr', html.indexOf('$35.00')),
      html.indexOf('</tr>', html.indexOf('$35.00'))
    );
    expect(appleRow).toContain('Receipt from the App Store');
    expect(appleRow).not.toContain('View invoice');
    expect(googleRow).toContain('Receipt from Google Play');
    expect(googleRow).not.toContain('View invoice');
    expect(cardRow).toContain('View invoice');
  });

  it('hides cached purchase history rows and pagination when the history query errors', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditDeductions: {
          data: { deductions: [], hasMore: false, nextCursor: null },
        },
        purchaseHistory: {
          data: {
            entries: [
              {
                id: 'cached-purchase',
                date: '2026-09-01T00:00:00Z',
                kind: 'credit_purchase',
                amount_mUsd: 42_000_000,
                expiryDate: '2027-09-01T00:00:00Z',
                creditSource: 'stripe',
              },
            ],
            previousCursor: 0,
            nextCursor: 10,
          },
          isError: true,
          error: new Error('Purchase history unavailable'),
        },
      }
    );

    expect(html).toContain('Could not load purchase history.');
    expect(html).not.toContain('$42.00');
    expect(html).not.toContain('Purchase date');
    expect(html).not.toContain('<table');
    expect(html).not.toContain('Previous</button>');
    expect(html).not.toContain('Next</button>');
    expect(html).not.toContain('No credit purchases yet.');
  });

  it('renders a headerless retryable purchase history error state', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditDeductions: {
          data: { deductions: [], hasMore: false, nextCursor: null },
        },
        purchaseHistory: {
          data: undefined,
          isError: true,
          error: new Error('Purchase history unavailable'),
        },
      }
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain('Could not load purchase history.');
    expect(html).toContain('Try again');
    expect(html).not.toContain('Purchase date');
    expect(html).not.toContain('<table');
    expect(html).not.toContain('Previous</button>');
    expect(html).not.toContain('Next</button>');
    expect(html).not.toContain('No credit purchases yet.');
  });

  it('gives header and retry actions 44px mobile touch targets with focus rings', () => {
    const html = renderPage(undefined, { policy: { isError: true } });

    const subscriptionsLink = html.match(/<a[^>]*href="\/subscriptions"[^>]*>/)?.[0] ?? '';
    expect(subscriptionsLink).toContain('min-h-control-touch');
    expect(subscriptionsLink).toContain('focus-visible:ring');

    const retryTerms = html.match(/<button[^>]*>Retry loading terms<\/button>/)?.[0] ?? '';
    expect(retryTerms).toContain('min-h-control-touch');
    expect(retryTerms).toContain('focus-visible:ring');
  });

  it('shows the earliest positive expiring credit group as the next expiry', () => {
    const now = Date.parse('2026-12-15T00:00:00.000Z');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    let html: string;
    try {
      html = renderPage(
        { creditExpiryPolicy: 'one_year' },
        {
          creditSummary: {
            data: {
              totalBalance_mUsd: 12_000_000,
              isFirstPurchase: false,
              expiringCreditGroups: [
                { expiry_date: '2027-03-01T00:00:00.000Z', balance_mUsd: 4_000_000 },
                { expiry_date: '2026-12-01T00:00:00.000Z', balance_mUsd: 0 },
                { expiry_date: '2027-01-15T12:00:00.000Z', balance_mUsd: 8_000_000 },
              ],
            },
          },
        }
      );
    } finally {
      clock.mockRestore();
    }

    expect(html).toContain('Jan 15, 2027');
    expect(html).not.toContain('Dec 1, 2026');
    expect(html).not.toContain('Mar 1, 2027');
    expect(html).not.toContain('None scheduled');
  });

  it('passes the summary first-purchase flag to the purchase options', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditSummary: {
          data: {
            totalBalance_mUsd: 0,
            expiringCreditGroups: [],
            isFirstPurchase: true,
          },
        },
      }
    );

    expect(html).toContain('data-first-purchase="true"');
  });

  it('renders a retryable error state with an alert and retry action', () => {
    const html = renderPage(undefined, {
      creditSummary: { data: undefined, error: new Error('Credits are unavailable') },
    });

    expect(html).toContain('role="alert"');
    expect(html).toContain('Try again');
  });

  it('renders credit grants with grant kind, positive amount, expiry, and a bounded-history note', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditGrants: {
          data: {
            grants: [
              {
                id: 'grant-1',
                date: '2026-07-01T10:00:00.000Z',
                amount_mUsd: 15_000_000,
                kind: 'welcome',
                expiryDate: '2026-07-31T10:00:00.000Z',
              },
            ],
            hasMore: true,
          },
        },
      }
    );

    expect(html).toContain('Credit grants');
    expect(html).toContain('Welcome credits');
    expect(html).toContain('+$15.00');
    expect(html).toContain('Jul 31, 2026');
    expect(html).toContain('Showing the most recent credit grants.');
  });

  it('renders the empty credit grants state', () => {
    const html = renderPage({ creditExpiryPolicy: 'one_year' });

    expect(html).toContain('Credit grants');
    expect(html).toContain('No credit grants yet.');
  });

  it('renders a loading skeleton for credit grants', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditGrants: {
          data: undefined,
          isLoading: true,
        },
      }
    );

    const grantCardStart = html.indexOf('Credit grants');
    const grantCard = html.slice(
      grantCardStart,
      html.indexOf('Credit deductions and adjustments', grantCardStart)
    );
    expect(grantCard).toContain('data-slot="skeleton"');
    expect(grantCard).toContain('Grant date');
    expect(grantCard).not.toContain('No credit grants yet.');
  });

  it('renders a retryable credit grants error with a retry action', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditGrants: {
          data: undefined,
          isError: true,
          error: new Error('Grant history unavailable'),
        },
      }
    );

    const grantCardStart = html.indexOf('Credit grants');
    const grantCard = html.slice(
      grantCardStart,
      html.indexOf('Credit deductions and adjustments', grantCardStart)
    );
    expect(grantCard).toContain('role="alert"');
    expect(grantCard).toContain('Could not load credit grants.');
    expect(grantCard).toContain('Try again');
  });

  it('renders a loading skeleton for credit deductions independently of other cards', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditDeductions: {
          data: undefined,
          isLoading: true,
        },
      }
    );

    const cardStart = html.indexOf('Credit deductions and adjustments');
    const card = html.slice(cardStart, html.indexOf('Credits are non-refundable', cardStart));
    expect(card).toContain('data-slot="skeleton"');
    expect(card).toContain('Date');
    expect(card).not.toContain('No credit deductions or adjustments yet.');
  });

  it('renders a retryable credit deductions error with a retry action', () => {
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditDeductions: {
          data: undefined,
          isError: true,
          error: new Error('Deduction history unavailable'),
        },
      }
    );

    const cardStart = html.indexOf('Credit deductions and adjustments');
    const card = html.slice(cardStart, html.indexOf('Credits are non-refundable', cardStart));
    expect(card).toContain('role="alert"');
    expect(card).toContain('Could not load credit deductions.');
    expect(card).toContain('Try again');
    expect(card).not.toContain('No credit deductions or adjustments yet.');
  });

  it('renders a non-retryable credit deductions error without a retry action', () => {
    const { TRPCClientError } = require('@trpc/client') as {
      TRPCClientError: new (message: string) => Error;
    };
    const forbidden = new TRPCClientError('Forbidden');
    Object.defineProperty(forbidden, 'data', { value: { code: 'FORBIDDEN' } });
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditDeductions: {
          data: undefined,
          isError: true,
          error: forbidden,
        },
      }
    );

    const cardStart = html.indexOf('Credit deductions and adjustments');
    const card = html.slice(cardStart, html.indexOf('Credits are non-refundable', cardStart));
    expect(card).toContain('role="alert"');
    expect(card).toContain('Could not load credit deductions.');
    expect(card).not.toContain('Try again');
  });

  it('renders a non-retryable credit grants error without a retry action', () => {
    const { TRPCClientError } = require('@trpc/client') as {
      TRPCClientError: new (message: string) => Error;
    };
    const forbidden = new TRPCClientError('Forbidden');
    Object.defineProperty(forbidden, 'data', { value: { code: 'FORBIDDEN' } });
    const html = renderPage(
      { creditExpiryPolicy: 'one_year' },
      {
        creditGrants: {
          data: undefined,
          isError: true,
          error: forbidden,
        },
      }
    );

    const grantCardStart = html.indexOf('Credit grants');
    const grantCard = html.slice(
      grantCardStart,
      html.indexOf('Credit deductions and adjustments', grantCardStart)
    );
    expect(grantCard).toContain('role="alert"');
    expect(grantCard).toContain('Could not load credit grants.');
    expect(grantCard).not.toContain('Try again');
  });

  it('pages deductions with Previous and Next cursor-stack controls', async () => {
    mockUseRealQueries = true;
    const nextCursor = { createdAt: '2026-09-15T00:00:00.000000Z', id: 'usage-1' };
    const firstPageDeduction = {
      id: 'usage-1',
      date: '2026-09-15T00:00:00Z',
      description: 'First page usage',
      amount_mUsd: -1_000_000,
      kind: 'deduction',
      purchase: null,
    };
    const secondPageDeduction = {
      id: 'usage-2',
      date: '2026-09-14T00:00:00Z',
      description: 'Second page usage',
      amount_mUsd: -2_000_000,
      kind: 'deduction',
      purchase: null,
    };
    const state = buildHydratedState([
      {
        key: ['creditDeductions', {}],
        data: {
          deductions: [firstPageDeduction],
          hasMore: true,
          nextCursor,
        },
      },
      {
        key: ['creditDeductions', { cursor: nextCursor }],
        data: {
          deductions: [secondPageDeduction],
          hasMore: false,
          nextCursor: null,
        },
      },
    ]);
    const entry = mountCreditsPage('', createQueryClient(), state);
    await flush();

    const findButton = (label: string) =>
      [...entry.container.querySelectorAll('button')].find(
        button => button.textContent === label
      ) as HTMLButtonElement | undefined;

    expect(entry.container.textContent).toContain('First page usage');
    expect(findButton('Previous')?.disabled).toBe(true);
    expect(findButton('Next')?.disabled).toBe(false);

    act(() => {
      findButton('Next')?.click();
    });
    await flush();

    expect(entry.container.textContent).toContain('Second page usage');
    expect(entry.container.textContent).not.toContain('First page usage');
    expect(findButton('Previous')?.disabled).toBe(false);
    expect(findButton('Next')?.disabled).toBe(true);

    act(() => {
      findButton('Previous')?.click();
    });
    await flush();

    expect(entry.container.textContent).toContain('First page usage');
    expect(findButton('Previous')?.disabled).toBe(true);
    expect(findButton('Next')?.disabled).toBe(false);
  });

  it('renders a non-retryable unauthorized state without a retry action', () => {
    // The page checks instanceof TRPCClientError and error.data.code.
    const { TRPCClientError } = require('@trpc/client') as {
      TRPCClientError: new (message: string) => Error;
    };
    const unauthorized = new TRPCClientError('Unauthorized');
    Object.defineProperty(unauthorized, 'data', { value: { code: 'UNAUTHORIZED' } });
    const html = renderPage(undefined, {
      creditSummary: { data: undefined, error: unauthorized },
    });

    expect(html).toContain('Redirecting to sign in...');
    expect(html).not.toContain('Try again');
  });
});
