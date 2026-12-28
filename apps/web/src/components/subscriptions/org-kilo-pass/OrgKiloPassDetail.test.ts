import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { QueryClient as QueryClientClass } from '@tanstack/react-query';
import type { OrgKiloPassDetail as OrgKiloPassDetailComponent } from './OrgKiloPassDetail';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type MutationOptions = {
  mutationName: string;
  onSuccess?: (...args: unknown[]) => unknown;
};

const { QueryClient } = jest.requireActual<{ QueryClient: typeof QueryClientClass }>(
  '@tanstack/react-query'
);
const mockQueryClient = new QueryClient();
const mockInvalidateQueries = jest.spyOn(mockQueryClient, 'invalidateQueries');
const mockUseMutation = jest.fn((options: MutationOptions) => options);
const mockDetailData = {
  commercialState: 'active',
  processingCondition: null,
  paidSeatCount: 1,
  nextPaidSeatCount: 1,
  paidThrough: null,
  currentWindow: null,
  nextWindowStartsAt: null,
  currentAllocations: [],
  nextAllocations: [],
  latestRun: null,
  planVersion: 1,
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: mockDetailData,
    isError: false,
    isPending: false,
    refetch: jest.fn(),
  }),
  useQueryClient: () => mockQueryClient,
  useMutation: (options: MutationOptions) => mockUseMutation(options),
}));

jest.mock('@/lib/trpc/utils', () => {
  const queryKey = (path: string[], input?: unknown) =>
    input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
  const query = (path: string[]) => ({
    queryKey: (input?: unknown) => queryKey(path, input),
    queryOptions: (input?: unknown) => ({ queryKey: queryKey(path, input) }),
  });
  const mutation = (mutationName: string) => ({
    mutationOptions: (options: Record<string, unknown>) => ({ ...options, mutationName }),
  });
  const kiloPass = {
    pathKey: () => [['organizations', 'kiloPass']],
    detail: query(['organizations', 'kiloPass', 'detail']),
    summary: query(['organizations', 'kiloPass', 'summary']),
    billingHistory: query(['organizations', 'kiloPass', 'billingHistory']),
    updateAllocation: mutation('updateAllocation'),
    cancel: mutation('cancel'),
    resume: mutation('resume'),
    retryRun: mutation('retryRun'),
    reconcilePayment: mutation('reconcilePayment'),
  };

  return {
    useTRPC: () => ({
      organizations: { kiloPass },
    }),
  };
});

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock('@/components/ui/button', () => ({ Button: () => null }));
jest.mock('./OrgKiloPassDetailView', () => ({ OrgKiloPassDetailView: () => null }));
jest.mock('../useOpenBillingPortal', () => ({
  useOpenBillingPortal: () => ({
    openBillingPortal: jest.fn(),
    isOpeningPortal: false,
  }),
}));
jest.mock('./mappers', () => ({
  toCondition: () => null,
  toCurrentAllocations: () => [],
  toDetailPresentation: () => ({ terms: [], cadence: 'monthly' }),
}));

let OrgKiloPassDetail: typeof OrgKiloPassDetailComponent;

beforeAll(async () => {
  ({ OrgKiloPassDetail } = await import('./OrgKiloPassDetail'));
});

beforeEach(() => {
  mockUseMutation.mockClear();
  mockInvalidateQueries.mockClear();
});

function readMutations(
  organizationId = '00000000-0000-4000-8000-000000000001'
): Map<string, MutationOptions> {
  renderToStaticMarkup(
    React.createElement(OrgKiloPassDetail, {
      organizationId,
      organizationName: 'Example Org',
    })
  );
  const mutations = new Map<string, MutationOptions>();
  for (const [options] of mockUseMutation.mock.calls) {
    mutations.set(options.mutationName, options);
  }
  return mutations;
}

function invalidatedKeys(): unknown[] {
  return mockInvalidateQueries.mock.calls.map(
    (call: unknown[]) => (call[0] as { queryKey: unknown }).queryKey
  );
}

const keysForOrganization = (organizationId: string) => ({
  detail: [['organizations', 'kiloPass', 'detail'], { input: { organizationId }, type: 'query' }],
  summary: [['organizations', 'kiloPass', 'summary'], { input: { organizationId }, type: 'query' }],
  billingHistory: [
    ['organizations', 'kiloPass', 'billingHistory'],
    { input: { organizationId }, type: 'query' },
  ],
});

describe('OrgKiloPassDetail cache invalidation', () => {
  const organizationId = '00000000-0000-4000-8000-000000000001';
  const keys = keysForOrganization(organizationId);

  it.each(['updateAllocation', 'cancel', 'resume', 'retryRun'])(
    '%s invalidates only detail and summary for the active organization',
    async mutationName => {
      const mutation = readMutations(organizationId).get(mutationName);
      if (!mutation) throw new Error(`missing mutation ${mutationName}`);

      await mutation.onSuccess?.();

      expect(invalidatedKeys()).toEqual(expect.arrayContaining([keys.detail, keys.summary]));
      expect(invalidatedKeys()).toHaveLength(2);
      expect(invalidatedKeys()).not.toContainEqual(keys.billingHistory);
      expect(invalidatedKeys()).not.toContainEqual([['organizations', 'kiloPass']]);
    }
  );

  it('reconcilePayment invalidates detail, summary, and billingHistory when activated', async () => {
    const mutation = readMutations(organizationId).get('reconcilePayment');
    if (!mutation) throw new Error('missing reconciliation mutation');

    await mutation.onSuccess?.({ activated: true });

    expect(invalidatedKeys()).toEqual(
      expect.arrayContaining([keys.detail, keys.summary, keys.billingHistory])
    );
    expect(invalidatedKeys()).toHaveLength(3);
  });

  it('reconcilePayment does not invalidate when the payment was not activated', async () => {
    const mutation = readMutations(organizationId).get('reconcilePayment');
    if (!mutation) throw new Error('missing reconciliation mutation');

    await mutation.onSuccess?.({ activated: false });

    expect(invalidatedKeys()).toEqual([]);
  });
});
