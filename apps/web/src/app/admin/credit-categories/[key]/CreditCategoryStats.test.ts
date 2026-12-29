import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CreditCategoriesApiResponse } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import type { CreditCategoryStats as CreditCategoryStatsComponent } from './CreditCategoryStats';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(globalThis as unknown as Record<string, unknown>, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  Event: window.Event,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const container = document.getElementById('root');
if (!container) throw new Error('Missing test root');

const mockAdminFetch = jest.fn<(url: string, init?: RequestInit) => Promise<Response>>();

jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string, init?: RequestInit) => mockAdminFetch(url, init),
}));

const SEEDED_STATS = {
  credit_category: 'promo',
  adminUI_label: 'Promo',
  customer_requirement_name: undefined,
  organization_requirement_name: undefined,
  user_count: 7,
  credit_count: 3,
  total_dollars: 42.5,
  user_count_last_week: 2,
  credit_count_last_week: 1,
  total_dollars_last_week: 12.25,
  first_used_at: null,
  last_used_at: null,
  blocked_user_count: 0,
};
const FETCHED_STATS = { ...SEEDED_STATS, credit_category: 'fresh', total_dollars: 99.99 };

function okResponse(creditCategories: CreditCategoriesApiResponse['creditCategories']): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ creditCategories }),
  } as Response;
}

describe('CreditCategoryStats', () => {
  let Stats: typeof CreditCategoryStatsComponent;
  let root: Root;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockAdminFetch.mockResolvedValue(okResponse([FETCHED_STATS]));
    const { createRoot } = await import('react-dom/client');
    const statsModule = await import('./CreditCategoryStats');
    Stats = statsModule.CreditCategoryStats;
    root = createRoot(container as HTMLElement);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.textContent = '';
  });

  async function render(
    creditCategoryKey: string,
    listData?: CreditCategoriesApiResponse
  ): Promise<QueryClient> {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    if (listData) {
      queryClient.setQueryData(['admin-credit-categories'], listData);
    }
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Stats, { creditCategoryKey })
        )
      );
      await Promise.resolve();
    });
    return queryClient;
  }

  async function flush() {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }

  it('renders stats seeded from a warm list cache without fetching', async () => {
    const queryClient = await render('promo', {
      creditCategories: [SEEDED_STATS],
    });

    expect(mockAdminFetch).not.toHaveBeenCalled();
    expect(container.textContent).toContain('$42.50');
    expect(container.textContent).not.toContain('$99.99');
    const query = queryClient.getQueryCache().find({
      queryKey: ['credit-category-stats', 'promo'],
    });
    expect((query?.options as { staleTime?: number } | undefined)?.staleTime).toBe(60_000);
  });

  it('does not seed an unknown key from the list cache and fetches its stats', async () => {
    const queryClient = await render('fresh', {
      creditCategories: [SEEDED_STATS],
    });
    await flush();

    expect(mockAdminFetch.mock.calls[0]?.[0]).toBe('/admin/api/credit-categories?key=fresh');
    expect(container.textContent).toContain('$99.99');
    await queryClient.cancelQueries();
  });

  it('shows the access error when the stats request is rejected', async () => {
    mockAdminFetch.mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({}),
    } as Response);

    await render('promo');
    await flush();

    expect(container.textContent).toContain(
      'You no longer have access to credit category statistics.'
    );
  });
});
