import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
jest.mock('@/components/ui/dialog', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const Dialog = ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
    open ? mockReact.createElement(mockReact.Fragment, null, children) : null;
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  const DialogTitle = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('h2', null, children);
  return {
    Dialog,
    DialogContent: PassThrough,
    DialogFooter: PassThrough,
    DialogHeader: PassThrough,
    DialogTitle,
  };
});

import {
  SeatsDetail,
  ScheduledSeatCountNotice,
  SeatCountChangeMessage,
  SeatUpdateActions,
} from './SeatsDetail';
import { getScheduledSeatDecrease } from './scheduled-seat-decrease';

type QueryOptionsInput = {
  trpc?: { context?: { skipBatch?: boolean } };
  enabled?: boolean;
};

type CursorPaginationOptions = {
  fetchMore: (cursor: string) => Promise<unknown>;
};

const mockUseQuery = jest.fn();
const mockGetSubscriptionQueryOptions = jest.fn((input: unknown, options?: QueryOptionsInput) => ({
  queryKey: ['subscription', input],
  ...options,
}));
const mockGetBillingHistoryQueryOptions = jest.fn(
  (input: unknown, options?: QueryOptionsInput) => ({
    queryKey: ['billing', input],
    ...options,
  })
);
const mockGetKiloPassSummaryQueryOptions = jest.fn(
  (input: unknown, options?: QueryOptionsInput) => ({
    queryKey: ['kiloPass', input],
    ...options,
  })
);
const mockFetchMoreBilling = jest.fn(async () => ({
  entries: [],
  cursor: null,
  hasMore: false,
}));
const mockOpenBillingPortal = jest.fn();
let mockIsOpeningPortal = false;
let mockCursorPaginationOptions: CursorPaginationOptions | undefined;
let mockBillingState: {
  data: undefined;
  isLoading: boolean;
  isPending: boolean;
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      subscription: {
        get: { queryOptions: mockGetSubscriptionQueryOptions, queryKey: () => [] },
        getBillingHistory: {
          queryOptions: mockGetBillingHistoryQueryOptions,
          queryKey: () => [],
        },
        getCustomerPortalUrl: { mutate: jest.fn() },
        cancel: { mutate: jest.fn() },
        cancelBillingCycleChange: { mutate: jest.fn() },
        stopCancellation: { mutate: jest.fn() },
        updateSeats: { mutate: jest.fn() },
        changeBillingCycle: { mutate: jest.fn() },
      },
      kiloPass: {
        summary: { queryOptions: mockGetKiloPassSummaryQueryOptions },
        pathKey: () => [],
      },
    },
  }),
  useRawTRPCClient: () => ({
    organizations: {
      subscription: {
        getBillingHistory: { query: mockFetchMoreBilling },
      },
    },
  }),
}));

jest.mock('@/components/subscriptions/useCursorPagination', () => ({
  useCursorPagination: (options: CursorPaginationOptions) => {
    mockCursorPaginationOptions = options;
    return { entries: [], hasMore: false, isLoadingMore: false, loadMore: jest.fn() };
  },
}));

jest.mock('@/components/subscriptions/useOpenBillingPortal', () => ({
  useOpenBillingPortal: () => ({
    openBillingPortal: mockOpenBillingPortal,
    isOpeningPortal: mockIsOpeningPortal,
  }),
}));

jest.mock('@/components/subscriptions/BillingHistoryTable', () => ({
  BillingHistoryTable: () => null,
}));

jest.mock('@/components/subscriptions/DetailPageHeader', () => ({
  DetailPageHeader: () => null,
}));

jest.mock('@/components/payment/CreditExpiryNotice', () => ({
  CreditExpiryNotice: () => null,
  usePaidCreditPolicyReady: () => true,
}));

jest.mock('@/components/ui/confirm', () => ({
  useConfirm: () => jest.fn(),
}));

const mockUseOrganizationWithMembers = jest.fn((..._args: unknown[]) => {
  throw new Error('useOrganizationWithMembers must not be called');
});

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));

function makeSubscriptionData() {
  return {
    subscription: {
      status: 'active',
      items: { data: [] },
      schedule: null,
      cancel_at: null as number | null,
      cancel_at_period_end: false,
    },
    totalSeats: 5,
    seatsUsed: 2,
    paidSeatItemId: null,
    nextSeatCount: null,
    nextSeatCountEffectiveAt: null,
  };
}

let subscriptionData = makeSubscriptionData();

describe('SeatsDetail', () => {
  beforeEach(() => {
    mockUseQuery.mockReset();
    mockGetSubscriptionQueryOptions.mockClear();
    mockGetBillingHistoryQueryOptions.mockClear();
    mockGetKiloPassSummaryQueryOptions.mockClear();
    mockFetchMoreBilling.mockClear();
    mockOpenBillingPortal.mockClear();
    mockIsOpeningPortal = false;
    mockCursorPaginationOptions = undefined;
    mockBillingState = { data: undefined, isLoading: true, isPending: true };
    subscriptionData = makeSubscriptionData();

    mockUseQuery.mockImplementation((options?: { queryKey?: unknown[] }) => {
      const key = options?.queryKey?.[0];
      if (key === 'subscription') {
        return { data: subscriptionData, isLoading: false };
      }
      if (key === 'billing') {
        return mockBillingState;
      }
      return { data: undefined, isLoading: false };
    });
  });

  function render(props: Partial<React.ComponentProps<typeof SeatsDetail>> = {}) {
    return renderToStaticMarkup(
      React.createElement(SeatsDetail, { organizationId: 'org-1', ...props })
    );
  }

  test('queries billing history unbatched while subscription details stay batched', () => {
    render();

    expect(mockGetBillingHistoryQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org-1' },
      { enabled: true, trpc: { context: { skipBatch: true } } }
    );
    expect(mockGetSubscriptionQueryOptions).toHaveBeenCalledWith(
      { organizationId: 'org-1' },
      { enabled: true }
    );
  });

  test('renders primary seat details while billing history is still loading', () => {
    const html = render();

    expect(html).toContain('Subscription details');
    expect(html).not.toContain('Loading subscription...');
  });

  test('renders organization name and plan from props without loading organization members', () => {
    const html = render({ organizationName: 'Acme', organizationPlan: 'enterprise' });

    expect(html).toContain('<div class="font-medium break-all">Acme</div>');
    expect(html).toContain('<div class="font-medium break-all">Enterprise</div>');
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
  });

  test('defaults organization name and plan when props are omitted', () => {
    const html = render();

    expect(html).toContain('<div class="font-medium break-all">Organization</div>');
    expect(html).toContain('<div class="font-medium break-all">Teams</div>');
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();
  });

  test('disables the payment method button and shows progress while opening the portal', () => {
    mockIsOpeningPortal = true;

    const html = render();

    expect(html).toContain('Opening...');
    expect(html).not.toContain('Manage Payment Method');
    expect(html).toMatch(/<button[^>]*disabled=""/);
  });

  function buttonTagFor(html: string, text: string) {
    const index = html.indexOf(text);
    const start = html.lastIndexOf('<button', index);
    return html.slice(start, html.indexOf('>', start) + 1);
  }

  test('does not show a cycle change banner for a released schedule', () => {
    subscriptionData.subscription.schedule = {
      status: 'released',
      phases: [{ items: [{ price: 'price_old' }] }, { items: [{ price: 'price_new' }] }],
    } as never;

    const html = render();

    expect(html).not.toContain('Scheduled billing cycle change');
    expect(buttonTagFor(html, 'Change Billing Cycle')).not.toContain('disabled=""');
  });

  test('disables cycle changes without a banner for an active non-cycle-change schedule', () => {
    subscriptionData.subscription.items = {
      data: [
        {
          id: 'si_seat',
          price: { id: 'price_month', unit_amount: 1000, recurring: { interval: 'month' } },
          quantity: 5,
        },
      ],
    } as never;
    subscriptionData.subscription.schedule = {
      status: 'active',
      phases: [{ items: [{ price: 'price_month' }] }, { items: [{ price: 'price_month' }] }],
    } as never;

    const html = render();

    expect(html).not.toContain('Scheduled billing cycle change');
    expect(buttonTagFor(html, 'Change Billing Cycle')).toContain('disabled=""');
  });

  test('shows the pending cycle change banner for an active price-changing schedule', () => {
    subscriptionData.subscription.items = {
      data: [
        {
          id: 'si_seat',
          price: { id: 'price_month', unit_amount: 1000, recurring: { interval: 'month' } },
          quantity: 5,
        },
      ],
    } as never;
    subscriptionData.subscription.schedule = {
      status: 'active',
      phases: [
        { items: [{ price: 'price_month' }] },
        { items: [{ price: 'price_year' }], start_date: 1699963200 },
      ],
    } as never;

    const html = render();

    expect(html).toContain('Scheduled billing cycle change');
    expect(html).toContain('Switching to Annual billing on November 14, 2023');
    expect(buttonTagFor(html, 'Change Billing Cycle')).toContain('disabled=""');
  });

  test('treats a cancel_at-only subscription as canceling at period end', () => {
    subscriptionData.subscription.cancel_at = 1700000000;
    subscriptionData.subscription.cancel_at_period_end = false;

    const html = render();

    expect(html).toContain('Resume Subscription');
    expect(html).not.toContain('Cancel Subscription');
    expect(buttonTagFor(html, 'Change Billing Cycle')).toContain('disabled=""');
  });

  test('loads additional billing history pages unbatched', async () => {
    render();

    await mockCursorPaginationOptions?.fetchMore('cursor-1');

    expect(mockFetchMoreBilling).toHaveBeenCalledWith(
      { organizationId: 'org-1', cursor: 'cursor-1' },
      { context: { skipBatch: true } }
    );
  });
});

describe('SeatCountChangeMessage', () => {
  function render(currentSeats: number, newSeats: number, hasKiloPass = false) {
    return renderToStaticMarkup(
      React.createElement(SeatCountChangeMessage, { currentSeats, newSeats, hasKiloPass })
    );
  }

  test('explains that added seats also add Kilo Pass subscriptions', () => {
    const html = render(6, 10, true);

    expect(html).toContain('Adding 4 seats');
    expect(html).toContain('also adds 4 Kilo Pass subscriptions');
    expect(html).toContain('increases Kilo Pass billing');
  });

  test('explains that removed seats also remove Kilo Pass subscriptions', () => {
    const html = render(10, 9, true);

    expect(html).toContain('Removing 1 seat');
    expect(html).toContain('also removes 1 Kilo Pass subscription at the next renewal');
  });

  test('does not mention Kilo Pass without a covered agreement', () => {
    const html = render(6, 10);

    expect(html).toContain('Adding 4 seats');
    expect(html).not.toContain('Kilo Pass');
  });
});

describe('SeatUpdateActions', () => {
  test('disables actions and announces progress while seats are updating', () => {
    const html = renderToStaticMarkup(
      React.createElement(SeatUpdateActions, {
        isUpdating: true,
        onCancel: () => undefined,
        onSave: () => undefined,
      })
    );

    expect(html).toContain('Updating seats');
    expect(html).toContain('aria-busy="true"');
    expect(html.match(/disabled=""/g)).toHaveLength(2);
    expect(html).toContain('animate-spin');
  });
});

describe('ScheduledSeatCountNotice', () => {
  test('projects a scheduled decrease from the provider quantity', () => {
    expect(
      getScheduledSeatDecrease({
        currentSeatCount: 25,
        providerSeatCount: 10,
        currentPeriodEnd: 1_787_788_800,
      })
    ).toEqual({
      nextSeatCount: 10,
      nextSeatCountEffectiveAt: '2026-08-27T00:00:00.000Z',
    });
  });

  test('shows the next-cycle seat count and effective date', () => {
    const html = renderToStaticMarkup(
      React.createElement(ScheduledSeatCountNotice, {
        currentSeatCount: 25,
        nextSeatCount: 10,
        effectiveAt: '2026-08-27T00:00:00.000Z',
      })
    );

    expect(html).toContain('Seat count scheduled to decrease');
    expect(html).toContain('change from 25 to 10');
    expect(html).toContain('Aug 27, 2026');
    expect(html).toContain('continue using all 25 seats until then');
  });
});

describe('SeatsDetail seat count dialog accessibility', () => {
  test('labels the seat count input in the change-seat-count dialog', async () => {
    const requireHere = createRequire(__filename);
    const requireNext = createRequire(requireHere.resolve('next/package.json'));
    const { parseHTML } = requireNext('linkedom') as {
      parseHTML: (html: string) => { window: Record<string, any>; document: Document };
    };
    const { window, document } = parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const globals: Record<string, unknown> = {
      window,
      document,
      React,
      HTMLElement: window.HTMLElement,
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
    try {
      const { createRoot } = await import('react-dom/client');
      const { act } = await import('react');
      const container = document.getElementById('root');
      if (!container) throw new Error('Missing root');
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(React.createElement(SeatsDetail, { organizationId: 'org-1' }));
        });
        const trigger = Array.from(container.querySelectorAll('button')).find(button =>
          button.textContent?.includes('Change Seat Count')
        );
        expect(trigger).toBeDefined();
        await act(async () => {
          trigger!.dispatchEvent(new window.Event('click', { bubbles: true }));
        });
        const input = container.querySelector('input[aria-label="Seat count"]');
        expect(input).not.toBeNull();
        expect(input?.getAttribute('inputmode') ?? input?.getAttribute('inputMode')).toBe(
          'numeric'
        );
      } finally {
        await act(async () => root.unmount());
      }
    } finally {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    }
  });
});
