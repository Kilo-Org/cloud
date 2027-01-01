import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import { createRequire } from 'node:module';
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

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

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

type SettingsModalProps = {
  isOpen: boolean;
  onClose: () => void;
  fallbackFocusRef?: React.RefObject<HTMLDivElement | null>;
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as unknown as Record<string, unknown>;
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
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return {
    window,
    document,
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) {
        if (value === undefined) Reflect.deleteProperty(globals, name);
        else globals[name] = value;
      }
    },
  };
}

let mockStateQuery: { data: unknown; isLoading: boolean };
let mockSettingsModalProps: SettingsModalProps | null = null;
const mockQueryOptions: QueryOptions[] = [];

function subscriptionFixture(overrides: Partial<KiloPassSubscription> = {}): KiloPassSubscription {
  return {
    status: 'canceled',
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
      cancelScheduledChange: { mutate: jest.fn() },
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
  useQueryClient: () => ({}),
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
jest.mock('@/components/ui/button', () => {
  const ActualReact = jest.requireActual('react') as typeof React;
  return {
    Button: ({
      children,
      onClick,
      disabled,
      ...props
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
      disabled?: boolean;
      [key: string]: unknown;
    }) =>
      ActualReact.createElement(
        'button',
        {
          onClick,
          disabled,
          'aria-label': props['aria-label'],
          'data-variant': props.variant,
        },
        children
      ),
  };
});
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
      subscription: {},
      view: { pendingCancellation: null, actions: {} },
      actions: {},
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
jest.mock('@/components/profile/kilo-pass/KiloPassSubscriptionSettingsModal', () => ({
  KiloPassSubscriptionSettingsModal: (props: SettingsModalProps) => {
    mockSettingsModalProps = props;
    return null;
  },
}));
jest.mock('@/components/profile/kilo-pass/KiloPassBonusRampDialog', () => ({
  KiloPassBonusRampDialog: () => null,
}));
jest.mock('@/components/subscriptions/useCursorPagination', () => ({
  useCursorPagination: () => ({
    entries: [],
    hasMore: false,
    loadMore: jest.fn(),
    isLoadingMore: false,
  }),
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

function renderDetail(initialPaymentProvider?: KiloPassPaymentProvider) {
  return renderToStaticMarkup(
    initialPaymentProvider === undefined
      ? createElement(KiloPassDetail)
      : createElement(KiloPassDetail, { initialPaymentProvider })
  );
}

beforeEach(() => {
  mockQueryOptions.length = 0;
  mockSettingsModalProps = null;
  mockStateQuery = { data: undefined, isLoading: true };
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

  it('wires the fallback focus container through the settings modal', async () => {
    mockStateQuery = {
      data: {
        subscription: subscriptionFixture({
          status: 'active',
          cancelAtPeriodEnd: false,
          paymentProvider: KiloPassPaymentProvider.Stripe,
        }),
        isEligibleForFirstMonthPromo: false,
      },
      isLoading: false,
    };
    const dom = installDom();
    let root: Root | undefined;
    try {
      const { createRoot } = await import('react-dom/client');
      root = createRoot(dom.container);
      await act(async () => {
        root?.render(createElement(KiloPassDetail));
      });

      expect(mockSettingsModalProps).not.toBeNull();
      const initialProps = mockSettingsModalProps!;
      expect(initialProps.isOpen).toBe(false);
      const fallback = initialProps.fallbackFocusRef?.current;
      if (!fallback) throw new Error('Missing fallback focus container');
      expect(fallback.tagName).toBe('DIV');
      expect(fallback.getAttribute('tabindex')).toBe('-1');
      expect(fallback.isConnected).toBe(true);
      expect(dom.container.contains(fallback)).toBe(true);
      expect(fallback.textContent).toContain('Subscription details');
      expect(fallback.textContent).toContain('Change Plan');

      const changePlanButton = Array.from(dom.container.querySelectorAll('button')).find(
        button => button.textContent?.trim() === 'Change Plan'
      );
      if (!changePlanButton) throw new Error('Missing Change Plan button');

      await act(async () => {
        changePlanButton.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
      });

      expect(mockSettingsModalProps?.isOpen).toBe(true);
      expect(mockSettingsModalProps?.fallbackFocusRef?.current).toBe(fallback);

      await act(async () => {
        mockSettingsModalProps?.onClose();
      });

      expect(mockSettingsModalProps?.isOpen).toBe(false);
      expect(mockSettingsModalProps?.fallbackFocusRef?.current).toBe(fallback);
      expect(fallback.isConnected).toBe(true);
      expect(dom.container.contains(fallback)).toBe(true);
    } finally {
      if (root) act(() => root?.unmount());
      dom.cleanup();
    }
  });
});
