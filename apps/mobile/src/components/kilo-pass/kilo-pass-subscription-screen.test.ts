/* eslint-disable max-lines -- the ended-page cases share the screen's one mock harness with the active-state cases. */
import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KiloPassSubscriptionScreen } from './kilo-pass-subscription-screen';
import { i18n } from '@/i18n';
import { type KiloPassSubscription } from '@/lib/kilo-pass/state';

const mockRouter = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn() }));
const mocks = vi.hoisted(() => ({
  state: {
    data: undefined as unknown,
    isError: false,
    isPending: false,
    refetch: vi.fn(),
  },
  scheduled: {
    data: undefined as unknown,
    isError: false,
    isPending: false,
    refetch: vi.fn(),
  },
  /** Every options object the screen hands the scheduled-change read. */
  scheduledOptions: [] as Record<string, unknown>[],
  ledgers: {
    enabled: {
      credit: undefined as boolean | undefined,
      billing: undefined as boolean | undefined,
    },
    credit: {
      query: {
        isPending: false,
        isError: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        refetch: vi.fn(),
        fetchNextPage: vi.fn(),
      },
      entries: [] as unknown[],
      hasMore: false,
    },
    billing: {
      query: {
        isPending: false,
        isError: false,
        isFetchingNextPage: false,
        isFetchNextPageError: false,
        refetch: vi.fn(),
        fetchNextPage: vi.fn(),
      },
      entries: [] as unknown[],
      hasMore: false,
    },
  },
}));

vi.mock('expo-router', () => ({ useRouter: () => mockRouter }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' }, View: 'View' }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options?: { key?: string }) => {
    if (options?.key === 'scheduled') {
      mocks.scheduledOptions.push(options);
      return mocks.scheduled;
    }
    return mocks.state;
  },
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/detail-screen', () => ({ DetailScreenScrollView: 'DetailScreenScrollView' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({ Crown: 'Crown' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
// The row primitives notify a selection through the haptic bridge, which loads
// the expo runtime; the suite asserts structure, not feedback.
vi.mock('@/lib/haptics', () => ({
  impactHaptic: () => undefined,
  notificationHaptic: () => undefined,
  selectionHaptic: () => undefined,
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text', EYEBROW_LINE_HEIGHT_DP: 22 }));
// The body's blocks have their own suites. The screen owns which state it
// shows and when it prints the page, so they render as hosts here.
vi.mock('@/components/kilo-pass/kilo-pass-management', () => ({
  KiloPassManagementSections: 'KiloPassManagementSections',
}));
vi.mock('@/components/kilo-pass/kilo-pass-history-sections', () => ({
  KiloPassCreditHistorySection: 'KiloPassCreditHistorySection',
  KiloPassBillingHistorySection: 'KiloPassBillingHistorySection',
}));
vi.mock('@/lib/hooks/use-kilo-pass-history', () => ({
  useKiloPassCreditHistory: (enabled: boolean) => {
    mocks.ledgers.enabled.credit = enabled;
    return mocks.ledgers.credit;
  },
  useKiloPassBillingHistory: (enabled: boolean) => {
    mocks.ledgers.enabled.billing = enabled;
    return mocks.ledgers.billing;
  },
}));
vi.mock('@/lib/form-sheet', () => ({
  modalSheetSurfaceClass: () => 'bg-background dark:bg-card',
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    kiloPass: {
      getState: { queryOptions: () => ({ key: 'state' }) },
      getScheduledChange: { queryOptions: () => ({ key: 'scheduled' }) },
    },
  }),
}));

function subscription(overrides: Partial<KiloPassSubscription> = {}): KiloPassSubscription {
  return {
    tier: 'tier_49',
    cadence: 'monthly',
    status: 'active',
    cancelAtPeriodEnd: false,
    resumesAt: null,
    endedAt: null,
    nextBillingAt: '2026-12-05T12:00:00.000Z',
    refillAt: '2026-12-05T12:00:00.000Z',
    currentPeriodBaseCreditsUsd: 49,
    currentPeriodUsageUsd: 12.5,
    currentPeriodBonus: {
      status: 'available',
      kind: null,
      actualAmountUsd: null,
      projectedAmountUsd: 9.8,
    },
    ...overrides,
  };
}

/** A pass kilo.ai bills, so the screen reads its schedule and invoices. */
function stripeSubscription(overrides: Partial<KiloPassSubscription> = {}) {
  return { ...subscription(overrides), paymentProvider: 'stripe' };
}

async function renderScreen(): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    holder.current = TestRenderer.create(createElement(KiloPassSubscriptionScreen));
    await Promise.resolve();
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

function allText(renderer: TestRenderer.ReactTestRenderer): string {
  const texts: string[] = [];
  const walk = (instance: TestRenderer.ReactTestInstance): void => {
    for (const child of instance.children) {
      if (typeof child === 'string') {
        texts.push(child);
      } else if (typeof child === 'number') {
        texts.push(String(child));
      } else {
        walk(child);
      }
    }
  };
  walk(renderer.root);
  return texts.join(' ');
}

function nodesOfType(
  renderer: TestRenderer.ReactTestRenderer,
  type: string
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(node => String(node.type) === type);
}

describe('KiloPassSubscriptionScreen', () => {
  beforeEach(() => {
    mocks.state.isPending = false;
    mocks.state.isError = false;
    mocks.state.data = { subscription: null, isEligibleForFirstMonthPromo: true };
    mocks.state.refetch.mockClear();
    mocks.scheduled.isPending = false;
    mocks.scheduled.data = { scheduledChange: null };
    mocks.scheduledOptions.length = 0;
    mocks.ledgers.enabled.credit = undefined;
    mocks.ledgers.enabled.billing = undefined;
    mocks.ledgers.credit.query.isPending = false;
    mocks.ledgers.billing.query.isPending = false;
    mockRouter.replace.mockClear();
    mockRouter.push.mockClear();
  });

  it('shows the loading skeleton while the pass query is pending', async () => {
    mocks.state.isPending = true;
    const renderer = await renderScreen();
    expect(nodesOfType(renderer, 'Skeleton').length).toBeGreaterThan(0);
    expect(nodesOfType(renderer, 'EmptyState')).toHaveLength(0);
    expect(mocks.ledgers.enabled).toEqual({ credit: false, billing: false });
    renderer.unmount();
  });

  it('names the reason an account without a pass cannot buy one here', async () => {
    const renderer = await renderScreen();
    const emptyState = nodesOfType(renderer, 'EmptyState');
    expect(mocks.ledgers.enabled).toEqual({ credit: false, billing: false });
    expect(emptyState).toHaveLength(1);
    // The title is the reason, not a status: "Not subscribed" beside "isn't
    // available in the app" left the reader with nothing to act on.
    expect(emptyState[0]?.props.title).toBe(i18n.t('kiloPass.notAvailableTitle'));
    expect(emptyState[0]?.props.description).toBe(i18n.t('kiloPass.noPassDescription'));
    // A finished message with no action: the app sells nothing here.
    expect(emptyState[0]?.props.action).toBeUndefined();
    renderer.unmount();
  });

  it('prints the plan and both ledgers of a lapsed pass', async () => {
    mocks.state.data = {
      subscription: stripeSubscription({
        status: 'canceled',
        endedAt: '2026-11-08T04:05:06.000Z',
      }),
      isEligibleForFirstMonthPromo: false,
    };
    const renderer = await renderScreen();

    const text = allText(renderer);
    expect(text).toContain('Pro · Monthly');
    expect(text).toContain('Ended Nov 8, 2026');

    const creditSections = nodesOfType(renderer, 'KiloPassCreditHistorySection');
    const billingSections = nodesOfType(renderer, 'KiloPassBillingHistorySection');
    expect(creditSections).toHaveLength(1);
    expect(billingSections).toHaveLength(1);
    // A block that read its own ledger would fetch a second time and settle
    // after the page printed.
    expect(creditSections[0]?.props.history).toBe(mocks.ledgers.credit);
    expect(billingSections[0]?.props.history).toBe(mocks.ledgers.billing);
    renderer.unmount();
  });

  it('leaves out the invoices of a lapsed pass a store sold', async () => {
    mocks.state.data = {
      subscription: {
        ...subscription({ status: 'canceled', endedAt: '2026-11-08T04:05:06.000Z' }),
        paymentProvider: 'google_play',
      },
      isEligibleForFirstMonthPromo: false,
    };
    // A disabled infinite query with no cached page stays pending, so the
    // store-managed bypass must not wait on the disabled billing read.
    mocks.ledgers.billing.query.isPending = true;
    const renderer = await renderScreen();

    expect(nodesOfType(renderer, 'KiloPassCreditHistorySection')).toHaveLength(1);
    // A store-sold pass has no Stripe invoices, and the read rejects one, so
    // the screen disables it and renders no section.
    expect(nodesOfType(renderer, 'KiloPassBillingHistorySection')).toHaveLength(0);
    renderer.unmount();
  });

  it('renders a lapsed page immediately while its ledgers are pending', async () => {
    mocks.state.data = {
      subscription: stripeSubscription({
        status: 'canceled',
        endedAt: '2026-11-08T04:05:06.000Z',
      }),
      isEligibleForFirstMonthPromo: false,
    };
    mocks.ledgers.credit.query.isPending = true;
    mocks.ledgers.billing.query.isPending = true;
    const renderer = await renderScreen();

    expect(allText(renderer)).toContain('Pro · Monthly');
    expect(allText(renderer)).toContain('Ended Nov 8, 2026');
    expect(nodesOfType(renderer, 'Skeleton')).toHaveLength(0);
    // A pending ledger paints no placeholder that variable-height rows would
    // later replace and shift the page.
    expect(nodesOfType(renderer, 'KiloPassCreditHistorySection')).toHaveLength(0);
    expect(nodesOfType(renderer, 'KiloPassBillingHistorySection')).toHaveLength(0);
    expect(mocks.ledgers.enabled).toEqual({ credit: true, billing: true });
    renderer.unmount();
  });

  it('offers no action or detail rows on a lapsed page', async () => {
    mocks.state.data = {
      subscription: stripeSubscription({
        status: 'canceled',
        endedAt: '2026-11-08T04:05:06.000Z',
      }),
      isEligibleForFirstMonthPromo: false,
    };
    const renderer = await renderScreen();

    expect(nodesOfType(renderer, 'EmptyState')).toHaveLength(0);
    expect(nodesOfType(renderer, 'KvRow')).toHaveLength(0);
    // Manage, cancel and buy live in the management block, and a lapsed page
    // does not render it at all.
    expect(nodesOfType(renderer, 'KiloPassManagementSections')).toHaveLength(0);
    renderer.unmount();
  });

  it('prints the pass details the web console shows, with no manage action', async () => {
    mocks.state.data = { subscription: subscription(), isEligibleForFirstMonthPromo: false };
    const renderer = await renderScreen();

    expect(allText(renderer)).toContain('Pro · Monthly');
    expect(allText(renderer)).toContain('Active');

    const rows = nodesOfType(renderer, 'KvRow');
    expect(rows.map(row => [row.props.label, row.props.value])).toEqual([
      ['Renews', 'Dec 5, 2026'],
      ["This month's usage", '$12.50 / $58.80'],
      ['Available free bonus', '$9.80'],
    ]);

    // No button exists on the details surface: managing, cancelling, and
    // buying a pass are web-only.
    expect(nodesOfType(renderer, 'Button')).toHaveLength(0);
    renderer.unmount();
  });

  it('prints a scheduled cancellation as active until the paid-through date', async () => {
    mocks.state.data = {
      subscription: subscription({ cancelAtPeriodEnd: true }),
      isEligibleForFirstMonthPromo: false,
    };
    const renderer = await renderScreen();
    expect(allText(renderer)).toContain('Cancels on Dec 5, 2026');
    const rows = nodesOfType(renderer, 'KvRow');
    expect(rows[0]?.props.label).toBe('Active until');
    renderer.unmount();
  });

  it('renders active details immediately while both ledgers are pending', async () => {
    mocks.state.data = { subscription: stripeSubscription(), isEligibleForFirstMonthPromo: false };
    mocks.ledgers.credit.query.isPending = true;
    mocks.ledgers.billing.query.isPending = true;
    const renderer = await renderScreen();

    expect(allText(renderer)).toContain('Pro · Monthly');
    expect(nodesOfType(renderer, 'KvRow')).toHaveLength(3);
    expect(nodesOfType(renderer, 'Skeleton')).toHaveLength(0);
    expect(nodesOfType(renderer, 'KiloPassCreditHistorySection')).toHaveLength(0);
    expect(nodesOfType(renderer, 'KiloPassBillingHistorySection')).toHaveLength(0);
    expect(mocks.ledgers.enabled).toEqual({ credit: true, billing: true });
    renderer.unmount();
  });

  it('passes the scheduled change from getState without a separate query', async () => {
    const scheduledChange = {
      id: 'change_1',
      fromTier: 'tier_49',
      fromCadence: 'monthly',
      toTier: 'tier_199',
      toCadence: 'yearly',
      effectiveAt: '2027-01-05T12:00:00.000Z',
      status: 'active',
    };
    mocks.state.data = {
      subscription: { ...stripeSubscription(), scheduledChange },
      isEligibleForFirstMonthPromo: false,
    };
    const renderer = await renderScreen();

    const management = nodesOfType(renderer, 'KiloPassManagementSections');
    expect(management).toHaveLength(1);
    expect(management[0]?.props.scheduledChange).toBe(scheduledChange);
    expect(mocks.scheduledOptions).toHaveLength(0);
    renderer.unmount();
  });

  it.each(['credit', 'billing'] as const)(
    'holds both ledger sections until the %s ledger settles',
    async pendingLedger => {
      mocks.state.data = {
        subscription: stripeSubscription(),
        isEligibleForFirstMonthPromo: false,
      };
      mocks.ledgers[pendingLedger].query.isPending = true;
      const renderer = await renderScreen();

      // A section mounted while its sibling waits could move later: the billing
      // section sits under the credit section, so neither may paint until both
      // have their final geometry.
      expect(nodesOfType(renderer, 'KiloPassCreditHistorySection')).toHaveLength(0);
      expect(nodesOfType(renderer, 'KiloPassBillingHistorySection')).toHaveLength(0);
      expect(nodesOfType(renderer, 'KiloPassManagementSections')).toHaveLength(1);

      mocks.ledgers[pendingLedger].query.isPending = false;
      act(() => {
        renderer.update(createElement(KiloPassSubscriptionScreen));
      });

      const creditSections = nodesOfType(renderer, 'KiloPassCreditHistorySection');
      const billingSections = nodesOfType(renderer, 'KiloPassBillingHistorySection');
      expect(creditSections).toHaveLength(1);
      expect(billingSections).toHaveLength(1);
      expect(creditSections[0]?.props.history).toBe(mocks.ledgers.credit);
      expect(billingSections[0]?.props.history).toBe(mocks.ledgers.billing);
      renderer.unmount();
    }
  );

  it('hands each resolved block the value the page already read', async () => {
    mocks.state.data = { subscription: stripeSubscription(), isEligibleForFirstMonthPromo: false };
    const renderer = await renderScreen();
    const sections = renderer.root.findAll(node =>
      ['KiloPassCreditHistorySection', 'KiloPassBillingHistorySection'].includes(String(node.type))
    );
    // A block that read its own ledger would fetch a second time and settle
    // after the page printed.
    expect(sections).toHaveLength(2);
    for (const section of sections) {
      const history =
        String(section.type) === 'KiloPassCreditHistorySection'
          ? mocks.ledgers.credit
          : mocks.ledgers.billing;
      expect(section.props.history).toBe(history);
    }
    renderer.unmount();
  });

  it('disables only the billing ledger for a pass a store sold', async () => {
    mocks.state.data = {
      subscription: {
        ...subscription(),
        paymentProvider: 'google_play',
        scheduledChange: null,
      },
      isEligibleForFirstMonthPromo: false,
    };
    // The disabled billing read reports pending with no cached page; the
    // credit section must still mount once its own first page settles.
    mocks.ledgers.billing.query.isPending = true;
    const renderer = await renderScreen();

    expect(nodesOfType(renderer, 'KiloPassCreditHistorySection')).toHaveLength(1);
    expect(nodesOfType(renderer, 'KiloPassBillingHistorySection')).toHaveLength(0);
    expect(mocks.ledgers.enabled).toEqual({ credit: true, billing: false });
    expect(mocks.scheduledOptions).toHaveLength(0);
    renderer.unmount();
  });

  it('holds the credit ledger of a store-managed pass until it settles', async () => {
    mocks.state.data = {
      subscription: {
        ...subscription(),
        paymentProvider: 'google_play',
        scheduledChange: null,
      },
      isEligibleForFirstMonthPromo: false,
    };
    mocks.ledgers.credit.query.isPending = true;
    mocks.ledgers.billing.query.isPending = true;
    const renderer = await renderScreen();

    expect(nodesOfType(renderer, 'KiloPassCreditHistorySection')).toHaveLength(0);
    expect(nodesOfType(renderer, 'KiloPassBillingHistorySection')).toHaveLength(0);

    mocks.ledgers.credit.query.isPending = false;
    act(() => {
      renderer.update(createElement(KiloPassSubscriptionScreen));
    });

    expect(nodesOfType(renderer, 'KiloPassCreditHistorySection')).toHaveLength(1);
    expect(nodesOfType(renderer, 'KiloPassBillingHistorySection')).toHaveLength(0);
    renderer.unmount();
  });

  it('keeps a failed pass query retryable', async () => {
    mocks.state.isError = true;
    const renderer = await renderScreen();
    expect(allText(renderer)).toContain("Couldn't load Kilo Pass.");
    expect(mocks.ledgers.enabled).toEqual({ credit: false, billing: false });
    expect(allText(renderer)).toContain('Kilo Pass could not be loaded. Try again.');
    const retry = renderer.root.findByProps({ accessibilityLabel: 'Retry loading Kilo Pass' });
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(mocks.state.refetch).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });

  it('closes the modal from the sheet header', async () => {
    const renderer = await renderScreen();
    const header = nodesOfType(renderer, 'SheetHeader')[0];
    // The route is a modal: the header's one control is the X that closes it,
    // and on Android, where the modal reaches the window top, the header clears
    // the status bar itself.
    expect(header?.props.variant).toBe('close');
    expect(header?.props.topInset).toBe('android-window-top');
    expect(header?.props.surfaceClassName).toBe('bg-background dark:bg-card');
    const onDone = header?.props.onDone as (() => void) | undefined;
    act(() => {
      onDone?.();
    });
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    renderer.unmount();
  });
});
