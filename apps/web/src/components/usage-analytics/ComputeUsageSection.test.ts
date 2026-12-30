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

  beforeEach(async () => {
    chargeRequests = [];
    finishCharges = undefined;
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const mockFetch = jest.fn<typeof fetch>(async input => {
      const url = new URL(String(input), 'https://example.test');
      if (url.pathname.endsWith('/computeBilling.charges')) {
        chargeRequests.push(url);
        return new Promise<Response>(resolve => {
          finishCharges = resolve;
        });
      }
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

  it('sends charges unbatched so a slow charges read does not block usage', async () => {
    act(() => {
      root.render(
        createElement(QueryClientProvider, {
          client: queryClient,
          children: createElement(TRPCContext, {
            children: createElement(
              React.Fragment,
              null,
              createElement(ComputeUsageSection, { organizationId: null, view: 'self', dateRange }),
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
    expect(container.textContent).not.toContain('No compute charges');
    expect(container.textContent).toContain('Usage data loaded');
  });

  it('formats charge rows without constructing formatters or calling toLocaleString', async () => {
    const numberFormatSpy = jest.spyOn(Intl, 'NumberFormat');
    const toLocaleStringSpy = jest.spyOn(Number.prototype, 'toLocaleString');
    try {
      act(() => {
        root.render(
          createElement(QueryClientProvider, {
            client: queryClient,
            children: createElement(TRPCContext, {
              children: createElement(ComputeUsageSection, {
                organizationId: null,
                view: 'self',
                dateRange,
              }),
            }),
          })
        );
      });

      await waitFor(() => chargeRequests.length === 1);
      if (!finishCharges) throw new Error('Charges request did not start');
      await act(async () => {
        finishCharges?.(
          Response.json({
            result: {
              data: {
                rows: [
                  {
                    day: '2026-01-02',
                    sessionId: null,
                    memberName: null,
                    memberId: null,
                    skuName: 'Cloud compute',
                    seconds: 1234,
                    rateCentsPerSecond: 0.005,
                    amountMicrodollars: 1500000,
                  },
                  {
                    day: '2026-01-03',
                    sessionId: 'session-1',
                    memberName: null,
                    memberId: null,
                    skuName: 'Cloud compute',
                    seconds: 1000000,
                    rateCentsPerSecond: 0.01,
                    amountMicrodollars: 2500000,
                  },
                ],
                hasMore: false,
                truncated: false,
              },
            },
          })
        );
      });

      await waitFor(() => container.textContent?.includes('1,234 seconds') === true);
      expect(container.textContent).toContain('1,000,000 seconds');
      expect(container.textContent).toContain('~$0.18/hr');
      expect(container.textContent).toContain('~$0.36/hr');
      expect(numberFormatSpy).not.toHaveBeenCalled();
      expect(toLocaleStringSpy).not.toHaveBeenCalled();
    } finally {
      numberFormatSpy.mockRestore();
      toLocaleStringSpy.mockRestore();
    }
  });
});
