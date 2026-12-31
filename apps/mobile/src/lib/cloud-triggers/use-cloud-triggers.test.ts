import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { INFINITE_QUERY_MAX_PAGES } from '@/lib/query/infinite-retention';

import { TRIGGERS_PAGE_SIZE, useCloudTriggers, useTriggerMutations } from './use-cloud-triggers';

type MutationOptions = {
  onMutate?: (input: { triggerId: string; isActive?: boolean }) => Promise<unknown>;
  onError?: (error: Error, input: unknown, context: unknown) => void;
  onSettled?: () => void;
};

type InfiniteQueryOptions = {
  queryKey?: unknown;
  enabled?: boolean;
  maxPages?: number;
  refetchOnMount?: boolean;
  refetchOnReconnect?: boolean;
  networkMode?: string;
  getNextPageParam?: (lastPage: { id: string; createdAt: string }[], pages: unknown[]) => unknown;
  select?: (data: {
    pages: { triggerId: string; targetType: string }[][];
    pageParams: unknown[];
  }) => { pages: { triggerId: string; targetType: string }[][]; pageParams: unknown[] };
};

// useTriggerMutations registers its mutations in this order:
// setActive, remove, invoke.
const capturedMutations: MutationOptions[] = [];
const capturedInfiniteOptions: InfiniteQueryOptions[] = [];
const infiniteQueryOptionsMock = vi.hoisted(() =>
  vi.fn((input: unknown, options: Record<string, unknown>) => ({
    queryKey: ['webhookTriggers', 'list', input, { type: 'infinite' }],
    ...options,
  }))
);
const invalidateQueriesMock = vi.fn();
const toastErrorMock = vi.hoisted(() => vi.fn());
const announceMock = vi.hoisted(() => vi.fn());

const getQueryCacheMock = vi.fn(() => ({
  findAll: vi.fn(() => []),
  find: vi.fn(() => undefined),
}));
const queryClientMock = {
  invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args),
  getQueryCache: (...args: unknown[]) => getQueryCacheMock(...(args as [])),
  cancelQueries: vi.fn(),
  getQueryData: vi.fn(),
  setQueryData: vi.fn(),
  removeQueries: vi.fn(),
};

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => {
    capturedMutations.push(options);
    return options;
  },
  useInfiniteQuery: (options: InfiniteQueryOptions) => {
    capturedInfiniteOptions.push(options);
    return options;
  },
  useQuery: vi.fn(),
  useQueryClient: () => queryClientMock,
}));

vi.mock('sonner-native', () => ({
  toast: { error: toastErrorMock },
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: announceMock },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    webhookTriggers: {
      list: {
        queryKey: (input: unknown) => ['webhookTriggers', 'list', input],
        infiniteQueryKey: (input: unknown) => [
          'webhookTriggers',
          'list',
          input,
          { type: 'infinite' },
        ],
        infiniteQueryOptions: infiniteQueryOptionsMock,
        pathFilter: () => ({ queryKey: ['webhookTriggers', 'list'] }),
      },
      get: {
        queryKey: (input: unknown) => ['webhookTriggers', 'get', input],
      },
      listRequests: {
        pathFilter: () => ({ queryKey: ['webhookTriggers', 'listRequests'] }),
      },
      update: { mutationOptions: (options: MutationOptions) => options },
      delete: { mutationOptions: (options: MutationOptions) => options },
      invoke: { mutationOptions: (options: MutationOptions) => options },
    },
  }),
}));

describe('useTriggerMutations error announcements', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    capturedInfiniteOptions.length = 0;
    infiniteQueryOptionsMock.mockClear();
    invalidateQueriesMock.mockReset();
    toastErrorMock.mockReset();
    announceMock.mockReset();
    queryClientMock.cancelQueries.mockReset();
    queryClientMock.getQueryData.mockReset();
    queryClientMock.setQueryData.mockReset();
    queryClientMock.removeQueries.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows and announces a failed active toggle', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not update trigger';

    capturedMutations[0]?.onError?.(new Error(message), {}, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });

  it('shows and announces a failed delete', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not delete trigger';

    capturedMutations[1]?.onError?.(new Error(message), undefined, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });

  it('shows and announces a failed invoke', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not run trigger';

    capturedMutations[2]?.onError?.(new Error(message), undefined, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });
});

describe('useCloudTriggers pagination', () => {
  beforeEach(() => {
    capturedInfiniteOptions.length = 0;
    infiniteQueryOptionsMock.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('requests every target and drops legacy KiloClaw rows', () => {
    useCloudTriggers(undefined, true);

    const options = capturedInfiniteOptions[0];
    const rows = [
      { triggerId: 'new-workspace', targetType: 'cloud_agent' },
      { triggerId: 'existing-chat', targetType: 'cloud_agent_chat' },
      { triggerId: 'legacy-claw', targetType: 'kiloclaw_chat' },
    ];
    expect(options?.select?.({ pages: [rows], pageParams: [undefined] })).toEqual({
      pages: [
        [
          { triggerId: 'new-workspace', targetType: 'cloud_agent' },
          { triggerId: 'existing-chat', targetType: 'cloud_agent_chat' },
        ],
      ],
      pageParams: [undefined],
    });
  });

  const pageOf = (length: number) =>
    Array.from({ length }, (_, index) => ({
      id: `row-${index}`,
      createdAt: `2026-01-01 00:00:00.${String(index).padStart(6, '0')}+00`,
    }));

  it('requests one lookahead row and bounds retained pages', () => {
    useCloudTriggers(undefined, true);

    expect(infiniteQueryOptionsMock).toHaveBeenCalledWith(
      {
        withEditability: true,
        order: 'desc',
        limit: TRIGGERS_PAGE_SIZE + 1,
      },
      {
        enabled: true,
        select: expect.any(Function),
        refetchOnMount: false,
        refetchOnReconnect: false,
        networkMode: 'always',
        getNextPageParam: expect.any(Function),
      }
    );
    const options = capturedInfiniteOptions[0];
    expect(options?.maxPages).toBe(INFINITE_QUERY_MAX_PAGES);
    expect(options?.networkMode).toBe('always');
    expect(options?.refetchOnMount).toBe(false);
    expect(options?.refetchOnReconnect).toBe(false);

    const nextPage = options?.getNextPageParam;
    expect(nextPage?.(pageOf(TRIGGERS_PAGE_SIZE + 1), [{}])).toBe(
      `2026-01-01 00:00:00.000024+00|row-${TRIGGERS_PAGE_SIZE - 1}`
    );
    expect(nextPage?.(pageOf(TRIGGERS_PAGE_SIZE), [{}])).toBeUndefined();
    const fullPages = Array.from({ length: INFINITE_QUERY_MAX_PAGES }, () => ({}));
    expect(nextPage?.(pageOf(TRIGGERS_PAGE_SIZE + 1), fullPages)).toBeUndefined();
  });

  it('includes the organization in the list input and query key', () => {
    const organizationId = '00000000-0000-4000-8000-000000000003';
    useCloudTriggers(organizationId, false);

    expect(infiniteQueryOptionsMock).toHaveBeenCalledWith(
      {
        organizationId,
        withEditability: true,
        order: 'desc',
        limit: TRIGGERS_PAGE_SIZE + 1,
      },
      {
        enabled: false,
        select: expect.any(Function),
        refetchOnMount: false,
        refetchOnReconnect: false,
        networkMode: 'always',
        getNextPageParam: expect.any(Function),
      }
    );
    expect(capturedInfiniteOptions[0]?.queryKey).toEqual([
      'webhookTriggers',
      'list',
      {
        organizationId,
        withEditability: true,
        order: 'desc',
        limit: TRIGGERS_PAGE_SIZE + 1,
      },
      { type: 'infinite' },
    ]);
  });
});

describe('useTriggerMutations optimistic infinite list updates', () => {
  const rowA = { id: 'row-a', triggerId: 'trigger-a', isActive: true };
  const rowB = { id: 'row-b', triggerId: 'trigger-b', isActive: false };
  const rowC = { id: 'row-c', triggerId: 'trigger-c', isActive: false };

  beforeEach(() => {
    capturedMutations.length = 0;
    toastErrorMock.mockReset();
    announceMock.mockReset();
    queryClientMock.cancelQueries.mockReset();
    queryClientMock.getQueryData.mockReset();
    queryClientMock.setQueryData.mockReset();
    queryClientMock.removeQueries.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('updates only the matching row across infinite-query pages', async () => {
    type TriggerRow = { id: string; triggerId: string; isActive: boolean };
    const previous: { pages: TriggerRow[][]; pageParams: unknown[] } = {
      pages: [[rowA, rowB], [rowC]],
      pageParams: [undefined, 'row-b'],
    };
    const captured: { updated?: typeof previous } = {};
    queryClientMock.getQueryData.mockReturnValue(previous);
    queryClientMock.setQueryData.mockImplementation(
      (_key: unknown, updater: (data: typeof previous) => typeof previous) => {
        captured.updated = updater(previous);
      }
    );

    useTriggerMutations(null, undefined);
    await capturedMutations[0]?.onMutate?.({ triggerId: 'trigger-b', isActive: true });

    expect(queryClientMock.getQueryData).toHaveBeenCalledWith([
      'webhookTriggers',
      'list',
      {
        withEditability: true,
        order: 'desc',
        limit: TRIGGERS_PAGE_SIZE + 1,
      },
      { type: 'infinite' },
    ]);
    expect(captured.updated?.pages).toEqual([[rowA, { ...rowB, isActive: true }], [rowC]]);
    expect(captured.updated?.pages[0]?.[0]).toBe(rowA);
    expect(captured.updated?.pages[1]?.[0]).toBe(rowC);
  });

  it('rolls back only when the mutation generation is still latest', async () => {
    const previous = {
      pages: [[rowA, rowB]],
      pageParams: [undefined],
    };
    queryClientMock.getQueryData.mockReturnValue(previous);
    queryClientMock.setQueryData.mockReturnValue(undefined);

    useTriggerMutations(null, undefined);
    const first = await capturedMutations[0]?.onMutate?.({
      triggerId: 'trigger-b',
      isActive: true,
    });
    const second = await capturedMutations[0]?.onMutate?.({
      triggerId: 'trigger-b',
      isActive: false,
    });
    queryClientMock.setQueryData.mockClear();

    capturedMutations[0]?.onError?.(new Error('stale failure'), {}, first);
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();

    capturedMutations[0]?.onError?.(new Error('latest failure'), {}, second);
    expect(queryClientMock.setQueryData).toHaveBeenCalledWith(expect.any(Array), previous);
  });
});

describe('useTriggerMutations list settling', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    invalidateQueriesMock.mockReset();
    getQueryCacheMock.mockClear();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('reconciles page one instead of invalidating every retained page', () => {
    useTriggerMutations(null, undefined);
    const options = capturedMutations[0];

    options?.onSettled?.();

    expect(getQueryCacheMock).toHaveBeenCalledTimes(1);
    expect(invalidateQueriesMock).toHaveBeenCalledWith({
      queryKey: ['webhookTriggers', 'list'],
      refetchType: 'none',
    });
    expect(invalidateQueriesMock).not.toHaveBeenCalledWith({
      queryKey: ['webhookTriggers', 'list'],
    });
  });
});
