import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildCloudTriggersQueryOptions,
  CLOUD_TRIGGERS_MAX_PAGES,
  CLOUD_TRIGGERS_PAGE_SIZE,
  flattenCloudTriggers,
  useTriggerMutations,
} from './use-cloud-triggers';
import { type CloudTriggerListRow } from './trigger-draft';

type PagingOptions = {
  input: Record<string, unknown>;
  enabled?: boolean;
  initialCursor?: number;
  maxPages: number;
  getNextPageParam: (
    lastPage: CloudTriggerListRow[],
    pages: CloudTriggerListRow[][],
    lastPageParam: number | null
  ) => number | undefined;
};

type SetActiveOptions = {
  onMutate: (input: { triggerId: string; isActive: boolean }) => Promise<{
    generation: number;
    previous: unknown;
  }>;
  onError: (
    error: Error,
    input: { triggerId: string; isActive: boolean },
    context: { generation: number; previous: unknown } | undefined
  ) => void;
};

const mocks = vi.hoisted(() => {
  const cache = new Map<string, unknown>();
  const mutationOptions: unknown[] = [];
  return {
    cache,
    mutationOptions,
    cancelQueries: vi.fn(),
    invalidateQueries: vi.fn(),
    removeQueries: vi.fn(),
    getQueryData: vi.fn((key: unknown) => cache.get(JSON.stringify(key))),
    setQueryData: vi.fn((key: unknown, updater: unknown) => {
      const cacheKey = JSON.stringify(key);
      if (typeof updater === 'function') {
        cache.set(cacheKey, (updater as (previous: unknown) => unknown)(cache.get(cacheKey)));
        return;
      }
      cache.set(cacheKey, updater);
    }),
  };
});

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: unknown) => {
    mocks.mutationOptions.push(options);
    return { mutate: vi.fn() };
  },
  useQuery: vi.fn(),
  useInfiniteQuery: vi.fn(),
  useQueryClient: () => ({
    cancelQueries: mocks.cancelQueries,
    invalidateQueries: mocks.invalidateQueries,
    removeQueries: mocks.removeQueries,
    getQueryData: mocks.getQueryData,
    setQueryData: mocks.setQueryData,
  }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    webhookTriggers: {
      list: {
        infiniteQueryOptions: (input: unknown, options: object) => ({ ...options, input }),
        infiniteQueryKey: (input: unknown) => ['webhookTriggers', 'list', input],
        pathFilter: () => ({ queryKey: ['webhookTriggers', 'list'] }),
      },
      update: { mutationOptions: (options: object) => options },
      delete: { mutationOptions: (options: object) => options },
      invoke: { mutationOptions: (options: object) => options },
      get: { queryKey: (input: unknown) => ['webhookTriggers', 'get', input] },
      listRequests: { pathFilter: () => ({ queryKey: ['webhookTriggers', 'listRequests'] }) },
    },
  }),
}));

vi.mock('sonner-native', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn() },
}));

function triggerRow(id: string, triggerId: string, isActive: boolean): CloudTriggerListRow {
  return {
    id,
    triggerId,
    targetType: 'cloud_agent',
    githubRepo: 'owner/repo',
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

function buildOptions(enabled = true): PagingOptions {
  const infiniteQueryOptions = vi.fn((input: unknown, options: object) => ({
    ...options,
    input,
  }));
  const trpc: unknown = {
    webhookTriggers: { list: { infiniteQueryOptions } },
  };
  return buildCloudTriggersQueryOptions(
    trpc as Parameters<typeof buildCloudTriggersQueryOptions>[0],
    undefined,
    enabled
  ) as unknown as PagingOptions;
}

beforeEach(() => {
  mocks.cache.clear();
  mocks.mutationOptions.length = 0;
});

describe('buildCloudTriggersQueryOptions', () => {
  it('requests one probe row past the page and bounds retained pages', () => {
    const options = buildOptions(false);

    expect(options.input).toEqual({
      targetType: 'cloud_agent',
      withEditability: true,
      limit: CLOUD_TRIGGERS_PAGE_SIZE + 1,
    });
    expect(options.enabled).toBe(false);
    expect(options.initialCursor).toBe(0);
    expect(options.maxPages).toBe(CLOUD_TRIGGERS_MAX_PAGES);
  });

  it('continues from the last offset only while the probe row and retention budget allow it', () => {
    const { getNextPageParam } = buildOptions();
    const probePage = Array.from({ length: CLOUD_TRIGGERS_PAGE_SIZE + 1 }, (_, index) =>
      triggerRow(`row-${index}`, `trigger-${index}`, true)
    );
    const exactPage = probePage.slice(0, CLOUD_TRIGGERS_PAGE_SIZE);

    expect(getNextPageParam(probePage, [probePage], 60)).toBe(60 + CLOUD_TRIGGERS_PAGE_SIZE);
    expect(getNextPageParam(exactPage, [exactPage], 0)).toBeUndefined();
    expect(
      getNextPageParam(
        probePage,
        Array.from({ length: CLOUD_TRIGGERS_MAX_PAGES }, () => probePage),
        0
      )
    ).toBeUndefined();
  });
});

describe('flattenCloudTriggers', () => {
  it('flattens pages and deduplicates repeated ids across page boundaries', () => {
    const first = triggerRow('row-1', 'trigger-1', true);
    const second = triggerRow('row-2', 'trigger-2', false);
    const repeatedProbe = { ...first, isActive: false };

    expect(flattenCloudTriggers([[first, second], [repeatedProbe]])).toEqual([first, second]);
    expect(flattenCloudTriggers(undefined)).toEqual([]);
  });
});

describe('useTriggerMutations', () => {
  it('updates every retained page optimistically and rolls back only the owning mutation', async () => {
    const listKey = JSON.stringify([
      'webhookTriggers',
      'list',
      {
        targetType: 'cloud_agent',
        withEditability: true,
        limit: CLOUD_TRIGGERS_PAGE_SIZE + 1,
      },
    ]);
    const pageOne = [triggerRow('row-1', 'trigger-1', true)];
    const pageTwo = [triggerRow('row-2', 'trigger-2', false)];
    const previous = { pages: [pageOne, pageTwo], pageParams: [0, CLOUD_TRIGGERS_PAGE_SIZE] };
    mocks.cache.set(listKey, previous);

    useTriggerMutations(null, undefined);
    const setActive = mocks.mutationOptions[0] as SetActiveOptions;

    const first = await setActive.onMutate({ triggerId: 'trigger-2', isActive: true });
    expect(mocks.cache.get(listKey)).toEqual({
      pages: [pageOne, [{ ...pageTwo[0], isActive: true }]],
      pageParams: previous.pageParams,
    });

    const second = await setActive.onMutate({ triggerId: 'trigger-1', isActive: false });
    setActive.onError(new Error('first failed'), { triggerId: 'trigger-2', isActive: true }, first);
    expect(mocks.cache.get(listKey)).toEqual({
      pages: [[{ ...pageOne[0], isActive: false }], [{ ...pageTwo[0], isActive: true }]],
      pageParams: previous.pageParams,
    });

    setActive.onError(
      new Error('second failed'),
      { triggerId: 'trigger-1', isActive: false },
      second
    );
    expect(mocks.cache.get(listKey)).toEqual({
      pages: [pageOne, [{ ...pageTwo[0], isActive: true }]],
      pageParams: previous.pageParams,
    });
  });
});
