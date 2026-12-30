import { beforeEach, describe, expect, it, vi } from 'vitest';

import { INFINITE_QUERY_MAX_PAGES } from '@/lib/query/infinite-retention';
import type * as InfiniteRetentionModule from '@/lib/query/infinite-retention';
import { useTRPC } from '@/lib/trpc';

import {
  buildOrgGroupMemberSearchQueryOptions,
  type OrgGroup,
  seedOrgGroupFromList,
  useOrgGroup,
  useOrgGroupMutations,
} from './use-org-groups-queries';

type MutationOptions = {
  onSuccess?: (result: unknown, vars: unknown) => void;
};

// `useOrgGroupMutations` registers its mutations in this order:
// create, updateDetails, remove.
const capturedMutations: MutationOptions[] = [];
const invalidateQueriesMock = vi.fn(() => Promise.resolve());
const useQueryOptionsMock = vi.fn();
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const searchMembersQueryMock = vi.hoisted(() => vi.fn());

// One object for every `useQueryClient` call, so an assertion can name the
// client the hook handed the reconcile.
const findQueryMock = vi.fn();
const queryClientMock = {
  invalidateQueries: invalidateQueriesMock,
  getQueryState: vi.fn(),
  setQueryData: vi.fn(),
  getQueryCache: () => ({ find: findQueryMock }),
};

vi.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: () => ({ data: undefined }),
  useMutation: (opts: MutationOptions) => {
    capturedMutations.push(opts);
    return { mutate: vi.fn(), mutateAsync: vi.fn(), isPending: false, isError: false };
  },
  useQuery: (options: unknown) => {
    useQueryOptionsMock(options);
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
        list: {
          queryKey: (input: unknown) => ['organizations.groups.list', input],
          queryOptions: (input: unknown, options?: unknown) => ({
            queryKey: ['organizations.groups.list', input],
            ...(options as object),
          }),
        },
        get: {
          queryKey: (input: unknown) => ['organizations.groups.get', input],
          queryOptions: (input: unknown, options?: unknown) => ({
            queryKey: ['organizations.groups.get', input],
            ...(options as object),
          }),
        },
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
        create: { mutate: vi.fn() },
        updateDetails: { mutate: vi.fn() },
        delete: { mutate: vi.fn() },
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

const LIST_GROUP: OrgGroup = {
  id: 'group-1',
  organization_id: ORG_ID,
  name: 'Engineering',
  description: null,
  policies: [],
  created_by_kilo_user_id: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-01T00:00:00.000Z',
  memberIds: [],
};

function cachedListQuery(
  state: { data?: unknown; dataUpdatedAt?: number; isInvalidated?: boolean },
  isStale = false
) {
  return {
    state: { isInvalidated: false, dataUpdatedAt: 4242, ...state },
    isStale: () => isStale,
  };
}

describe('useOrgGroup seeding from the cached groups list', () => {
  beforeEach(() => {
    useQueryOptionsMock.mockClear();
    findQueryMock.mockReset();
  });

  it('seeds from a cached manager list entry with the list timestamp', () => {
    findQueryMock.mockReturnValue(
      cachedListQuery({ data: { access: 'manager', groups: [LIST_GROUP], canEdit: true } })
    );

    useOrgGroup(ORG_ID, 'group-1', true);

    const options: Record<string, unknown> = useQueryOptionsMock.mock.calls[0]?.[0];
    expect(options.initialData).toEqual({ group: LIST_GROUP });
    expect(options.initialDataUpdatedAt).toBe(4242);
    expect(options.enabled).toBe(true);
  });

  it.each([
    [
      'a stale list snapshot',
      cachedListQuery({ data: { access: 'manager', groups: [LIST_GROUP], canEdit: true } }, true),
    ],
    [
      'an invalidated list snapshot',
      cachedListQuery({
        data: { access: 'manager', groups: [LIST_GROUP], canEdit: true },
        isInvalidated: true,
      }),
    ],
    ['a member-shaped list', cachedListQuery({ data: { access: 'member', groups: [LIST_GROUP] } })],
    [
      'a list without the matching group',
      cachedListQuery({ data: { access: 'manager', groups: [{ id: 'group-2' }] } }),
    ],
    ['no cached list', undefined],
  ])('falls back to groups.get with %s', (_label, query) => {
    findQueryMock.mockReturnValue(query);

    useOrgGroup(ORG_ID, 'group-1', true);

    const options: Record<string, unknown> = useQueryOptionsMock.mock.calls[0]?.[0];
    expect(options.initialData).toBeUndefined();
    expect(options.enabled).toBe(true);
  });

  it('never seeds a create flow', () => {
    findQueryMock.mockReturnValue(
      cachedListQuery({ data: { access: 'manager', groups: [LIST_GROUP], canEdit: true } })
    );

    useOrgGroup(ORG_ID, null, true);

    const options: Record<string, unknown> = useQueryOptionsMock.mock.calls[0]?.[0];
    expect(options.initialData).toBeUndefined();
    expect(options.enabled).toBe(false);
  });
});

describe('seedOrgGroupFromList cache freshness', () => {
  const key = ['organizations.groups.get', { organizationId: ORG_ID, groupId: 'group-1' }];

  beforeEach(() => {
    queryClientMock.getQueryState.mockReset();
    queryClientMock.setQueryData.mockReset();
    invalidateQueriesMock.mockClear();
  });

  it('writes when no groups.get entry exists', () => {
    queryClientMock.getQueryState.mockReturnValue(undefined);

    seedOrgGroupFromList(queryClientMock, useTRPC(), {
      organizationId: ORG_ID,
      group: LIST_GROUP,
      updatedAt: 200,
    });

    expect(queryClientMock.setQueryData).toHaveBeenCalledWith(
      key,
      { group: LIST_GROUP },
      { updatedAt: 200 }
    );
  });

  it('keeps an invalidated entry that is newer than the list snapshot', () => {
    queryClientMock.getQueryState.mockReturnValue({
      data: { group: LIST_GROUP },
      isInvalidated: true,
      dataUpdatedAt: 500,
    });

    seedOrgGroupFromList(queryClientMock, useTRPC(), {
      organizationId: ORG_ID,
      group: LIST_GROUP,
      updatedAt: 200,
    });

    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    expect(invalidateQueriesMock).not.toHaveBeenCalled();
  });

  it('updates an older invalidated entry and preserves its invalidation', () => {
    queryClientMock.getQueryState.mockReturnValue({
      data: { group: LIST_GROUP },
      isInvalidated: true,
      dataUpdatedAt: 100,
    });

    seedOrgGroupFromList(queryClientMock, useTRPC(), {
      organizationId: ORG_ID,
      group: LIST_GROUP,
      updatedAt: 200,
    });

    expect(queryClientMock.setQueryData).toHaveBeenCalledWith(
      key,
      { group: LIST_GROUP },
      { updatedAt: 200 }
    );
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: key,
      exact: true,
      refetchType: 'none',
    });
  });

  it('writes when the existing entry is strictly older', () => {
    queryClientMock.getQueryState.mockReturnValue({
      data: { group: LIST_GROUP },
      isInvalidated: false,
      dataUpdatedAt: 100,
    });

    seedOrgGroupFromList(queryClientMock, useTRPC(), {
      organizationId: ORG_ID,
      group: LIST_GROUP,
      updatedAt: 200,
    });

    expect(queryClientMock.setQueryData).toHaveBeenCalledWith(
      key,
      { group: LIST_GROUP },
      { updatedAt: 200 }
    );
  });

  it('keeps a fresh existing entry and equal timestamps', () => {
    queryClientMock.getQueryState.mockReturnValue({
      data: { group: LIST_GROUP },
      isInvalidated: false,
      dataUpdatedAt: 200,
    });

    seedOrgGroupFromList(queryClientMock, useTRPC(), {
      organizationId: ORG_ID,
      group: LIST_GROUP,
      updatedAt: 200,
    });

    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
  });

  it('ignores a non-positive updatedAt', () => {
    seedOrgGroupFromList(queryClientMock, useTRPC(), {
      organizationId: ORG_ID,
      group: LIST_GROUP,
      updatedAt: 0,
    });

    expect(queryClientMock.getQueryState).not.toHaveBeenCalled();
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
  });
});

describe('useOrgGroupMutations audit log refresh', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    invalidateQueriesMock.mockClear();
    reconcileFirstPageMock.mockClear();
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
});
