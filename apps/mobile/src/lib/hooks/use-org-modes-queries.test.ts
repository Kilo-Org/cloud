import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';

import { useOrgModeMutations } from './use-org-modes-queries';

type MutationOptions = {
  onSuccess?: (result: unknown, vars: unknown) => void;
  mutationFn?: (input: { modeId: string; preserveRoute?: boolean }) => Promise<unknown>;
};

// `useOrgModeMutations` registers its mutations in this order:
// create, update, remove.
const capturedMutations: MutationOptions[] = [];
const invalidateQueriesMock = vi.fn(() => Promise.resolve());
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const deleteMutateMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const queryClientMock = { invalidateQueries: invalidateQueriesMock };

vi.mock('@tanstack/react-query', () => ({
  useMutation: (opts: MutationOptions) => {
    capturedMutations.push(opts);
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQueryClient: () => queryClientMock,
}));

// The real module stays loaded (its probe never runs here); only the reconcile
// is replaced, so it records the call instead of touching a query cache this
// suite never builds.
vi.mock('@/lib/query/infinite-retention', async importOriginal => {
  const actual = await importOriginal<typeof InfiniteRetentionModule>();
  return { ...actual, reconcileFirstPage: reconcileFirstPageMock };
});

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      modes: {
        pathFilter: () => ({ queryKey: ['organizations', 'modes'] }),
      },
    },
  }),
  trpcClient: {
    organizations: {
      modes: {
        create: { mutate: vi.fn() },
        update: { mutate: vi.fn() },
        delete: { mutate: deleteMutateMock },
      },
    },
  },
}));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function modeMutation(index: number): MutationOptions {
  const mutation = capturedMutations[index];
  if (!mutation) {
    throw new Error(`useOrgModeMutations registered no mutation at index ${index}`);
  }
  return mutation;
}

describe('useOrgModeMutations audit log refresh', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    invalidateQueriesMock.mockClear();
    reconcileFirstPageMock.mockClear();
    deleteMutateMock.mockClear();
  });

  it('create refreshes the audit log page one beside the modes invalidation', () => {
    useOrgModeMutations(ORG_ID);
    modeMutation(0).onSuccess?.({}, {});

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    // The invalidation this hook already made stays exactly as it was.
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'modes'],
    });
  });

  it('update shares the same refresh', () => {
    useOrgModeMutations(ORG_ID);
    modeMutation(1).onSuccess?.({}, {});

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'modes'],
    });
  });

  it('remove shares the same refresh', () => {
    useOrgModeMutations(ORG_ID);
    modeMutation(2).onSuccess?.({}, {});

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'modes'],
    });
  });

  it('keeps the route when reverting an overridden built-in mode', async () => {
    useOrgModeMutations(ORG_ID);
    await modeMutation(2).mutationFn?.({ modeId: 'mode-1', preserveRoute: true });

    expect(deleteMutateMock).toHaveBeenCalledExactlyOnceWith({
      organizationId: ORG_ID,
      modeId: 'mode-1',
      preserve_route: true,
    });
  });

  it('omits preserve_route when deleting a custom mode', async () => {
    useOrgModeMutations(ORG_ID);
    await modeMutation(2).mutationFn?.({ modeId: 'mode-1' });

    expect(deleteMutateMock).toHaveBeenCalledExactlyOnceWith({
      organizationId: ORG_ID,
      modeId: 'mode-1',
    });
  });
});
