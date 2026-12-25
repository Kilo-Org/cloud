import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { KiloPassGroup } from './KiloPassGroup';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryResult<T> = {
  data: T | undefined;
  isPending: boolean;
  isFetched: boolean;
  isFetching: boolean;
  isSuccess: boolean;
  isError: boolean;
  error: Error | null;
  refetch: jest.Mock;
};

type QueryOptions = {
  fixture: string;
  enabled?: boolean;
};

let mockStateQuery: QueryResult<unknown>;
let mockUsageQuery: QueryResult<unknown>;
const mockQueryOptions: QueryOptions[] = [];
let mockSubscribeCardProps: {
  recommendedTier: string | null;
  onSelectTier: (tier: string) => void;
} | null;
let mockCheckout: { mutate: jest.Mock; mutateAsync: jest.Mock };

function success<T>(data: T): QueryResult<T> {
  return {
    data,
    isPending: false,
    isFetched: true,
    isFetching: false,
    isSuccess: true,
    isError: false,
    error: null,
    refetch: jest.fn(),
  };
}

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getState: { queryOptions: () => ({ fixture: 'state' }) },
      getAverageMonthlyUsageLast3Months: {
        queryOptions: () => ({ fixture: 'usage' }),
      },
      createCheckoutSession: {
        mutationOptions: () => ({ mutationFn: jest.fn() }),
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    mockQueryOptions.push(options);
    if (options.fixture === 'state') {
      return mockStateQuery;
    }
    return options.enabled
      ? mockUsageQuery
      : {
          ...mockUsageQuery,
          data: undefined,
          isPending: true,
          isFetched: false,
          isSuccess: false,
        };
  },
  useMutation: () => mockCheckout,
}));

jest.mock('@/components/icons/KiloPassIcon', () => ({ KiloPassIcon: () => null }));
jest.mock('@/components/referrals/KiloPassReferralButton', () => ({
  KiloPassReferralButton: () => null,
}));
jest.mock('@/components/profile/kilo-pass/KiloPassSubscribeCard', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    KiloPassSubscribeCard: (props: {
      recommendedTier: string | null;
      onSelectTier: (tier: string) => void;
    }) => {
      mockSubscribeCardProps = {
        recommendedTier: props.recommendedTier,
        onSelectTier: props.onSelectTier,
      };
      return ActualReact.createElement('div', { 'data-testid': 'subscribe-card' });
    },
  };
});
jest.mock('@/components/subscriptions/SubscriptionGroup', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    SubscriptionGroup: ({ children }: { children?: React.ReactNode }) =>
      ActualReact.createElement('div', null, children),
  };
});
jest.mock('@/components/subscriptions/SubscriptionCard', () => ({
  SubscriptionCard: () => null,
}));

function usageOptions(): QueryOptions {
  const options = mockQueryOptions.filter(option => option.fixture === 'usage');
  expect(options.length).toBeGreaterThan(0);
  return options[options.length - 1];
}

beforeEach(() => {
  mockStateQuery = success({ subscription: null, isEligibleForFirstMonthPromo: false });
  mockUsageQuery = success({ averageMonthlyUsageUsd: 40 });
  mockQueryOptions.length = 0;
  mockSubscribeCardProps = null;
  mockCheckout = {
    mutate: jest.fn(),
    mutateAsync: jest.fn(() => Promise.reject(new Error('checkout failed'))),
  };
});

describe('KiloPassGroup', () => {
  it('keeps the usage rollup query disabled on initial mount without a subscription', () => {
    renderToStaticMarkup(createElement(KiloPassGroup, { showTerminal: false }));

    expect(usageOptions().enabled).toBe(false);
    expect(mockSubscribeCardProps?.recommendedTier).toBeNull();
  });

  it('enables the usage rollup only after the user requests a recommendation', () => {
    const { container, root, cleanup } = renderInteractive();
    try {
      expect(usageOptions().enabled).toBe(false);
      expect(mockSubscribeCardProps?.recommendedTier).toBeNull();

      const button = container.querySelector('button');
      expect(button?.textContent).toContain('Recommend a tier');

      act(() => {
        button?.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
      });

      expect(usageOptions().enabled).toBe(true);
      expect(mockSubscribeCardProps?.recommendedTier).toBe('tier_49');
    } finally {
      cleanup(root);
    }
  });

  it('surfaces a usage rollup error and keeps a retry affordance', () => {
    const refetch = jest.fn(() => {
      mockUsageQuery = success({ averageMonthlyUsageUsd: 40 });
      return Promise.resolve();
    });
    mockUsageQuery = {
      ...success(undefined),
      isSuccess: false,
      isError: true,
      error: new Error('Three months of usage history are temporarily unavailable'),
      refetch,
    };

    const { container, root, cleanup } = renderInteractive();
    try {
      act(() => {
        container
          .querySelector('button')
          ?.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
      });

      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'Three months of usage history are temporarily unavailable'
      );
      const retry = Array.from(container.querySelectorAll('button')).find(button =>
        button.textContent?.includes('Retry')
      );
      expect(retry).toBeDefined();

      act(() => {
        retry?.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
      });
      expect(refetch).toHaveBeenCalledTimes(1);

      act(() => {
        root.render(createElement(KiloPassGroup, { showTerminal: false }));
      });
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(mockSubscribeCardProps?.recommendedTier).toBe('tier_49');
    } finally {
      cleanup(root);
    }
  });

  it('starts checkout through mutate so a failed request does not leave an unhandled rejection', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const { root, cleanup } = renderInteractive();
      try {
        expect(mockSubscribeCardProps).not.toBeNull();
        act(() => {
          mockSubscribeCardProps?.onSelectTier('tier_19');
        });
        await new Promise(resolve => setImmediate(resolve));

        expect(mockCheckout.mutate).toHaveBeenCalledWith({
          tier: 'tier_19',
          cadence: 'monthly',
        });
        expect(mockCheckout.mutateAsync).not.toHaveBeenCalled();
        expect(unhandledRejections).toEqual([]);
      } finally {
        cleanup(root);
      }
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('keeps the usage rollup disabled when a Kilo Pass subscription is already displayed', () => {
    mockStateQuery = success({
      subscription: {
        status: 'active',
        tier: 'tier_19',
        cadence: 'monthly',
        cancelAtPeriodEnd: false,
        nextBillingAt: null,
        resumesAt: null,
        paymentProvider: 'stripe',
      },
      isEligibleForFirstMonthPromo: false,
    });

    const html = renderToStaticMarkup(createElement(KiloPassGroup, { showTerminal: false }));

    expect(usageOptions().enabled).toBe(false);
    expect(html).not.toContain('Recommend a tier');
  });
});

type LinkedomParseHtml = (html: string) => {
  document: Document;
  window: typeof globalThis & { Event: typeof Event };
};

function installDom() {
  const fromHere = createRequire(__filename);
  const fromNext = createRequire(fromHere.resolve('next/package.json'));
  const { parseHTML } = fromNext('linkedom') as { parseHTML: LinkedomParseHtml };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'self',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, Object.getOwnPropertyDescriptor(globals, name));
  }
  const ActualReact = jest.requireActual('react') as typeof React;
  const replacements = {
    React: ActualReact,
    window,
    document,
    self: window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    Object.defineProperty(globals, name, { value, configurable: true, writable: true });
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globals, name, descriptor);
        else Reflect.deleteProperty(globals, name);
      }
    },
  };
}

function renderInteractive() {
  const dom = installDom();
  const root = createRoot(dom.container);
  act(() => {
    root.render(createElement(KiloPassGroup, { showTerminal: false }));
  });
  return {
    container: dom.container,
    root,
    cleanup: (rootToUnmount: Root) => {
      act(() => rootToUnmount.unmount());
      dom.cleanup();
    },
  };
}
