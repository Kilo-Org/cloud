import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CLOUD_TRIGGER_LIST_PAGE_SIZE,
  cloudTriggerListInput,
  useCloudTriggers,
  useTriggerMutations,
} from './use-cloud-triggers';
import { type CloudTriggerListRow } from './trigger-draft';

type MutationInput = { triggerId: string; isActive?: boolean };
type MutationContext = { generation: number; previousIsActive?: boolean };
type MutationOptions = {
  onMutate?: (input: MutationInput) => Promise<MutationContext>;
  onError?: (error: Error, input: MutationInput, context: MutationContext | undefined) => void;
};

type InfiniteQueryOptions = {
  queryKey: unknown;
  initialPageParam: unknown;
  queryFn: (context: { pageParam: number; signal: AbortSignal }) => Promise<unknown>;
  getNextPageParam: (
    lastPage: CloudTriggerListRow[],
    pages: CloudTriggerListRow[][],
    lastPageParam: number
  ) => number | undefined;
  maxPages: number;
  refetchOnMount: boolean;
  refetchOnReconnect: boolean;
  enabled: boolean;
};

// useTriggerMutations registers its mutations in this order:
// setActive, remove, invoke.
const capturedMutations: MutationOptions[] = [];
const invalidateQueriesMock = vi.fn();
const toastErrorMock = vi.hoisted(() => vi.fn());
const announceMock = vi.hoisted(() => vi.fn());
const useInfiniteQueryMock = vi.hoisted(() => vi.fn());
const listQueryMock = vi.hoisted(() => vi.fn());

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
  useInfiniteQuery: (...args: unknown[]) => useInfiniteQueryMock(...args),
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
  trpcClient: {
    webhookTriggers: {
      list: { query: (...args: unknown[]) => listQueryMock(...args) },
    },
  },
  useTRPC: () => ({
    webhookTriggers: {
      list: {
        queryKey: (input: unknown) => ['webhookTriggers', 'list', input],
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

function makeRow(triggerId: string, isActive: boolean): CloudTriggerListRow {
  return {
    id: `row-${triggerId}`,
    triggerId,
    targetType: 'cloud_agent',
    githubRepo: null,
    kiloclawInstanceId: null,
    isActive,
    activationMode: 'webhook',
    cronExpression: null,
    cronTimezone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    inboundUrl: `https://Inbound.example/${triggerId}`,
    canEdit: true,
    canEditReason: null,
  };
}

let listCache: { pages: CloudTriggerListRow[][]; pageParams: number[] } | undefined = undefined;
const readListCache = () => listCache;

beforeEach(() => {
  capturedMutations.length = 0;
  invalidateQueriesMock.mockReset();
  toastErrorMock.mockReset();
  announceMock.mockReset();
  useInfiniteQueryMock.mockReset();
  listQueryMock.mockReset();
  queryClientMock.cancelQueries.mockReset().mockResolvedValue(undefined);
  queryClientMock.removeQueries.mockReset();
  listCache = undefined;
  queryClientMock.getQueryData.mockReset().mockImplementation(() => listCache);
  queryClientMock.setQueryData.mockReset().mockImplementation((_key: unknown, updater: unknown) => {
    listCache =
      typeof updater === 'function'
        ? (updater as (data: typeof listCache) => typeof listCache)(listCache)
        : (updater as typeof listCache);
    return listCache;
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useCloudTriggers pagination', () => {
  it('requests pages by offset, stops at the page size and caps retained pages', async () => {
    useCloudTriggers('org-1', true);
    const options = useInfiniteQueryMock.mock.calls.at(-1)?.[0] as InfiniteQueryOptions;
    const signal = new AbortController().signal;

    expect(options.queryKey).toEqual([
      'webhookTriggers',
      'list',
      cloudTriggerListInput('org-1', 0),
    ]);
    expect(options.initialPageParam).toBe(0);
    expect(options.maxPages).toBe(5);
    expect(options.refetchOnMount).toBe(false);
    expect(options.refetchOnReconnect).toBe(false);
    expect(options.enabled).toBe(true);

    await options.queryFn({ pageParam: 50, signal });
    expect(listQueryMock).toHaveBeenCalledWith(
      {
        organizationId: 'org-1',
        targetType: 'cloud_agent',
        withEditability: true,
        limit: CLOUD_TRIGGER_LIST_PAGE_SIZE,
        offset: 50,
      },
      { signal }
    );

    const fullPage = Array.from({ length: CLOUD_TRIGGER_LIST_PAGE_SIZE }, (_, index) =>
      makeRow(`trigger-${index}`, true)
    );
    const shortPage = fullPage.slice(0, CLOUD_TRIGGER_LIST_PAGE_SIZE - 1);

    expect(options.getNextPageParam(fullPage, [fullPage], 0)).toBe(CLOUD_TRIGGER_LIST_PAGE_SIZE);
    expect(options.getNextPageParam(fullPage, [fullPage], 50)).toBe(
      50 + CLOUD_TRIGGER_LIST_PAGE_SIZE
    );
    expect(options.getNextPageParam(shortPage, [fullPage], 0)).toBeUndefined();
    expect(
      options.getNextPageParam(
        fullPage,
        Array.from({ length: 5 }, () => fullPage),
        CLOUD_TRIGGER_LIST_PAGE_SIZE * 4
      )
    ).toBeUndefined();
  });
});

describe('useTriggerMutations error announcements', () => {
  it('shows and announces a failed active toggle', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not update trigger';

    capturedMutations[0]?.onError?.(new Error(message), { triggerId: 'trigger-a' }, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });

  it('shows and announces a failed delete', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not delete trigger';

    capturedMutations[1]?.onError?.(new Error(message), { triggerId: 'trigger-a' }, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });

  it('shows and announces a failed invoke', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not run trigger';

    capturedMutations[2]?.onError?.(new Error(message), { triggerId: 'trigger-a' }, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });
});

describe('useTriggerMutations optimistic active toggle', () => {
  it('rolls back only the toggled row and keeps pages fetched while the toggle was in flight', async () => {
    const firstPage = [makeRow('trigger-a', true), makeRow('trigger-b', false)];
    const fetchedPage = [makeRow('trigger-c', false)];
    listCache = { pages: [firstPage], pageParams: [0] };
    useTriggerMutations(null, undefined);
    const options = capturedMutations[0];

    const context = await options?.onMutate?.({ triggerId: 'trigger-a', isActive: false });

    expect(readListCache()?.pages[0]?.map(row => row.isActive)).toEqual([false, false]);

    listCache = { pages: [...(readListCache()?.pages ?? []), fetchedPage], pageParams: [0, 50] };

    options?.onError?.(
      new Error('Could not update trigger'),
      { triggerId: 'trigger-a', isActive: false },
      context
    );

    expect(readListCache()?.pages).toHaveLength(2);
    expect(readListCache()?.pages[0]?.map(row => [row.triggerId, row.isActive])).toEqual([
      ['trigger-a', true],
      ['trigger-b', false],
    ]);
    expect(readListCache()?.pages[1]).toEqual(fetchedPage);
  });
});
