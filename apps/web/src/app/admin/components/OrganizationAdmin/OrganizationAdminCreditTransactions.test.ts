import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationAdminCreditTransactions as CreditTransactionsComponent } from './OrganizationAdminCreditTransactions';

(globalThis as typeof globalThis & { React?: typeof React }).React = React;

type MutationOptions = { onSuccess?: (...args: unknown[]) => unknown };

const mockInvalidateOrganizationCredits = jest.fn();
const mockUpdateCreditExpiryMutateAsync = jest.fn();
let mockTransactions: Array<Record<string, unknown>> = [];
const mockUseMutation = jest.fn((options: MutationOptions) => ({
  ...options,
  isPending: false,
  mutate: jest.fn(),
}));

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => mockUseMutation(options),
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const proc = (path: string[]) => ({
    pathKey: () => [path],
    queryKey: (input?: unknown) => queryKey(path, input),
  });

  return {
    useTRPC: () => ({
      organizations: {
        withMembers: proc(['organizations', 'withMembers']),
        getSummary: proc(['organizations', 'getSummary']),
        getPaymentSummary: proc(['organizations', 'getPaymentSummary']),
        getExpiringCredits: proc(['organizations', 'getExpiringCredits']),
        getCreditBlocks: proc(['organizations', 'getCreditBlocks']),
        admin: {
          creditTransactions: proc(['organizations', 'admin', 'creditTransactions']),
          nextCreditExpiration: proc(['organizations', 'admin', 'nextCreditExpiration']),
        },
      },
    }),
  };
});

jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useAdminOrganizationCreditTransactions: () => ({
    data: { transactions: mockTransactions, total_count: mockTransactions.length },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  }),
  useAdminOrganizationNextCreditExpiration: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: jest.fn(),
  }),
  useInvalidateOrganizationCredits: () => mockInvalidateOrganizationCredits,
  useUpdateOrganizationCreditExpiry: () => ({
    mutateAsync: mockUpdateCreditExpiryMutateAsync,
    isPending: false,
  }),
}));

jest.mock('@/app/admin/useAdminCreditManagementPermission', () => ({
  useAdminCreditManagementPermission: () => ({ canManageCredits: true }),
}));

const mockContainer = ({ children }: { children?: React.ReactNode }) =>
  createElement('div', null, children);
jest.mock('@/components/ui/card', () => ({
  Card: mockContainer,
  CardContent: mockContainer,
  CardDescription: mockContainer,
  CardHeader: mockContainer,
  CardTitle: mockContainer,
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    [key: string]: unknown;
  }) => createElement('button', { onClick, disabled, ...rest }, children),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: Record<string, unknown>) => createElement('input', props),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...rest }: { children?: React.ReactNode; [key: string]: unknown }) =>
    createElement('label', rest, children),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children?: React.ReactNode; open?: boolean }) =>
    open ? createElement('div', { 'data-dialog': 'open' }, children) : null,
  DialogContent: mockContainer,
  DialogDescription: mockContainer,
  DialogFooter: mockContainer,
  DialogHeader: mockContainer,
  DialogTitle: mockContainer,
}));
jest.mock('@/components/ui/badge', () => ({ Badge: mockContainer }));
jest.mock('@/components/ui/boolean-badge', () => ({ BooleanBadge: mockContainer }));
jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: mockContainer,
  TooltipContent: mockContainer,
  TooltipTrigger: mockContainer,
}));
jest.mock('@/components/ErrorCard', () => ({ ErrorCard: () => null }));
jest.mock('@/components/LoadingCard', () => ({ LoadingCard: () => null }));
jest.mock('@/components/organizations/FormattedMicrodollars', () => ({
  FormattedMicrodollars: () => null,
}));
jest.mock('lucide-react', () => ({
  CalendarClock: () => null,
  Loader2: () => null,
  Receipt: () => null,
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

let OrganizationAdminCreditTransactions: typeof CreditTransactionsComponent;

beforeAll(async () => {
  ({ OrganizationAdminCreditTransactions } = await import('./OrganizationAdminCreditTransactions'));
});

beforeEach(() => {
  mockTransactions = [];
  mockUseMutation.mockClear();
  mockInvalidateOrganizationCredits.mockClear();
  mockUpdateCreditExpiryMutateAsync.mockClear();
});

describe('OrganizationAdminCreditTransactions cache invalidation', () => {
  it('invalidates all organization credit caches after admin credit mutations', () => {
    renderToStaticMarkup(
      createElement(OrganizationAdminCreditTransactions, { organizationId: 'org-1' })
    );
    const mutations = mockUseMutation.mock.calls.map(call => call[0]);
    expect(mutations).toHaveLength(2);

    for (const mutation of mutations) {
      mockInvalidateOrganizationCredits.mockClear();
      mutation.onSuccess?.();

      expect(mockInvalidateOrganizationCredits).toHaveBeenCalledTimes(1);
      expect(mockInvalidateOrganizationCredits).toHaveBeenCalledWith({
        organizationId: 'org-1',
      });
    }
  });

  it('renders Edit expiry only for server-eligible promotional grants', () => {
    mockTransactions = [
      {
        id: '11111111-1111-4111-8111-111111111111',
        amount_microdollars: 2_450_000_000,
        expiration_baseline_microdollars_used: 0,
        is_free: true,
        paid_credit_policy: null,
        credit_source: 'promotion',
        description: 'Promo bonus',
        stripe_payment_id: null,
        credit_category: 'organization_custom',
        expiry_date: '2027-12-31T00:00:00.000Z',
        is_closed: false,
        can_edit_expiry: true,
        created_at: '2026-12-31T16:48:16.000Z',
        created_by_kilo_user_id: 'admin-1',
        created_by_user_name: 'Admin',
        created_by_user_email: 'admin@example.com',
      },
      {
        id: '22222222-2222-4222-8222-222222222222',
        amount_microdollars: 1_000_000_000,
        expiration_baseline_microdollars_used: 0,
        is_free: false,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        description: 'Paid top-up',
        stripe_payment_id: 'pi_123',
        credit_category: null,
        expiry_date: '2027-12-28T00:00:00.000Z',
        is_closed: false,
        can_edit_expiry: false,
        created_at: '2026-12-28T09:54:37.000Z',
        created_by_kilo_user_id: null,
        created_by_user_name: null,
        created_by_user_email: null,
      },
    ];

    const html = renderToStaticMarkup(
      createElement(OrganizationAdminCreditTransactions, { organizationId: 'org-1' })
    );
    expect(html).toContain('edit-expiry-11111111-1111-4111-8111-111111111111');
    expect(html).not.toContain('edit-expiry-22222222-2222-4222-8222-222222222222');
  });
});
