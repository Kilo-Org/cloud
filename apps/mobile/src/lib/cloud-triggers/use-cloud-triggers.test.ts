import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTRPC } from '@/lib/trpc';

import { type CloudTriggerListRow } from './trigger-draft';
import {
  flattenTriggerListPages,
  TRIGGERS_LIST_PAGE_SIZE,
  TRIGGERS_LIST_REQUEST_SIZE,
} from './trigger-list-pagination';
import {
  buildTriggerListQueryOptions,
  isTriggerListRetentionLimited,
  TRIGGERS_LIST_MAX_PAGES,
  useTriggerMutations,
} from './use-cloud-triggers';

type MutationOptions = {
  onMutate?: (input: TriggerToggleInput) => Promise<{
    generation: number;
    previous: unknown;
  }>;
  onError?: (error: Error, input: unknown, context: unknown) => void;
  onSettled?: () => void;
};

type TriggerToggleInput = {
  triggerId: string;
  isActive: boolean;
  organizationId?: string;
};

const listQueryMock = vi.hoisted(() => vi.fn());
const reconcileFirstPageMock = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const mutationOptions = vi.hoisted(() => {
  const captured: ({ procedure?: string } & MutationOptions)[] = [];
  const useMutation = vi.fn((options: { procedure?: string } & MutationOptions) => {
    captured.push(options);
    return { mutate: vi.fn(), isPending: false };
  });
  return { captured, useMutation };
});
const cache = new Map<string, unknown>();
const queryClientMock = vi.hoisted(() => ({
  cancelQueries: vi.fn(() => Promise.resolve(undefined)),
  getQueryData: vi.fn((key: unknown) => cache.get(JSON.stringify(key))),
  setQueryData: vi.fn((key: unknown, update: unknown) => {
    const cacheKey = JSON.stringify(key);
    const next =
      typeof update === 'function'
        ? (update as (previous: unknown) => unknown)(cache.get(cacheKey))
        : update;
    if (next !== undefined) {
      cache.set(cacheKey, next);
    }
    return next;
  }),
  removeQueries: vi.fn(),
  invalidateQueries: vi.fn(() => Promise.resolve(undefined)),
}));
const announceErrorMock = vi.hoisted(() => vi.fn());
const listKey = vi.hoisted(() => {
  const key = [['webhookTriggers', 'list'], { type: 'query' }] as const;
  return key;
});
const trpcMock = vi.hoisted(() => ({
  webhookTriggers: {
    list: {
      queryKey: (input: unknown) => [...listKey, input],
      pathFilter: () => ({ queryKey: listKey }),
    },
    update: {
      mutationOptions: (options: MutationOptions) => ({ ...options, procedure: 'update' }),
    },
    delete: {
      mutationOptions: (options: MutationOptions) => ({ ...options, procedure: 'delete' }),
    },
    invoke: {
      mutationOptions: (options: MutationOptions) => ({ ...options, procedure: 'invoke' }),
    },
    get: { queryKey: (input: unknown) => ['webhookTriggers', 'get', input] },
    listRequests: { pathFilter: () => ({ queryKey: [['webhookTriggers', 'listRequests']] }) },
  },
}));

vi.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: vi.fn(),
  useMutation: (options: MutationOptions) => mutationOptions.useMutation(options),
  useQuery: vi.fn(),
  useQueryClient: () => queryClientMock,
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => trpcMock,
  trpcClient: {
    webhookTriggers: {
      list: { query: (...args: unknown[]) => listQueryMock(...args) },
    },
  },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: announceErrorMock, warning: vi.fn() },
}));
vi.mock('@/lib/query/infinite-retention', async importOriginal => ({
  ...(await importOriginal<object>()),
  reconcileFirstPage: reconcileFirstPageMock,
}));

function row(index: number): CloudTriggerListRow {
  return {
    id: `row-${index}`,
    triggerId: `trigger-${index}`,
    targetType: 'cloud_agent',
    githubRepo: null,
    kiloclawInstanceId: null,
    isActive: index % 2 === 0,
    activationMode: 'webhook',
    cronExpression: null,
    cronTimezone: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    inboundUrl: `https://Inbound.example/trigger-${index}`,
    canEdit: true,
    canEditReason: null,
  };
}

function pageOf(count: number, start = 0): CloudTriggerListRow[] {
  return Array.from({ length: count }, (_, index) => row(start + index));
}

beforeEach(() => {
  listQueryMock.mockReset();
  reconcileFirstPageMock.mockClear();
  mutationOptions.captured.length = 0;
  mutationOptions.useMutation.mockClear();
  queryClientMock.cancelQueries.mockClear();
  queryClientMock.getQueryData.mockClear();
  queryClientMock.setQueryData.mockClear();
  queryClientMock.removeQueries.mockClear();
  queryClientMock.invalidateQueries.mockClear();
  announceErrorMock.mockReset();
  cache.clear();
});

afterEach(() => {
  cache.clear();
});

describe('buildTriggerListQueryOptions offset paging', () => {
  it('requests one probe row past the display page at the requested offset', async () => {
    listQueryMock.mockResolvedValueOnce(pageOf(TRIGGERS_LIST_REQUEST_SIZE));
    const options = buildTriggerListQueryOptions(useTRPC(), 'org-1', true);

    expect(options.queryKey).toEqual([
      ...listKey,
      { organizationId: 'org-1', targetType: 'cloud_agent', withEditability: true },
    ]);
    expect(options.initialPageParam).toBe(0);
    expect(options.enabled).toBe(true);
    expect(options.maxPages).toBe(TRIGGERS_LIST_MAX_PAGES);
    expect(TRIGGERS_LIST_PAGE_SIZE).toBe(50);
    expect(TRIGGERS_LIST_REQUEST_SIZE).toBe(51);

    const controller = new AbortController();
    await options.queryFn({ pageParam: 100, signal: controller.signal });

    expect(listQueryMock).toHaveBeenCalledWith(
      {
        organizationId: 'org-1',
        targetType: 'cloud_agent',
        withEditability: true,
        limit: TRIGGERS_LIST_REQUEST_SIZE,
        offset: 100,
      },
      { signal: controller.signal }
    );
  });

  it('advances by the display page only while the probe row is present', () => {
    const options = buildTriggerListQueryOptions(useTRPC(), undefined, false);
    const fullPage = pageOf(TRIGGERS_LIST_REQUEST_SIZE);

    expect(options.enabled).toBe(false);
    expect(options.getNextPageParam(fullPage, [fullPage], 50)).toBe(100);
    expect(options.getNextPageParam(pageOf(TRIGGERS_LIST_PAGE_SIZE), [], 0)).toBeUndefined();
    expect(options.getNextPageParam([], [], 0)).toBeUndefined();

    const retainedPages = Array.from({ length: TRIGGERS_LIST_MAX_PAGES }, () => fullPage);
    expect(options.getNextPageParam(fullPage, retainedPages, 1000)).toBeUndefined();
  });
});

describe('flattenTriggerListPages', () => {
  it('hides probe rows and deduplicates ids across pages', () => {
    const firstPage = pageOf(TRIGGERS_LIST_REQUEST_SIZE);
    const secondPage = [row(49), row(51)];

    const rows = flattenTriggerListPages([firstPage, secondPage]);

    expect(rows.map(item => item.id)).toEqual([
      ...Array.from({ length: TRIGGERS_LIST_PAGE_SIZE }, (_, index) => `row-${index}`),
      'row-51',
    ]);
  });
});

describe('isTriggerListRetentionLimited', () => {
  it('reports a cap only when the retained pages reach the bound with a probe row', () => {
    const fullPage = pageOf(TRIGGERS_LIST_REQUEST_SIZE);
    const finalPage = pageOf(TRIGGERS_LIST_PAGE_SIZE);
    const cappedPages = Array.from({ length: TRIGGERS_LIST_MAX_PAGES }, () => fullPage);

    expect(isTriggerListRetentionLimited(cappedPages)).toBe(true);
    expect(isTriggerListRetentionLimited([...cappedPages.slice(0, -1), finalPage])).toBe(false);
    expect(isTriggerListRetentionLimited(cappedPages.slice(0, -1))).toBe(false);
  });
});

describe('useTriggerMutations list cache updates', () => {
  it('optimistically toggles rows across every cached page and rolls back on failure', async () => {
    const queryOptions = buildTriggerListQueryOptions(useTRPC(), 'org-1', true);
    const initial = {
      pages: [pageOf(2), [row(0), row(2)]],
      pageParams: [0, 50],
    };
    cache.set(JSON.stringify(queryOptions.queryKey), initial);

    useTriggerMutations(null, 'org-1');
    const update = mutationOptions.captured.find(options => options.procedure === 'update');
    if (!update?.onMutate || !update.onError) {
      throw new Error('missing update mutation options');
    }
    const input = { triggerId: 'trigger-0', isActive: false, organizationId: 'org-1' };

    const context = await update.onMutate(input);
    const updated = cache.get(JSON.stringify(queryOptions.queryKey)) as typeof initial;

    expect(updated.pageParams).toEqual([0, 50]);
    expect(updated.pages[0]?.[0]).toMatchObject({ triggerId: 'trigger-0', isActive: false });
    expect(updated.pages[0]?.[1]).toMatchObject({ triggerId: 'trigger-1', isActive: false });
    expect(updated.pages[1]?.[0]).toMatchObject({ triggerId: 'trigger-0', isActive: false });
    expect(updated.pages[1]?.[1]).toMatchObject({ triggerId: 'trigger-2', isActive: true });
    expect(queryClientMock.cancelQueries).toHaveBeenCalledWith({
      queryKey: queryOptions.queryKey,
    });

    update.onError(new Error('toggle failed'), input, context);

    expect(cache.get(JSON.stringify(queryOptions.queryKey))).toEqual(initial);
    expect(announceErrorMock).toHaveBeenCalledWith('toggle failed');
  });

  it('settles the list by reconciling page one instead of invalidating every page', () => {
    useTriggerMutations(null, 'org-1');
    const update = mutationOptions.captured.find(options => options.procedure === 'update');
    if (!update?.onSettled) {
      throw new Error('missing update mutation options');
    }

    update.onSettled();

    expect(reconcileFirstPageMock).toHaveBeenCalledWith(
      queryClientMock,
      trpcMock.webhookTriggers.list.pathFilter().queryKey
    );
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalledWith(
      trpcMock.webhookTriggers.list.pathFilter()
    );
  });

  it('does not roll back a newer toggle when an older toggle fails', async () => {
    const queryOptions = buildTriggerListQueryOptions(useTRPC(), 'org-1', true);
    const initial = { pages: [pageOf(1)], pageParams: [0] };
    cache.set(JSON.stringify(queryOptions.queryKey), initial);

    useTriggerMutations(null, 'org-1');
    const update = mutationOptions.captured.find(options => options.procedure === 'update');
    if (!update?.onMutate || !update.onError) {
      throw new Error('missing update mutation options');
    }

    const first = await update.onMutate({
      triggerId: 'trigger-0',
      isActive: false,
      organizationId: 'org-1',
    });
    await update.onMutate({
      triggerId: 'trigger-0',
      isActive: true,
      organizationId: 'org-1',
    });

    queryClientMock.setQueryData.mockClear();
    update.onError(
      new Error('older failure'),
      { triggerId: 'trigger-0', isActive: false, organizationId: 'org-1' },
      first
    );

    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    const afterOlderFailure = cache.get(JSON.stringify(queryOptions.queryKey)) as typeof initial;
    expect(afterOlderFailure.pages[0]?.[0]).toMatchObject({ isActive: true });
  });
});

describe('useTriggerMutations error announcements', () => {
  it.each([
    ['update', 'Could not update trigger'],
    ['delete', 'Could not delete trigger'],
    ['invoke', 'Could not run trigger'],
  ])('announces a failed %s mutation', (procedure, message) => {
    useTriggerMutations(null, undefined);
    const mutation = mutationOptions.captured.find(options => options.procedure === procedure);
    if (!mutation?.onError) {
      throw new Error(`missing ${procedure} mutation options`);
    }

    mutation.onError(new Error(message), {}, undefined);

    expect(announceErrorMock).toHaveBeenCalledWith(message);
  });
});
