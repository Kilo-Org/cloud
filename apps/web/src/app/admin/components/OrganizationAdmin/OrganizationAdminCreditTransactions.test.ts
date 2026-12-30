import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QueryClient as QueryClientClass } from '@tanstack/react-query';
import type { OrganizationAdminCreditTransactions as CreditTransactionsComponent } from './OrganizationAdminCreditTransactions';

(globalThis as typeof globalThis & { React?: typeof React }).React = React;

type MutationOptions = { onSuccess?: (...args: unknown[]) => unknown };

const { QueryClient } = jest.requireActual<{ QueryClient: typeof QueryClientClass }>(
  '@tanstack/react-query'
);
const mockQueryClient = new QueryClient({
  defaultOptions: { queries: { gcTime: Infinity } },
});
const mockInvalidateQueries = jest.spyOn(mockQueryClient, 'invalidateQueries');
const mockUseMutation = jest.fn((options: MutationOptions) => ({
  ...options,
  isPending: false,
  mutate: jest.fn(),
}));

jest.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => mockUseMutation(options),
  useQueryClient: () => mockQueryClient,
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
    data: { transactions: [], total_count: 0 },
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
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => createElement('button', { onClick, disabled }, children),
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
  Loader2: () => null,
  Receipt: () => null,
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

let OrganizationAdminCreditTransactions: typeof CreditTransactionsComponent;

beforeAll(async () => {
  ({ OrganizationAdminCreditTransactions } = await import('./OrganizationAdminCreditTransactions'));
});

beforeEach(() => {
  mockQueryClient.clear();
  mockUseMutation.mockClear();
  mockInvalidateQueries.mockClear();
});

const organizationSummaryQueryKey = [
  ['organizations', 'getSummary'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const organizationPaymentSummaryQueryKey = [
  ['organizations', 'getPaymentSummary'],
  { input: { organizationId: 'org-1' }, type: 'query' },
];
const otherOrganizationSummaryQueryKey = [
  ['organizations', 'getSummary'],
  { input: { organizationId: 'org-2' }, type: 'query' },
];
const otherOrganizationPaymentSummaryQueryKey = [
  ['organizations', 'getPaymentSummary'],
  { input: { organizationId: 'org-2' }, type: 'query' },
];

function seedQueries() {
  mockQueryClient.setQueryData(organizationSummaryQueryKey, {});
  mockQueryClient.setQueryData(organizationPaymentSummaryQueryKey, {});
  mockQueryClient.setQueryData(otherOrganizationSummaryQueryKey, {});
  mockQueryClient.setQueryData(otherOrganizationPaymentSummaryQueryKey, {});
}

describe('OrganizationAdminCreditTransactions cache invalidation', () => {
  it('invalidates organization summary caches after admin credit mutations', () => {
    renderToStaticMarkup(
      createElement(OrganizationAdminCreditTransactions, { organizationId: 'org-1' })
    );
    const mutations = mockUseMutation.mock.calls.map(call => call[0]);
    expect(mutations).toHaveLength(2);

    for (const mutation of mutations) {
      mockQueryClient.clear();
      seedQueries();
      mutation.onSuccess?.();

      expect(mockQueryClient.getQueryState(organizationSummaryQueryKey)?.isInvalidated).toBe(true);
      expect(mockQueryClient.getQueryState(organizationPaymentSummaryQueryKey)?.isInvalidated).toBe(
        true
      );
      expect(mockQueryClient.getQueryState(otherOrganizationSummaryQueryKey)?.isInvalidated).toBe(
        false
      );
      expect(
        mockQueryClient.getQueryState(otherOrganizationPaymentSummaryQueryKey)?.isInvalidated
      ).toBe(false);
    }
  });
});
