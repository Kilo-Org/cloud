import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';

import {
  KiloPassCadence,
  KiloPassIssuanceItemKind,
  KiloPassPaymentProvider,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { KiloPassSubscription } from '@/components/profile/kilo-pass/kiloPassSubscription';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryOptions = {
  fixture: 'state' | 'scheduled' | 'billing' | 'credits';
  enabled?: boolean;
};

let mockStateQuery: { data: unknown; isLoading: boolean };
const mockQueryOptions: QueryOptions[] = [];
const mockCursorPaginationOptions: Array<{ resetKey: unknown }> = [];
let mockDialogCloseAutoFocus: ((event: { preventDefault: () => void }) => void) | undefined;
let mockUtsBrowserStatus: {
  status: 'authenticated' | 'unauthenticated' | 'loading';
  viewerUser?: { id: string } | null;
  viewerSession?: string | null;
  identityReset?: number;
} | null = null;

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const parsed = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    Event: (parsed.window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    document: parsed.document,
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

function mockDetailFocusSubscription(): KiloPassSubscription {
  return subscriptionFixture({
    status: 'active',
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
    paymentProvider: KiloPassPaymentProvider.Stripe,
  });
}

function subscriptionFixture(overrides: Partial<KiloPassSubscription> = {}): KiloPassSubscription {
  return {
    status: 'canceled',
    subscriptionId: '00000000-0000-4000-8000-000000000001',
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
    cancelAtPeriodEnd: false,
    paymentProvider: KiloPassPaymentProvider.Stripe,
    stripeSubscriptionId: 'sub_test',
    startedAt: '2026-01-01T00:00:00Z',
    nextBillingAt: '2026-02-01T00:00:00Z',
    resumesAt: null,
    refillAt: '2026-02-01T00:00:00Z',
    currentStreakMonths: 1,
    isFirstTimeSubscriberEver: false,
    currentPeriodBaseCreditsUsd: 19,
    currentPeriodUsageUsd: 0,
    currentPeriodBonusCreditsUsd: 0,
    currentPeriodBonus: null,
    isBonusUnlocked: false,
    isBonusAvailableToUnlock: false,
    nextBonusCreditsUsd: null,
    ...overrides,
  } as unknown as KiloPassSubscription;
}

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    kiloPass: {
      getState: { queryOptions: () => ({ fixture: 'state' }) },
      getScheduledChange: { queryOptions: () => ({ fixture: 'scheduled' }) },
      getBillingHistory: { queryOptions: () => ({ fixture: 'billing' }) },
      getCreditHistory: { queryOptions: () => ({ fixture: 'credits' }) },
      scheduleChange: { mutationOptions: () => ({}) },
      cancelScheduledChange: { mutate: jest.fn(), mutationOptions: () => ({}) },
      getBillingHistoryQuery: { query: jest.fn() },
    },
  }),
  useRawTRPCClient: () => ({
    kiloPass: {
      getBillingHistory: { query: jest.fn() },
      getCreditHistory: { query: jest.fn() },
      cancelScheduledChange: { mutate: jest.fn() },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    mockQueryOptions.push(options);
    if (options.fixture === 'state') {
      return mockStateQuery;
    }
    return { data: undefined, isLoading: false };
  },
  useMutation: () => ({ isPending: false, mutateAsync: jest.fn() }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

jest.mock('@/components/ui/card', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  const wrap =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      ActualReact.createElement(tag, null, children);
  return {
    Card: wrap('div'),
    CardContent: wrap('div'),
    CardHeader: wrap('div'),
    CardTitle: wrap('div'),
  };
});
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    asChild: _asChild,
    variant: _variant,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    asChild?: boolean;
    variant?: string;
  }) => {
    if (_asChild) return React.createElement(React.Fragment, null, children);
    return React.createElement('button', { type: 'button', ...props }, children);
  },
}));
jest.mock('@/components/ui/dialog', () => {
  const Context = React.createContext(false);
  return {
    Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
      React.createElement(Context.Provider, { value: open }, children),
    DialogContent: ({
      children,
      onCloseAutoFocus,
    }: {
      children?: React.ReactNode;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }) => {
      mockDialogCloseAutoFocus = onCloseAutoFocus;
      return React.useContext(Context)
        ? React.createElement('div', { role: 'dialog' }, children)
        : null;
    },
    DialogDescription: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('p', {}, children),
    DialogFooter: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', {}, children),
    DialogHeader: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('div', {}, children),
    DialogTitle: ({ children }: { children?: React.ReactNode }) =>
      React.createElement('h2', {}, children),
  };
});
jest.mock('sonner', () => ({ toast: jest.fn() }));
jest.mock('@/components/ui/alert', () => ({
  Alert: () => null,
  AlertDescription: () => null,
  AlertTitle: () => null,
}));
jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: () => null,
  AlertDialogAction: () => null,
  AlertDialogCancel: () => null,
  AlertDialogContent: () => null,
  AlertDialogDescription: () => null,
  AlertDialogFooter: () => null,
  AlertDialogHeader: () => null,
  AlertDialogTitle: () => null,
}));
jest.mock('@/components/icons/KiloPassIcon', () => ({ KiloPassIcon: () => null }));
jest.mock('@/components/referrals/KiloPassReferralButton', () => ({
  KiloPassReferralButton: () => null,
}));
jest.mock('@/components/subscriptions/DetailPageHeader', () => ({
  DetailPageHeader: () => null,
}));
jest.mock('@/components/subscriptions/BillingHistoryTable', () => ({
  BillingHistoryTable: () => null,
}));
jest.mock('./CreditHistory', () => ({ CreditHistory: () => null }));
jest.mock('@/components/profile/kilo-pass/useKiloPassSubscriptionInfo', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    KiloPassSubscriptionInfoProvider: ({ children }: { children?: React.ReactNode }) =>
      ActualReact.createElement(ActualReact.Fragment, null, children),
    useKiloPassSubscriptionInfo: () => ({
      subscription: mockDetailFocusSubscription(),
      view: {
        pendingCancellation: null,
        header: { tierLabel: 'Pro', cadenceLabel: 'Monthly' },
        actions: { cancel: null, resume: null, resumePaused: null },
      },
      actions: {
        cancelSubscription: jest.fn(),
        openCustomerPortal: jest.fn(),
        isOpeningCustomerPortal: false,
        resumeCancelledSubscription: jest.fn(),
        resumePausedSubscription: jest.fn(),
        isResumingSubscription: false,
        isCancelingSubscription: false,
      },
    }),
  };
});
jest.mock('@/components/profile/kilo-pass/useKiloPassChurnkeyCancelFlow', () => ({
  useKiloPassChurnkeyCancelFlow: () => ({
    openCancelFlow: jest.fn(),
    isOpeningCancelFlow: false,
  }),
}));
jest.mock('@/components/profile/kilo-pass/kiloPassSubscriptionCache', () => ({
  invalidateKiloPassSubscriptionCache: jest.fn(),
}));
jest.mock('@/components/profile/kilo-pass/KiloPassSubscriptionSettingsUpdatePanel', () => ({
  UpdateFooter: (props: { onScheduleChange?: () => void }) =>
    React.createElement(
      'button',
      { type: 'button', onClick: props.onScheduleChange },
      'Schedule change'
    ),
  UpdatePanel: () => null,
}));
jest.mock('@/components/profile/kilo-pass/KiloPassSubscriptionSettingsMainPanel', () => ({
  MainPanel: () => null,
}));
jest.mock('@/components/profile/kilo-pass/KiloPassBonusRampDialog', () => ({
  KiloPassBonusRampDialog: () => null,
}));
jest.mock('@/components/subscriptions/useCursorPagination', () => ({
  useCursorPagination: (options: { resetKey: unknown }) => {
    mockCursorPaginationOptions.push({ resetKey: options.resetKey });
    return {
      entries: [],
      hasMore: false,
      loadMore: jest.fn(),
      isLoadingMore: false,
    };
  },
}));
jest.mock('@/components/auth/uts-browser-status-context', () => ({
  useUtsBrowserStatus: () => mockUtsBrowserStatus,
}));

type KiloPassDetailProps = { initialPaymentProvider?: KiloPassPaymentProvider };
let KiloPassDetail: (props: KiloPassDetailProps) => React.ReactNode;

beforeAll(async () => {
  KiloPassDetail = (await import('./KiloPassDetail')).KiloPassDetail;
});

function queryOptionsFor(fixture: QueryOptions['fixture']): QueryOptions {
  const matches = mockQueryOptions.filter(options => options.fixture === fixture);
  expect(matches.length).toBeGreaterThan(0);
  return matches[matches.length - 1];
}

function renderResetKey(): unknown {
  mockCursorPaginationOptions.length = 0;
  renderDetail();
  expect(mockCursorPaginationOptions).toHaveLength(2);
  const [billing, credits] = mockCursorPaginationOptions;
  expect(credits?.resetKey).toBe(billing?.resetKey);
  return billing?.resetKey;
}

function renderDetail(initialPaymentProvider?: KiloPassPaymentProvider) {
  return renderToStaticMarkup(
    initialPaymentProvider === undefined
      ? createElement(KiloPassDetail)
      : createElement(KiloPassDetail, { initialPaymentProvider })
  );
}

beforeEach(() => {
  mockQueryOptions.length = 0;
  mockCursorPaginationOptions.length = 0;
  mockUtsBrowserStatus = null;
  mockStateQuery = { data: undefined, isLoading: true };
});

afterEach(() => {
  mockDialogCloseAutoFocus = undefined;
});

describe('KiloPassDetail', () => {
  it.each([
    [KiloPassPaymentProvider.Stripe, true],
    [KiloPassPaymentProvider.AppStore, false],
    [KiloPassPaymentProvider.GooglePlay, false],
  ])(
    'uses initialPaymentProvider=%s while state is loading (billing enabled: %s)',
    (initialPaymentProvider, enabled) => {
      renderDetail(initialPaymentProvider);

      expect(mockQueryOptions.some(options => options.fixture === 'scheduled')).toBe(false);
      expect(queryOptionsFor('billing').enabled).toBe(enabled);
    }
  );

  it('keeps billing query disabled when the provider is omitted while loading', () => {
    renderDetail();

    expect(mockQueryOptions.some(options => options.fixture === 'scheduled')).toBe(false);
    expect(queryOptionsFor('billing').enabled).toBe(false);
  });

  it('lets the resolved subscription take precedence over initialPaymentProvider', () => {
    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({ paymentProvider: KiloPassPaymentProvider.Stripe }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };

    renderDetail(KiloPassPaymentProvider.AppStore);

    expect(mockQueryOptions.some(options => options.fixture === 'scheduled')).toBe(false);
    expect(queryOptionsFor('billing').enabled).toBe(true);
  });

  it('disables stripe-only queries when the resolved subscription is provider-managed', () => {
    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({ paymentProvider: KiloPassPaymentProvider.AppStore }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };

    renderDetail(KiloPassPaymentProvider.Stripe);

    expect(mockQueryOptions.some(options => options.fixture === 'scheduled')).toBe(false);
    expect(queryOptionsFor('billing').enabled).toBe(false);
  });

  it('renders the actual granted amount and label for an issued referral bonus', () => {
    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({
          currentPeriodBonusCreditsUsd: 79.6,
          isBonusUnlocked: true,
          currentPeriodBonus: {
            status: 'issued',
            kind: KiloPassIssuanceItemKind.ReferralBonus,
            actualAmountUsd: 9.5,
            projectedAmountUsd: 79.6,
          },
        }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };

    const markup = renderDetail();

    expect(markup).toContain('Referral bonus');
    expect(markup).toContain('$9.50');
    expect(markup).not.toContain('Free bonus</div>');
    expect(markup).not.toContain('$79.60');
  });

  it('renders the projected amount and Available free bonus label for an available bonus', () => {
    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({
          currentPeriodBonusCreditsUsd: 0.95,
          isBonusAvailableToUnlock: true,
          currentPeriodBonus: {
            status: 'available',
            kind: KiloPassIssuanceItemKind.Bonus,
            actualAmountUsd: null,
            projectedAmountUsd: 0.95,
          },
        }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };

    const markup = renderDetail();

    expect(markup).toContain('Available free bonus');
    expect(markup).toContain('$0.95');
  });

  it('restores focus to the enabled Change Plan opener when the modal closes', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      mockStateQuery = {
        data: {
          subscription: mockDetailFocusSubscription(),
          isEligibleForFirstMonthPromo: false,
        },
        isLoading: false,
      };

      root = createRoot(dom.container);
      act(() => {
        root?.render(createElement(KiloPassDetail));
      });

      const opener = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Change Plan'
      );
      if (!opener) {
        throw new Error('Expected Change Plan button to be rendered');
      }
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });
      act(() => {
        opener.click();
      });
      expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();
      expect(mockDialogCloseAutoFocus).toBeDefined();

      const openerFocusSpy = jest.spyOn(opener, 'focus');
      const preventDefault = jest.fn();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(openerFocusSpy).toHaveBeenCalled();
      expect(opener.disabled).toBe(false);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('moves focus to the detail container when the modal opener becomes disabled on close', () => {
    const dom = installDom();
    let root: Root | undefined;
    try {
      mockStateQuery = {
        data: {
          subscription: mockDetailFocusSubscription(),
          isEligibleForFirstMonthPromo: false,
        },
        isLoading: false,
      };

      root = createRoot(dom.container);
      act(() => {
        root?.render(createElement(KiloPassDetail));
      });

      const opener = [...dom.container.querySelectorAll<HTMLButtonElement>('button')].find(
        button => button.textContent === 'Change Plan'
      );
      if (!opener) {
        throw new Error('Expected Change Plan button to be rendered');
      }
      Object.defineProperty(dom.document, 'activeElement', {
        configurable: true,
        get: () => opener,
      });
      act(() => {
        opener.click();
      });
      expect(dom.container.querySelector('[role="dialog"]')).not.toBeNull();
      expect(mockDialogCloseAutoFocus).toBeDefined();

      const fallback = dom.container.querySelector<HTMLDivElement>('div[tabindex="-1"]');
      if (!fallback) {
        throw new Error('Expected detail root fallback container to be rendered');
      }
      expect(fallback.isConnected).toBe(true);
      expect(fallback.contains(opener)).toBe(true);

      opener.disabled = true;
      const openerFocusSpy = jest.spyOn(opener, 'focus');
      const fallbackFocusSpy = jest.spyOn(fallback, 'focus');
      const preventDefault = jest.fn();
      act(() => {
        mockDialogCloseAutoFocus?.({ preventDefault });
      });

      expect(preventDefault).toHaveBeenCalled();
      expect(openerFocusSpy).not.toHaveBeenCalled();
      expect(fallbackFocusSpy).toHaveBeenCalled();
      expect(fallback.isConnected).toBe(true);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });

  it('changes the pagination reset key when store subscription ids change', () => {
    const baseSubscription = subscriptionFixture({
      paymentProvider: KiloPassPaymentProvider.AppStore,
      stripeSubscriptionId: null,
    });
    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({
          ...baseSubscription,
          subscriptionId: '00000000-0000-4000-8000-000000000001',
        }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };
    const first = renderResetKey();

    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({
          ...baseSubscription,
          subscriptionId: '00000000-0000-4000-8000-000000000002',
        }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };
    const second = renderResetKey();

    expect(second).not.toBe(first);
  });

  it('keys pagination on viewer identity and stays stable across identical renders', () => {
    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({
          paymentProvider: KiloPassPaymentProvider.GooglePlay,
          stripeSubscriptionId: null,
        }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };
    mockUtsBrowserStatus = {
      status: 'authenticated',
      viewerUser: { id: 'user-a' },
      viewerSession: 'family:expiry-1',
      identityReset: 0,
    };
    const base = renderResetKey();
    expect(renderResetKey()).toBe(base);

    mockUtsBrowserStatus = {
      ...mockUtsBrowserStatus,
      viewerUser: { id: 'user-b' },
    };
    expect(renderResetKey()).not.toBe(base);

    mockUtsBrowserStatus = {
      ...mockUtsBrowserStatus,
      viewerUser: { id: 'user-a' },
      viewerSession: 'family:expiry-2',
    };
    expect(renderResetKey()).not.toBe(base);

    mockUtsBrowserStatus = {
      ...mockUtsBrowserStatus,
      viewerSession: 'family:expiry-1',
      identityReset: 1,
    };
    expect(renderResetKey()).not.toBe(base);
  });

  it('disables personal queries when the browser session is unauthenticated', () => {
    mockUtsBrowserStatus = { status: 'unauthenticated' };

    renderDetail(KiloPassPaymentProvider.Stripe);

    expect(queryOptionsFor('state').enabled).toBe(false);
    expect(queryOptionsFor('billing').enabled).toBe(false);
    expect(queryOptionsFor('credits').enabled).toBe(false);
  });

  it('keeps personal queries enabled when the browser session is authenticated', () => {
    mockUtsBrowserStatus = { status: 'authenticated' };

    renderDetail(KiloPassPaymentProvider.Stripe);

    expect(queryOptionsFor('state').enabled).toBe(true);
    expect(queryOptionsFor('billing').enabled).toBe(true);
    expect(queryOptionsFor('credits').enabled).toBe(true);
  });

  it('hides the usage progress section when an issued bonus has no actual amount', () => {
    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({
          currentPeriodBonusCreditsUsd: 79.6,
          isBonusUnlocked: true,
          currentPeriodBonus: {
            status: 'issued',
            kind: KiloPassIssuanceItemKind.ReferralBonus,
            actualAmountUsd: null,
            projectedAmountUsd: 79.6,
          },
        }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };

    const markup = renderDetail();

    expect(markup).not.toContain('This month');
    expect(markup).not.toContain('Referral bonus');
    expect(markup).not.toContain('$79.60');
  });
});
