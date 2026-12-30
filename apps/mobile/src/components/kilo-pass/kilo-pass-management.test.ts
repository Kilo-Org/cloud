import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/i18n';

import { KiloPassManagementSections } from './kilo-pass-management';
import { type KiloPassSubscriptionState } from '@/lib/kilo-pass/management';

const queryClient = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  reconcileFirstPage: vi.fn(),
  confirm: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  /** The options each mutation handed the query client. */
  mutations: [] as { mutationName?: string; onSuccess?: () => void }[],
}));

const trpc = vi.hoisted(() => {
  const mutation = (mutationName: string) => ({
    mutationOptions: (options: object) => ({ ...options, mutationName }),
  });
  return {
    kiloPass: {
      getState: { pathKey: () => ['kiloPass', 'getState'] as const },
      getScheduledChange: { pathKey: () => ['kiloPass', 'getScheduledChange'] as const },
      getBillingHistory: {
        pathFilter: () => ({ queryKey: ['kiloPass', 'getBillingHistory'] as const }),
      },
      getCreditHistory: {
        pathFilter: () => ({ queryKey: ['kiloPass', 'getCreditHistory'] as const }),
      },
      cancelSubscription: mutation('cancelSubscription'),
      resumeCancelledSubscription: mutation('resumeCancelledSubscription'),
      resumePausedSubscription: mutation('resumePausedSubscription'),
      cancelScheduledChange: mutation('cancelScheduledChange'),
    },
  };
});

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() }, View: 'View' }));
vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: { mutationName?: string; onSuccess?: () => void }) => {
    mocks.mutations.push(options);
    return { isPending: false, mutate: () => options.onSuccess?.() };
  },
  useQueryClient: () => queryClient,
}));
vi.mock('sonner-native', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm, dialog: null }),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: vi.fn() }));
vi.mock('@/lib/query/infinite-retention', () => ({
  reconcileFirstPage: mocks.reconcileFirstPage,
}));
vi.mock('@/lib/trpc', () => ({ useTRPC: () => trpc }));

/** A live stripe-billed pass: the one shape this surface cancels. */
function passState(): KiloPassSubscriptionState {
  return {
    subscriptionId: 'kps_1',
    stripeSubscriptionId: 'sub_1',
    paymentProvider: 'stripe' as KiloPassSubscriptionState['paymentProvider'],
    providerSubscriptionId: 'sub_1',
    tier: 'tier_49' as KiloPassSubscriptionState['tier'],
    cadence: 'monthly' as KiloPassSubscriptionState['cadence'],
    status: 'active',
    cancelAtPeriodEnd: false,
    currentStreakMonths: 3,
    nextYearlyIssueAt: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    resumesAt: null,
    nextBonusCreditsUsd: 9.8,
    nextBillingAt: '2026-12-05T12:00:00.000Z',
    isFirstTimeSubscriberEver: false,
    currentPeriodBaseCreditsUsd: 49,
    currentPeriodUsageUsd: 12.5,
    currentPeriodHostingCostUsd: 0,
    currentPeriodBonusCreditsUsd: 9.8,
    currentPeriodBonus: {
      status: 'available',
      kind: null,
      actualAmountUsd: null,
      projectedAmountUsd: 9.8,
    },
    isBonusUnlocked: true,
    isBonusAvailableToUnlock: false,
    refillAt: '2026-12-05T12:00:00.000Z',
    scheduledChange: null,
  };
}

async function renderSections(
  subscription: KiloPassSubscriptionState = passState()
): Promise<TestRenderer.ReactTestRenderer> {
  const holder: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    holder.current = TestRenderer.create(
      createElement(KiloPassManagementSections, {
        subscription,
        scheduledChange: null,
      })
    );
    await Promise.resolve();
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('Failed to create test renderer');
  }
  return renderer;
}

describe('KiloPassManagementSections', () => {
  beforeEach(() => {
    queryClient.invalidateQueries.mockClear();
    mocks.reconcileFirstPage.mockClear();
    mocks.confirm.mockReset();
    mocks.mutations.length = 0;
  });

  function triggerMutation(mutationName: string) {
    const mutation = mocks.mutations.find(entry => entry.mutationName === mutationName);
    if (!mutation?.onSuccess) {
      throw new Error(`The ${mutationName} mutation did not register an onSuccess handler`);
    }
    act(() => {
      mutation.onSuccess?.();
    });
  }

  function expectStateInvalidated() {
    expect(queryClient.invalidateQueries.mock.calls).toEqual([
      [{ queryKey: ['kiloPass', 'getState'] }],
      [{ queryKey: ['kiloPass', 'getScheduledChange'] }],
    ]);
  }

  it('refreshes page one of billing history only when cancelling a subscription', async () => {
    const renderer = await renderSections();
    const [cancel] = renderer.root.findAll(node => String(node.type) === 'Button');
    if (!cancel) {
      throw new Error('The cancel action did not render');
    }
    act(() => {
      (cancel.props.onPress as () => void)();
    });
    const confirmation = mocks.confirm.mock.calls[0]?.[0] as { onConfirm: () => void };
    act(() => {
      confirmation.onConfirm();
    });

    // A plain invalidation re-requests every retained page, and each billing
    // page is one Stripe `invoices.list` call. Cancelling can void or abandon
    // collectible invoices, but never changes credit history.
    expect(mocks.reconcileFirstPage.mock.calls).toEqual([
      [queryClient, ['kiloPass', 'getBillingHistory']],
    ]);
    expectStateInvalidated();
    renderer.unmount();
  });

  it('refreshes page one of billing history only when cancelling a scheduled change', async () => {
    await renderSections();
    triggerMutation('cancelScheduledChange');

    expect(mocks.reconcileFirstPage.mock.calls).toEqual([
      [queryClient, ['kiloPass', 'getBillingHistory']],
    ]);
    expectStateInvalidated();
  });

  it.each(['resumeCancelledSubscription', 'resumePausedSubscription'])(
    'invalidates only pass state when %s succeeds',
    async mutationName => {
      await renderSections();
      triggerMutation(mutationName);

      expect(mocks.reconcileFirstPage).not.toHaveBeenCalled();
      expectStateInvalidated();
    }
  );

  it('offers no manage control for a pass the store sold', async () => {
    // Kilo Pass is no longer sold in either store, so a store-managed pass
    // states its details and carries no manage or change-plan control.
    const renderer = await renderSections({
      ...passState(),
      paymentProvider: 'app_store' as KiloPassSubscriptionState['paymentProvider'],
    });

    expect(renderer.root.findAll(node => String(node.type) === 'Button')).toHaveLength(0);
    expect(renderer.toJSON()).toBeNull();
    renderer.unmount();
  });
});
