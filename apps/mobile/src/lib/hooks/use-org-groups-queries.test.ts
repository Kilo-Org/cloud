import { beforeEach, describe, expect, it, vi } from 'vitest';

import { INFINITE_QUERY_MAX_PAGES } from '@/lib/query/infinite-retention';
import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';

import {
  buildOrgGroupMemberSearchQueryOptions,
  useOrgGroupMutations,
  useOrgGroupPolicySettings,
} from './use-org-groups-queries';

type MutationOptions = {
  onSuccess?: (result: unknown, vars: unknown) => void;
  mutationFn?: (vars: unknown) => Promise<unknown>;
};

type QueryOptions = {
  queryKey: unknown;
  enabled?: boolean;
};

// `useOrgGroupMutations` registers its mutations in this order:
// create, updateDetails, remove, setDefaultPolicy, removeDefaultPolicy.
const capturedMutations: MutationOptions[] = [];
const capturedQueries: QueryOptions[] = [];
const invalidateQueriesMock = vi.fn(() => Promise.resolve());
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const searchMembersQueryMock = vi.hoisted(() => vi.fn());
const setDefaultPolicyMutate = vi.hoisted(() => vi.fn());
const removeDefaultPolicyMutate = vi.hoisted(() => vi.fn());

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const queryClientMock = { invalidateQueries: invalidateQueriesMock };

vi.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: () => ({ data: undefined }),
  useMutation: (opts: MutationOptions) => {
    capturedMutations.push(opts);
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQuery: (opts: QueryOptions) => {
    capturedQueries.push(opts);
    return { data: undefined };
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
      groups: {
        pathFilter: () => ({ queryKey: ['organizations', 'groups'] }),
        getPolicySettings: {
          queryOptions: (input: unknown, options?: { enabled?: boolean }) => ({
            queryKey: ['organizations.groups.getPolicySettings', input],
            enabled: options?.enabled,
          }),
        },
        searchMembers: {
          queryKey: (input: unknown) => ['organizations.groups.searchMembers', input],
        },
      },
    },
  }),
  trpcClient: {
    organizations: {
      groups: {
        create: { mutate: vi.fn() },
        updateDetails: { mutate: vi.fn() },
        delete: { mutate: vi.fn() },
        setDefaultPolicy: { mutate: setDefaultPolicyMutate },
        removeDefaultPolicy: { mutate: removeDefaultPolicyMutate },
        searchMembers: { query: (...args: unknown[]) => searchMembersQueryMock(...args) },
      },
    },
  },
}));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function groupMutation(index: number): MutationOptions {
  const mutation = capturedMutations[index];
  if (!mutation) {
    throw new Error(`useOrgGroupMutations registered no mutation at index ${index}`);
  }
  return mutation;
}

const MEMBER_PAGE = {
  members: [{ id: 'user-1', name: 'Amira', email: 'amira@example.com' }],
  hasMore: true,
};

describe('buildOrgGroupMemberSearchQueryOptions offset paging', () => {
  beforeEach(() => {
    searchMembersQueryMock.mockReset();
  });

  it('requests one offset page at a time and settles while offline', async () => {
    const options = buildOrgGroupMemberSearchQueryOptions(useTRPC(), {
      organizationId: ORG_ID,
      query: 'amira',
      enabled: true,
    });

    expect(options.queryKey).toEqual([
      'organizations.groups.searchMembers',
      { organizationId: ORG_ID, query: 'amira' },
    ]);
    expect(options.initialPageParam).toBe(0);
    expect(options.enabled).toBe(true);
    expect(options.networkMode).toBe('always');
    expect(options.refetchOnReconnect).toBe(true);

    searchMembersQueryMock.mockResolvedValueOnce(MEMBER_PAGE);
    await options.queryFn({ pageParam: 2 });
    expect(searchMembersQueryMock).toHaveBeenCalledWith(
      { organizationId: ORG_ID, query: 'amira', offset: 2 },
      { signal: undefined }
    );

    expect(options.maxPages).toBe(INFINITE_QUERY_MAX_PAGES);
    expect(options.getNextPageParam(MEMBER_PAGE, [MEMBER_PAGE], 0)).toBe(1);
    // The offset uses the page's own start, so a front-trimmed page array still
    // advances from the retained last page rather than summing the pages.
    const trimmedLastPage = {
      members: [
        { id: 'user-2', name: 'Béla', email: 'bela@example.com' },
        { id: 'user-3', name: 'Céline', email: 'celine@example.com' },
      ],
      hasMore: true,
    };
    expect(options.getNextPageParam(trimmedLastPage, [MEMBER_PAGE, MEMBER_PAGE], 50)).toBe(52);
    expect(
      options.getNextPageParam({ ...MEMBER_PAGE, hasMore: false }, [MEMBER_PAGE], 0)
    ).toBeUndefined();
  });

  it('stays disabled without an organization while keeping the offline policy', () => {
    const options = buildOrgGroupMemberSearchQueryOptions(useTRPC(), {
      organizationId: null,
      query: '',
      enabled: true,
    });

    expect(options.enabled).toBe(false);
    expect(options.networkMode).toBe('always');
  });
});

describe('useOrgGroupPolicySettings', () => {
  beforeEach(() => {
    capturedQueries.length = 0;
  });

  it('reads the policy settings only for an enabled organization', () => {
    useOrgGroupPolicySettings(ORG_ID, true);
    expect(capturedQueries).toEqual([
      {
        queryKey: ['organizations.groups.getPolicySettings', { organizationId: ORG_ID }],
        enabled: true,
      },
    ]);
  });

  it('stays disabled without an enabled organization', () => {
    useOrgGroupPolicySettings(null, false);
    expect(capturedQueries.at(-1)?.enabled).toBe(false);
  });
});

describe('useOrgGroupMutations audit log refresh', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    invalidateQueriesMock.mockClear();
    reconcileFirstPageMock.mockClear();
    setDefaultPolicyMutate.mockClear();
    removeDefaultPolicyMutate.mockClear();
  });

  it('create refreshes the audit log page one beside the groups invalidation', () => {
    useOrgGroupMutations(ORG_ID);
    groupMutation(0).onSuccess?.({}, {});

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    // The invalidation this hook already made stays exactly as it was.
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'groups'],
    });
  });

  it('updateDetails shares the same refresh', () => {
    useOrgGroupMutations(ORG_ID);
    groupMutation(1).onSuccess?.({}, {});

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'groups'],
    });
  });

  it('remove shares the same refresh', () => {
    useOrgGroupMutations(ORG_ID);
    groupMutation(2).onSuccess?.({}, {});

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'groups'],
    });
  });

  it('setDefaultPolicy shares the same refresh and posts the policy', async () => {
    const policy = {
      type: 'model_access' as const,
      data: { mode: 'all' as const },
    };
    useOrgGroupMutations(ORG_ID);
    await groupMutation(3).mutationFn?.({ policy });
    groupMutation(3).onSuccess?.({}, {});

    expect(setDefaultPolicyMutate).toHaveBeenCalledExactlyOnceWith({
      organizationId: ORG_ID,
      policy,
    });
    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'groups'],
    });
  });

  it('removeDefaultPolicy shares the same refresh and posts the policy type', async () => {
    useOrgGroupMutations(ORG_ID);
    await groupMutation(4).mutationFn?.({ policyType: 'model_access' });
    groupMutation(4).onSuccess?.({}, {});

    expect(removeDefaultPolicyMutate).toHaveBeenCalledExactlyOnceWith({
      organizationId: ORG_ID,
      policyType: 'model_access',
    });
    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'groups'],
    });
  });
});
