import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { renderToStaticMarkup } from 'react-dom/server';
import React from 'react';
import type { UseMutationResult, UseQueryResult } from '@tanstack/react-query';
import type { ServiceFeeRollbackRowStatus } from '@kilocode/web-shared/lib/service-fees/constants';

type MutationOptions = {
  onSuccess?: (
    results: Array<{ status: ServiceFeeRollbackRowStatus; assessmentKey: string }>,
    variables: unknown
  ) => void;
};

const mockMutationOptions: MutationOptions[] = [];
const mockUseQuery = jest.fn<() => UseQueryResult>();
const mockUseMutation = jest.fn<(options: MutationOptions) => UseMutationResult>();

jest.mock('@/app/admin/useAdminPermissions', () => ({
  useAdminPermissions: () => ({
    isPermissionResolved: true,
    isSuperadmin: true,
    canViewSessions: false,
    canManageCredits: false,
    canExportApiRequestLogs: false,
    canUseInternalReadProxy: false,
    canAccessFactory: false,
    isError: false,
  }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      serviceFeeRollback: {
        overview: {
          queryOptions: () => ({}),
          queryKey: () => ['service-fee-rollback-overview'],
        },
        executeBatch: { mutationOptions: (options: MutationOptions) => options },
        reconcileStale: { mutationOptions: (options: MutationOptions) => options },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: mockUseQuery,
  useMutation: mockUseMutation,
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}));

const { toast } = jest.requireMock('sonner') as {
  toast: { success: (message: string) => void; warning: (message: string) => void };
};

Object.assign(globalThis, { React });

function setOverview() {
  mockUseQuery.mockReturnValue({
    data: {
      remaining: { count: 0, amountMinor: 0 },
      claimTotals: [],
      candidates: [],
      claims: [],
      unsettledWithFee: [],
    },
    isPending: false,
    isError: false,
  } as unknown as UseQueryResult);
  mockUseMutation.mockImplementation((options: MutationOptions) => {
    mockMutationOptions.push(options);
    return {
      data: undefined,
      isPending: false,
      error: null,
      reset: jest.fn(),
      mutate: jest.fn(),
    } as unknown as UseMutationResult;
  });
}

describe('ServiceFeeRefunds', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockMutationOptions.length = 0;
    setOverview();
  });

  it('counts claimed_elsewhere rows in the batch completion toast', async () => {
    const { ServiceFeeRefunds } = await import('./ServiceFeeRefunds');
    renderToStaticMarkup(React.createElement(ServiceFeeRefunds));

    const executeBatchOptions = mockMutationOptions[0];
    expect(executeBatchOptions?.onSuccess).toBeDefined();

    executeBatchOptions?.onSuccess?.(
      [
        { assessmentKey: 'fee-refunded', status: 'refunded' },
        { assessmentKey: 'fee-claimed', status: 'claimed_elsewhere' },
      ],
      {}
    );

    expect(toast.warning).toHaveBeenCalledWith(
      'Processed 2: 1 refunded, 0 skipped, 0 failed, 0 outcome unknown, 1 claimed elsewhere. Review them under Needs attention.'
    );
  });
});
