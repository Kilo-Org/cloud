import { beforeEach, describe, expect, it, vi } from 'vitest';

import { INFINITE_QUERY_MAX_PAGES } from '@/lib/query/infinite-retention';
import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';

import {
  buildOrgGroupMemberSearchQueryOptions,
  useOrgGroupMutations,
} from './use-org-groups-queries';

type MutationOptions = {
  mutationFn?: (input: unknown) => Promise<unknown> | unknown;
  onSuccess?: (result: unknown, vars: unknown) => void;
};

// `useOrgGroupMutations` registers its mutations in this order:
// create, updateDetails, remove, setPolicy, setDefaultPolicy, removeDefaultPolicy.
const capturedMutations: MutationOptions[] = [];
const invalidateQueriesMock = vi.fn(() => Promise.resolve());
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const searchMembersQueryMock = vi.hoisted(() => vi.fn());
const groupApiMocks = vi.hoisted(() => ({
  create: vi.fn(() => Promise.resolve()),
  updateDetails: vi.fn(() => Promise.resolve()),
  delete: vi.fn(() => Promise.resolve()),
  setPolicy: vi.fn(() => Promise.resolve()),
  setDefaultPolicy: vi.fn(() => Promise.resolve()),
  removeDefaultPolicy: vi.fn(() => Promise.resolve()),
}));

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const queryClientMock = { invalidateQueries: invalidateQueriesMock };

vi.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: () => ({ data: undefined }),
  useMutation: (opts: MutationOptions) => {
    capturedMutations.push(opts);
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQuery: () => ({ data: undefined }),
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
        searchMembers: {
          queryKey: (input: unknown) => ['organizations.groups.searchMembers', input],
        },
      },
    },
  }),
  trpcClient: {
    organizations: {
      groups: {
        create: { mutate: groupApiMocks.create },
        updateDetails: { mutate: groupApiMocks.updateDetails },
        delete: { mutate: groupApiMocks.delete },
        setPolicy: { mutate: groupApiMocks.setPolicy },
        setDefaultPolicy: { mutate: groupApiMocks.setDefaultPolicy },
        removeDefaultPolicy: { mutate: groupApiMocks.removeDefaultPolicy },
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

describe('useOrgGroupMutations audit log refresh', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    invalidateQueriesMock.mockClear();
    reconcileFirstPageMock.mockClear();
    for (const spy of Object.values(groupApiMocks)) {
      spy.mockClear();
    }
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

  it.each([3, 4, 5])('the appended policy mutation at %i shares the same refresh', index => {
    useOrgGroupMutations(ORG_ID);
    groupMutation(index).onSuccess?.({}, {});

    expect(reconcileFirstPageMock).toHaveBeenCalledExactlyOnceWith(queryClientMock, [
      'organizations.auditLogs.list',
      ORG_ID,
    ]);
    expect(invalidateQueriesMock).toHaveBeenCalledExactlyOnceWith({
      queryKey: ['organizations', 'groups'],
    });
  });

  it('updateDetails forwards a null policy to clear the policy and omits an unchanged one', async () => {
    useOrgGroupMutations(ORG_ID);
    const updateDetails = groupMutation(1);

    await updateDetails.mutationFn?.({
      groupId: 'group-1',
      name: 'Workshop',
      description: null,
      userIds: ['user-1'],
      modelPolicy: null,
    });
    expect(groupApiMocks.updateDetails).toHaveBeenLastCalledWith({
      organizationId: ORG_ID,
      groupId: 'group-1',
      name: 'Workshop',
      description: null,
      userIds: ['user-1'],
      modelPolicy: null,
    });

    await updateDetails.mutationFn?.({
      groupId: 'group-1',
      name: 'Workshop',
      description: null,
      userIds: ['user-1'],
    });
    expect(groupApiMocks.updateDetails).toHaveBeenLastCalledWith({
      organizationId: ORG_ID,
      groupId: 'group-1',
      name: 'Workshop',
      description: null,
      userIds: ['user-1'],
    });
  });

  it('routes setPolicy, setDefaultPolicy and removeDefaultPolicy to their procedures', async () => {
    useOrgGroupMutations(ORG_ID);
    const policy = {
      type: 'model_access' as const,
      data: { mode: 'all' as const },
    };

    await groupMutation(3).mutationFn?.({ groupId: 'group-1', policy });
    await groupMutation(4).mutationFn?.({ policy });
    await groupMutation(5).mutationFn?.({ policyType: 'model_access' });

    expect(groupApiMocks.setPolicy).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      groupId: 'group-1',
      policy,
    });
    expect(groupApiMocks.setDefaultPolicy).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      policy,
    });
    expect(groupApiMocks.removeDefaultPolicy).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      policyType: 'model_access',
    });
  });
});
