import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  KILO_PASS_BONUS_LIKE_ITEM_KINDS,
  KiloPassIssuanceItemKind,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { UserAdminKiloPass as UserAdminKiloPassComponent } from './UserAdminKiloPass';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const mockQueryState: { data: unknown } = { data: null };

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: mockQueryState.data,
    isLoading: false,
    error: null,
  }),
  useMutation: () => ({ mutate: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      users: {
        getKiloPassState: {
          queryOptions: (input: unknown) => ({ queryKey: ['kilo-pass-state', input] }),
        },
        cancelAndRefundKiloPass: {
          mutationOptions: () => ({}),
        },
      },
    },
  }),
}));
jest.mock('@/lib/admin-utils', () => ({
  formatMicrodollars: (value: number) => String(value),
  formatDate: () => 'Dec 1, 2026',
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => ({
    isSuperadmin: true,
    isPermissionResolved: true,
    isError: false,
  }),
}));
jest.mock('./CheckKiloPassButton', () => ({ __esModule: true, default: () => null }));
jest.mock('lucide-react', () => ({ Coins: () => null }));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ className, children }: { className?: string; children?: React.ReactNode }) =>
    createElement('span', { className }, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, disabled }: { children?: React.ReactNode; disabled?: boolean }) =>
    createElement('button', { disabled }, children),
}));
jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  CardContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('p', null, children),
  CardHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardTitle: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
    open ? createElement('div', null, children) : null,
  DialogContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('p', null, children),
  DialogFooter: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogTitle: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: React.ReactNode }) => createElement('label', null, children),
}));
jest.mock('@/components/ui/textarea', () => ({
  Textarea: () => createElement('textarea'),
}));

function buildIssuance(itemKind: KiloPassIssuanceItemKind, amountUsd: string) {
  return {
    itemKind,
    issueMonth: '2026-12',
    itemAmountUsd: amountUsd,
    bonusPercentApplied: null,
    itemCreatedAt: new Date('2026-12-01T00:00:00Z'),
  };
}

function setState(options: {
  status: string;
  paymentProvider: string;
  stripeSubscriptionId: string | null;
  issuances?: ReturnType<typeof buildIssuance>[];
}) {
  mockQueryState.data = {
    subscription: {
      status: options.status,
      paymentProvider: options.paymentProvider,
      stripeSubscriptionId: options.stripeSubscriptionId,
      cancelAtPeriodEnd: false,
      tier: 'tier_49',
      cadence: 'monthly',
      currentStreakMonths: 3,
    },
    issuances: options.issuances ?? [],
    currentPeriodUsageUsd: 5,
    thresholds: null,
  };
}

let UserAdminKiloPass!: typeof UserAdminKiloPassComponent;

beforeAll(async () => {
  ({ UserAdminKiloPass } = await import('./UserAdminKiloPass'));
});

function renderCard() {
  return renderToStaticMarkup(createElement(UserAdminKiloPass, { userId: 'user-1' }));
}

beforeEach(() => {
  setState({
    status: 'active',
    paymentProvider: 'stripe',
    stripeSubscriptionId: 'sub_123',
    issuances: [buildIssuance(KiloPassIssuanceItemKind.Base, '49.00')],
  });
});

describe('UserAdminKiloPass', () => {
  it('includes every bonus-like issuance kind in bonusUsd and totalAvailable', () => {
    for (const bonusKind of KILO_PASS_BONUS_LIKE_ITEM_KINDS) {
      setState({
        status: 'active',
        paymentProvider: 'stripe',
        stripeSubscriptionId: 'sub_123',
        issuances: [
          buildIssuance(KiloPassIssuanceItemKind.Base, '49.00'),
          buildIssuance(bonusKind, '10.00'),
        ],
      });

      const html = renderCard();
      expect(html).toContain('$59.00');
      expect(html).toContain('$10.00 bonus');
    }
  });

  it.each(['canceled', 'unpaid', 'incomplete_expired'])(
    'hides Nuke Pass and styles ended status %s as red',
    status => {
      setState({ status, paymentProvider: 'stripe', stripeSubscriptionId: 'sub_123' });
      const html = renderCard();

      expect(html).not.toContain('Nuke Pass');
      expect(html).toContain('bg-red-900/20 text-red-400');
    }
  );

  it.each(['app_store', 'google_play'])('hides Nuke Pass for %s subscriptions', paymentProvider => {
    setState({ status: 'active', paymentProvider, stripeSubscriptionId: null });
    expect(renderCard()).not.toContain('Nuke Pass');
  });

  it('hides Nuke Pass for stripe rows without a stripeSubscriptionId', () => {
    setState({ status: 'active', paymentProvider: 'stripe', stripeSubscriptionId: null });
    expect(renderCard()).not.toContain('Nuke Pass');
  });

  it.each(['active', 'past_due', 'paused'])(
    'shows Nuke Pass for live stripe subscriptions with status %s',
    status => {
      setState({ status, paymentProvider: 'stripe', stripeSubscriptionId: 'sub_123' });
      expect(renderCard()).toContain('Nuke Pass');
    }
  );
});
