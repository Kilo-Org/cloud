import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { TRPCContext } from '@/lib/trpc/client';
import { useTRPC } from '@/lib/trpc/utils';
import { ComputeUsageSection } from './ComputeUsageSection';

const dateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-02-01T00:00:00.000Z',
};

function UsageProbe() {
  const trpc = useTRPC();
  const usage = useQuery(trpc.usageAnalytics.getCoverage.queryOptions(undefined));
  return createElement('p', null, usage.data ? 'Usage data loaded' : 'Loading usage data');
}

async function waitFor(condition: () => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    if (condition()) return;
  }
  throw new Error('Timed out waiting for the expected UI state');
}

describe('ComputeUsageSection transport', () => {
  let root: Root;
  let queryClient: QueryClient;
  let container: HTMLElement;
  let cleanup: () => void;
  let finishCharges: ((response: Response) => void) | undefined;
  let chargeRequests: URL[];
  let usageRequests: URL[];

  beforeEach(async () => {
    chargeRequests = [];
    usageRequests = [];
    finishCharges = undefined;
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const mockFetch = jest.fn<typeof fetch>(async input => {
      const url = new URL(String(input), 'https://example.test');
      if (url.pathname.endsWith('/computeBilling.charges')) {
        chargeRequests.push(url);
        if (chargeRequests.length === 1) {
          return new Promise<Response>(resolve => {
            finishCharges = resolve;
          });
        }
        return Response.json({
          result: {
            data: {
              rows: [],
              hasMore: false,
              truncated: false,
            },
          },
        });
      }
      usageRequests.push(url);
      return Response.json([{ result: { data: { ...dateRange, historyIncomplete: false } } }]);
    });
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      EventSource: class extends EventTarget {},
      fetch: mockFetch,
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
    container = element;
    const { createRoot } = await import('react-dom/client');
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    act(() => root?.unmount());
    queryClient?.clear();
    cleanup?.();
  });

  it.each([
    { organizationId: null, view: 'self' as const },
    { organizationId: '00000000-0000-4000-8000-000000000001', view: 'self' as const },
    { organizationId: '00000000-0000-4000-8000-000000000001', view: 'all' as const },
  ])('keeps usage available while charges are delayed or fail for $view', async scope => {
    act(() => {
      root.render(
        createElement(QueryClientProvider, {
          client: queryClient,
          children: createElement(TRPCContext, {
            children: createElement(
              React.Fragment,
              null,
              createElement(ComputeUsageSection, { ...scope, dateRange }),
              createElement(UsageProbe)
            ),
          }),
        })
      );
    });

    await waitFor(() => container.textContent?.includes('Usage data loaded') === true);
    expect(container.textContent).toContain('Loading compute charges');
    expect(chargeRequests).toHaveLength(1);
    expect(chargeRequests[0].searchParams.has('batch')).toBe(false);
    expect(JSON.parse(chargeRequests[0].searchParams.get('input') ?? '{}')).toEqual({
      ...(scope.organizationId ? { organizationId: scope.organizationId } : {}),
      view: scope.view,
      ...dateRange,
      groupBy: 'day',
      page: 0,
    });
    expect(usageRequests).toHaveLength(1);
    expect(usageRequests[0].pathname).toBe('/api/trpc/usageAnalytics.getCoverage');
    expect(usageRequests[0].searchParams.get('batch')).toBe('1');

    if (!finishCharges) throw new Error('Charges request did not start');
    await act(async () => {
      finishCharges?.(
        Response.json(
          {
            error: {
              message: 'unavailable',
              code: -32603,
              data: { code: 'INTERNAL_SERVER_ERROR' },
            },
          },
          { status: 500 }
        )
      );
    });
    await waitFor(() => container.textContent?.includes('Compute charges could not load') === true);
    expect(container.textContent).toContain('Usage data loaded');

    const retry = Array.from(container.querySelectorAll('button')).find(
      button => button.textContent === 'Retry'
    );
    if (!retry) throw new Error('Retry button missing');
    act(() => retry.click());
    await waitFor(
      () => container.textContent?.includes('No compute charges in this period') === true
    );
    expect(container.textContent).toContain('Usage data loaded');
    expect(chargeRequests).toHaveLength(2);
    expect(chargeRequests[1].searchParams.has('batch')).toBe(false);
    expect(chargeRequests[1].searchParams.get('input')).toBe(
      chargeRequests[0].searchParams.get('input')
    );
  });
});
