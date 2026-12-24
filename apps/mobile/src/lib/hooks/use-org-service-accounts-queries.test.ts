import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';

import { useOrgServiceAccountMutations } from './use-org-service-accounts-queries';

type MutationOptions = {
  onSuccess?: (result: unknown, vars: unknown) => void;
  onError?: (error: unknown) => void;
  scope?: { id: string };
};

// `useOrgServiceAccountMutations` registers create, update, setStatus, remove.
const capturedMutations: MutationOptions[] = [];
const invalidateQueriesMock = vi.fn(() => Promise.resolve());
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const errorToastMock = vi.hoisted(() => vi.fn());

const queryClientMock = { invalidateQueries: invalidateQueriesMock };
const listFilter = { queryKey: ['organizations', 'serviceAccounts', 'list', 'org-1'] };

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    capturedMutations.push(opts);
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQueryClient: () => queryClientMock,
}));

vi.mock('@/lib/query/infinite-retention', async importOriginal => {
  const actual = await importOriginal<typeof InfiniteRetentionModule>();
  return { ...actual, reconcileFirstPage: reconcileFirstPageMock };
});

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: errorToastMock, success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      serviceAccounts: {
        list: {
          queryFilter: () => listFilter,
        },
      },
    },
  }),
  trpcClient: {
    organizations: {
      serviceAccounts: {
        create: { mutate: vi.fn() },
        update: { mutate: vi.fn() },
        setStatus: { mutate: vi.fn() },
        delete: { mutate: vi.fn() },
      },
    },
  },
}));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function mutation(index: number): MutationOptions {
  const captured = capturedMutations[index];
  if (!captured) {
    throw new Error(`useOrgServiceAccountMutations registered no mutation at index ${index}`);
  }
  return captured;
}

describe('useOrgServiceAccountMutations refresh and scope', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    invalidateQueriesMock.mockClear();
    reconcileFirstPageMock.mockClear();
    errorToastMock.mockClear();
  });

  it.each([0, 1, 2, 3])(
    'mutation %d invalidates the account list, reconciles the audit log and serializes by organization',
    index => {
      useOrgServiceAccountMutations(ORG_ID);
      const current = mutation(index);
      expect(current.scope).toEqual({ id: `organization-service-accounts:${ORG_ID}` });

      current.onSuccess?.({}, {});

      expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith(listFilter);
      expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
        'organizations.auditLogs.list',
        ORG_ID,
      ]);
    }
  );

  it.each([0, 1, 2, 3])('mutation %d surfaces a localized error through the toast', index => {
    useOrgServiceAccountMutations(ORG_ID);
    const current = mutation(index);
    current.onError?.({ data: { code: 'NOT_FOUND', message: 'Service account not found' } });
    expect(errorToastMock).toHaveBeenCalledOnce();
    // The mapped copy, never the raw English server sentence.
    expect(errorToastMock.mock.calls[0]?.[0]).not.toBe('Service account not found');
  });
});
