import { createRequire } from 'node:module';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { OrgKiloPassGroup } from './OrgKiloPassGroup';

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

type Summary = {
  commercialState: 'active' | 'ended' | 'not_enrolled';
  agreement: typeof agreement | null;
  processingCondition: null;
};

type EligibleSeatPurchase = { paidSeatCount: number } | null;

const agreement = {
  tier: 'tier_19',
  terms: {
    tier: 'tier_19',
    tierName: 'Starter',
    pricePerPassUsd: 19,
    baseCreditsPerPassUsd: 19,
    bonusCreditsPerPassUsd: 4,
    unlockSpendPerPassUsd: 19,
    bonusMode: 'after_base',
  },
  paidSeatCount: 6,
  cadence: 'monthly',
  paidThrough: '2026-08-27T00:00:00.000Z',
};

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

function failure<T>(message: string, data?: T): QueryResult<T> {
  return {
    data,
    isPending: false,
    isFetched: true,
    isFetching: false,
    isSuccess: false,
    isError: true,
    error: new Error(message),
    refetch: jest.fn(),
  };
}

function pending<T>(data?: T): QueryResult<T> {
  return {
    data,
    isPending: true,
    isFetched: false,
    isFetching: true,
    isSuccess: false,
    isError: false,
    error: null,
    refetch: jest.fn(),
  };
}

function fetching<T>(data: T): QueryResult<T> {
  return { ...success(data), isFetching: true };
}

let mockSummaryQuery: QueryResult<Summary>;
let mockSeatQuery: QueryResult<EligibleSeatPurchase>;
let mockQueryEnabled: { summary: boolean | undefined; seats: boolean | undefined };

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      kiloPass: {
        summary: {
          queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
            fixture: 'summary',
            enabled: options?.enabled,
          }),
        },
        eligibleSeatPurchase: {
          queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
            fixture: 'seats',
            enabled: options?.enabled,
          }),
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: ({ fixture, enabled }: { fixture: string; enabled?: boolean }) => {
    if (fixture === 'summary') {
      mockQueryEnabled.summary = enabled;
      return mockSummaryQuery;
    }
    mockQueryEnabled.seats = enabled;
    return mockSeatQuery;
  },
}));

const previousReact = Reflect.get(globalThis, 'React');
beforeAll(() => Object.assign(globalThis, { React }));
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  mockQueryEnabled = { summary: undefined, seats: undefined };
  mockSummaryQuery = success({
    commercialState: 'not_enrolled',
    agreement: null,
    processingCondition: null,
  });
  mockSeatQuery = success({ paidSeatCount: 8 });
});

function render(showTerminal = false, organizationId = 'org-1'): string {
  return renderToStaticMarkup(
    React.createElement(OrgKiloPassGroup, { organizationId, showTerminal, unframed: true })
  );
}

function actionButton(html: string, label: string): string {
  const labelIndex = html.indexOf(label);
  expect(labelIndex).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<button', labelIndex);
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('>', start));
}

describe('OrgKiloPassGroup', () => {
  test.each([
    ['failure', () => failure<EligibleSeatPurchase>('Seat lookup failed')],
    ['loading', () => pending<EligibleSeatPurchase>()],
    ['fetching', () => fetching<EligibleSeatPurchase>({ paidSeatCount: 8 })],
  ])('renders an active agreement while the seat query is in %s', (_state, seatQuery) => {
    mockSummaryQuery = success({ commercialState: 'active', agreement, processingCondition: null });
    mockSeatQuery = seatQuery();

    const html = render();

    expect(html).toContain('Starter add-on · 6 paid seats covered');
    expect(html).toContain('href="/organizations/org-1/subscriptions/kilo-pass"');
    expect(html).not.toContain('Unable to load');
    expect(html).not.toContain('Seat lookup failed');
  });

  test.each([
    ['failure', () => failure<EligibleSeatPurchase>('Seat lookup failed')],
    ['loading', () => pending<EligibleSeatPurchase>()],
    ['fetching', () => fetching<EligibleSeatPurchase>({ paidSeatCount: 8 })],
  ])('renders an ended agreement while the seat query is in %s', (_state, seatQuery) => {
    mockSummaryQuery = success({ commercialState: 'ended', agreement, processingCondition: null });
    mockSeatQuery = seatQuery();

    const html = render(true);

    expect(html).toContain('Starter add-on · 6 paid seats covered');
    expect(html).toContain('href="/organizations/org-1/subscriptions/kilo-pass"');
    expect(html).not.toContain('Unable to load');
    expect(html).not.toContain('Seat lookup failed');
  });

  test.each([
    ['inactive', () => success<EligibleSeatPurchase>(null)],
    [
      'failed with stale active data',
      () => failure<EligibleSeatPurchase>('Seat lookup failed', { paidSeatCount: 8 }),
    ],
  ])('disables the available action when seat status is %s', (_state, seatQuery) => {
    mockSeatQuery = seatQuery();

    const html = render();

    expect(actionButton(html, 'Add Kilo Pass')).toContain('disabled=""');
    expect(html).not.toContain('href="/organizations/org-1/subscriptions/kilo-pass/setup"');
    expect(html).not.toContain('Unable to load');
  });

  test('shows loading while seat status is initially pending', () => {
    mockSeatQuery = pending<EligibleSeatPurchase>();

    const html = render();

    expect(html).toContain('animate-pulse');
    expect(html).not.toContain('Add Kilo Pass');
    expect(html).not.toContain('href="/organizations/org-1/subscriptions/kilo-pass/setup"');
  });

  test.each([
    ['active', { paidSeatCount: 8 }],
    ['inactive', null],
  ] as const)('keeps the card visible while refreshing cached %s seats', (_status, purchase) => {
    mockSeatQuery = fetching(purchase);

    const html = render();

    expect(html).not.toContain('animate-pulse');
    expect(html).toContain('Add Kilo Pass');
    if (purchase) {
      expect(actionButton(html, 'Add Kilo Pass')).not.toContain('disabled=""');
      expect(html).toContain('href="/organizations/org-1/subscriptions/kilo-pass/setup"');
    } else {
      expect(actionButton(html, 'Add Kilo Pass')).toContain('disabled=""');
      expect(html).toContain('Subscribe to seats first');
    }
  });

  test('keeps a failed seat check visible while retrying with stale active data', () => {
    mockSeatQuery = {
      ...failure<EligibleSeatPurchase>('Seat lookup failed', { paidSeatCount: 8 }),
      isFetching: true,
    };

    const html = render();

    expect(html).not.toContain('animate-pulse');
    expect(html).toContain('Checking your seat subscription');
    expect(actionButton(html, 'Retry seat status')).toContain('disabled=""');
    expect(actionButton(html, 'Add Kilo Pass')).toContain('disabled=""');
    expect(html).not.toContain('href="/organizations/org-1/subscriptions/kilo-pass/setup"');
  });

  test.each([
    ['no cached data', undefined],
    ['cached active data', { paidSeatCount: 8 }],
    ['cached inactive data', null],
  ] satisfies Array<[string, EligibleSeatPurchase | undefined]>)(
    'offers retry without asserting seats are missing on failure with %s',
    (_state, cachedData) => {
      mockSeatQuery = failure('Seat lookup failed', cachedData);

      const html = render();

      expect(html).toContain('Unable to verify your seat subscription');
      expect(html).toContain('Retry');
      expect(html).toContain('Monthly Credits for each paid seat');
      expect(html).not.toContain('Subscribe to seats first');
      expect(html).not.toContain('Monthly Credits for all 8 paid seats');
      expect(actionButton(html, 'Add Kilo Pass')).toContain('disabled=""');
    }
  );

  test('retries the seat lookup and enables the action after recovery', async () => {
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = {
      window,
      self: window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    try {
      Object.assign(globalThis, globals);
      const container = document.getElementById('root');
      if (!container) throw new Error('Test root missing');
      const root = createRoot(container);
      try {
        mockSeatQuery = failure('Seat lookup failed');
        const refetch = mockSeatQuery.refetch;
        const element = React.createElement(OrgKiloPassGroup, {
          organizationId: 'org-1',
          unframed: true,
        });
        act(() => root.render(element));
        const retry = [...container.querySelectorAll('button')].find(button =>
          button.textContent?.includes('Retry seat status')
        );
        expect(retry).toBeDefined();
        act(() => {
          retry?.dispatchEvent(new window.Event('click', { bubbles: true }));
        });
        expect(refetch).toHaveBeenCalledTimes(1);
        expect(mockSummaryQuery.refetch).not.toHaveBeenCalled();
        expect(mockQueryEnabled.seats).toBe(true);

        mockSeatQuery = { ...pending<EligibleSeatPurchase>(), isFetched: true };
        act(() => root.render(React.cloneElement(element)));
        expect(retry?.isConnected).toBe(true);
        expect(retry?.hasAttribute('disabled')).toBe(true);
        expect(container.textContent).toContain('Checking your seat subscription');
        const addPass = [...container.querySelectorAll('button')].find(button =>
          button.textContent?.includes('Add Kilo Pass')
        );
        expect(addPass?.hasAttribute('disabled')).toBe(true);

        mockSeatQuery = success({ paidSeatCount: 8 });
        act(() => root.render(React.cloneElement(element)));
        expect(container.innerHTML).toContain(
          'href="/organizations/org-1/subscriptions/kilo-pass/setup"'
        );
      } finally {
        act(() => root.unmount());
      }
    } finally {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    }
  });

  test('enables the available action when an active seat purchase is confirmed', () => {
    const html = render();

    expect(actionButton(html, 'Add Kilo Pass')).not.toContain('disabled=""');
    expect(html).toContain('href="/organizations/org-1/subscriptions/kilo-pass/setup"');
  });

  test.each([
    ['seat lookup fails', () => failure<EligibleSeatPurchase>('Seat lookup failed')],
    ['seat purchase is inactive', () => success<EligibleSeatPurchase>(null)],
  ])(
    'preserves ended agreement details without promising a restart when %s',
    (_state, seatQuery) => {
      mockSummaryQuery = success({
        commercialState: 'ended',
        agreement,
        processingCondition: null,
      });
      mockSeatQuery = seatQuery();

      const html = render();

      expect(html).toContain('Your previous Kilo Pass for Organizations ended');
      expect(html).not.toContain('Monthly Credits can restart right away');
      expect(actionButton(html, 'Add Kilo Pass again')).toContain('disabled=""');
      expect(html).not.toContain('href="/organizations/org-1/subscriptions/kilo-pass/setup"');
    }
  );

  test('enables restart for an ended agreement when an active seat purchase is confirmed', () => {
    mockSummaryQuery = success({ commercialState: 'ended', agreement, processingCondition: null });

    const html = render();

    expect(html).toContain('Monthly Credits can restart right away');
    expect(html).toContain('Monthly Credits for all 8 paid seats');
    expect(actionButton(html, 'Add Kilo Pass again')).not.toContain('disabled=""');
    expect(html).toContain('href="/organizations/org-1/subscriptions/kilo-pass/setup"');
  });

  test('surfaces the summary error while the seat check is pending', () => {
    mockSummaryQuery = failure('Summary lookup failed');
    mockSeatQuery = pending();

    const html = render();

    expect(html).toContain('Unable to load kilo pass for organizations');
    expect(html).toContain('Summary lookup failed');
    expect(html).toContain('Retry');
    expect(html).not.toContain('animate-pulse');
    expect(html).not.toContain('Add Kilo Pass');
  });

  test('shows loading while the summary is pending', () => {
    mockSummaryQuery = pending();

    const html = render();

    expect(html).toContain('animate-pulse');
    expect(html).not.toContain('Add Kilo Pass');
    expect(html).not.toContain('Unable to load');
  });

  test('starts summary and eligible seat purchase lookups in the same initial wave', () => {
    mockSummaryQuery = pending();
    mockSeatQuery = pending();

    render();

    expect(mockQueryEnabled).toEqual({ summary: true, seats: true });
  });

  test.each([
    ['active', { commercialState: 'active' as const, agreement, processingCondition: null }, false],
    [
      'ended with terminal shown',
      { commercialState: 'ended' as const, agreement, processingCondition: null },
      true,
    ],
  ])(
    'disables the seat lookup once a visible agreement is loaded (%s)',
    (_state, summary, showTerminal) => {
      mockSummaryQuery = success(summary);
      mockSeatQuery = pending();

      const html = render(showTerminal);

      expect(mockQueryEnabled.seats).toBe(false);
      expect(html).toContain('Starter add-on · 6 paid seats covered');
      expect(html).not.toContain('animate-pulse');
    }
  );

  test.each([
    [
      'not enrolled',
      { commercialState: 'not_enrolled' as const, agreement: null, processingCondition: null },
    ],
    [
      'ended without terminal',
      { commercialState: 'ended' as const, agreement, processingCondition: null },
    ],
  ])(
    'keeps the seat lookup enabled when summary has no visible agreement (%s)',
    (_state, summary) => {
      mockSummaryQuery = success(summary);
      mockSeatQuery = pending();

      render();

      expect(mockQueryEnabled.seats).toBe(true);
    }
  );

  test('disables the seat lookup and surfaces the summary error immediately', () => {
    mockSummaryQuery = failure('Summary lookup failed');
    mockSeatQuery = pending();

    const html = render();

    expect(mockQueryEnabled.seats).toBe(false);
    expect(html).toContain('Unable to load kilo pass for organizations');
    expect(html).toContain('Summary lookup failed');
    expect(html).not.toContain('animate-pulse');
  });

  test('disables both queries when organizationId is empty', () => {
    mockSummaryQuery = pending();
    mockSeatQuery = pending();

    render(false, '');

    expect(mockQueryEnabled).toEqual({ summary: false, seats: false });
  });

  test('pins @stripe/stripe-js to the installed 10.5.0 release', () => {
    const requireFromHere = createRequire(__filename);
    const manifest = requireFromHere('../../../../package.json') as {
      dependencies: Record<string, string>;
    };
    const stripeManifest = requireFromHere('@stripe/stripe-js/package.json') as {
      version: string;
    };

    expect(manifest.dependencies['@stripe/stripe-js']).toBe('10.5.0');
    expect(stripeManifest.version).toBe('10.5.0');
  });
});
