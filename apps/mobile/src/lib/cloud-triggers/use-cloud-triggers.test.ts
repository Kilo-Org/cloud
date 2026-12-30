import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { INFINITE_QUERY_MAX_PAGES } from '@/lib/query/infinite-retention';

import { TRIGGERS_PAGE_SIZE, useCloudTriggers, useTriggerMutations } from './use-cloud-triggers';

type MutationOptions = {
  onMutate?: (input: { triggerId: string; isActive?: boolean }) => Promise<unknown>;
  onError?: (error: Error, input: unknown, context: unknown) => void;
};

type InfiniteQueryOptions = {
  queryKey?: unknown;
  enabled?: boolean;
  maxPages?: number;
  getNextPageParam?: (lastPage: { id: string }[], pages: unknown[]) => unknown;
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

const queryClientMock = {
  invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args),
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

  const pageOf = (length: number) => Array.from({ length }, (_, index) => ({ id: `row-${index}` }));

  it('requests one lookahead row and bounds retained pages', () => {
    useCloudTriggers(undefined, true);

    expect(infiniteQueryOptionsMock).toHaveBeenCalledWith(
      {
        targetType: 'cloud_agent',
        withEditability: true,
        limit: TRIGGERS_PAGE_SIZE + 1,
      },
      { enabled: true, getNextPageParam: expect.any(Function) }
    );
    const options = capturedInfiniteOptions[0];
    expect(options?.maxPages).toBe(INFINITE_QUERY_MAX_PAGES);

    const nextPage = options?.getNextPageParam;
    expect(nextPage?.(pageOf(TRIGGERS_PAGE_SIZE + 1), [{}])).toBe(`row-${TRIGGERS_PAGE_SIZE - 1}`);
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
        targetType: 'cloud_agent',
        withEditability: true,
        limit: TRIGGERS_PAGE_SIZE + 1,
      },
      { enabled: false, getNextPageParam: expect.any(Function) }
    );
    expect(capturedInfiniteOptions[0]?.queryKey).toEqual([
      'webhookTriggers',
      'list',
      {
        organizationId,
        targetType: 'cloud_agent',
        withEditability: true,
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
        targetType: 'cloud_agent',
        withEditability: true,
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
