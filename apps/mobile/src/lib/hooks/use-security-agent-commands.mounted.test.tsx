// P1-G-51b mounted wiring tests for `useSecurityAgentCommands`: both batch
// query shapes stay mounted unconditionally with `enabled` gating, the primary
// batch carries the first 100 ids with the overflow chunked into additional
// bounded batch queries, the batch keeps React Query's reconnect/mount refetch
// defaults, and the old-server fallback engages only on the procedure-missing
// signature.

import { createElement } from 'react';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetBatchProcedureAvailabilityForTests,
  useSecurityAgentCommands,
} from './use-security-agent-commands';
import { makeCommand } from './use-security-agent-commands.test-helpers';

type QueryOptions = {
  queryKey?: unknown;
  enabled?: boolean;
  refetchInterval?: (query: { state: { data?: unknown } }) => unknown;
  refetchOnReconnect?: unknown;
  refetchOnMount?: unknown;
};

const useQueryMock = vi.hoisted(() => vi.fn());
const useQueriesMock = vi.hoisted(() => vi.fn());
const queryClientMock = vi.hoisted(() => ({
  getQueryData: vi.fn(),
  setQueryData: vi.fn(),
  invalidateQueries: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: useQueryMock,
  useQueries: useQueriesMock,
  useQueryClient: () => queryClientMock,
}));

const invalidationQueryKeys = [
  'listFindings',
  'getFinding',
  'getAnalysis',
  'getAnalysisCapacity',
  'getStats',
  'getDashboardStats',
  'getLastSyncTime',
  'getRepositories',
  'getRepositoryCount',
  'getPermissionStatus',
  'getConfig',
] as const;

function makeInvalidationKeyStubs() {
  return Object.fromEntries(
    invalidationQueryKeys.map(name => [name, { queryKey: (input?: unknown) => [name, input] }])
  );
}

const trpcStub = {
  securityAgent: {
    listActiveCommands: {
      queryOptions: () => ({ queryKey: ['securityAgent', 'listActiveCommands'] }),
    },
    getCommandStatus: {
      queryOptions: (input: { commandId: string }) => ({
        queryKey: ['securityAgent', 'getCommandStatus', input],
      }),
    },
    getCommandStatuses: {
      queryOptions: (input: { commandIds: string[] }) => ({
        queryKey: ['securityAgent', 'getCommandStatuses', input],
      }),
    },
    ...makeInvalidationKeyStubs(),
  },
  organizations: {
    securityAgent: {
      listActiveCommands: {
        queryOptions: (input: { organizationId: string }) => ({
          queryKey: ['organizations', 'securityAgent', 'listActiveCommands', input],
        }),
      },
      getCommandStatus: {
        queryOptions: (input: { organizationId: string; commandId: string }) => ({
          queryKey: ['organizations', 'securityAgent', 'getCommandStatus', input],
        }),
      },
      getCommandStatuses: {
        queryOptions: (input: { organizationId: string; commandIds: string[] }) => ({
          queryKey: ['organizations', 'securityAgent', 'getCommandStatuses', input],
        }),
      },
      ...makeInvalidationKeyStubs(),
    },
  },
};

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => trpcStub,
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/query/schedule-cache-maintenance', () => ({ scheduleCacheMaintenance: vi.fn() }));

const ORG_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

let trackedIdsFixture: string[] = [];
let batchErrorFixture: unknown = null;
let overflowBatchErrorFixture: unknown = null;
let activeListFixture: unknown[] | undefined = [];
let activeListUpdatedAtFixture = 0;
let activeListErrorUpdatedAtFixture = 0;
let batchStatusFixture: unknown[] | undefined = undefined;
let batchUpdatedAtFixture = 0;
let batchErrorUpdatedAtFixture = 0;
let overflowStatusFixture: unknown[] | undefined = undefined;
let overflowUpdatedAtFixture = 0;
let overflowErrorUpdatedAtFixture = 0;
let perCommandStatusFixture: unknown | undefined = undefined;
let perCommandUpdatedAtFixture = 0;
let perCommandErrorUpdatedAtFixture = 0;
const useQueryOptions: QueryOptions[] = [];
const useQueriesOptions: { queries: QueryOptions[] }[] = [];
const queryStore = new Map<string, unknown>();
const publishedActivities: {
  scope: string;
  syncRunning: boolean;
  updatedAt: number;
  readFailedAt: number;
}[] = [];

function storeKey(key: unknown): string {
  return JSON.stringify(key);
}

function latestActivity(scope: string) {
  return publishedActivities.findLast(activity => activity.scope === scope);
}

function isSyncActivityKey(key: unknown): key is readonly [string, string] {
  return Array.isArray(key) && key[0] === 'security-agent-sync-activity';
}

function makeIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `id-${i}`);
}

function isTrackedIdsKey(key: unknown): boolean {
  return Array.isArray(key) && key[0] === 'security-agent-command-ids';
}

function trackedIdsInStore(scope: string): string[] | undefined {
  return queryStore.get(storeKey(['security-agent-command-ids', scope])) as string[] | undefined;
}

function processedIdsInStore(scope: string): string[] | undefined {
  return queryStore.get(storeKey(['security-agent-processed-command-ids', scope])) as
    | string[]
    | undefined;
}

function isBatchKey(key: unknown, scope: 'personal' | 'org'): boolean {
  if (!Array.isArray(key)) {
    return false;
  }
  if (scope === 'personal') {
    return key[0] === 'securityAgent' && key[1] === 'getCommandStatuses';
  }
  return (
    key[0] === 'organizations' && key[1] === 'securityAgent' && key[2] === 'getCommandStatuses'
  );
}

function batchQueryOptions(scope: 'personal' | 'org'): QueryOptions | undefined {
  const matches = useQueryOptions.filter(opts => isBatchKey(opts.queryKey, scope));
  return matches.at(-1);
}

function isActiveListKey(key: unknown, scope: 'personal' | 'org'): boolean {
  if (!Array.isArray(key)) {
    return false;
  }
  if (scope === 'personal') {
    return key[0] === 'securityAgent' && key[1] === 'listActiveCommands';
  }
  return (
    key[0] === 'organizations' && key[1] === 'securityAgent' && key[2] === 'listActiveCommands'
  );
}

function activeListQueryOptions(scope: 'personal' | 'org'): QueryOptions | undefined {
  const matches = useQueryOptions.filter(opts => isActiveListKey(opts.queryKey, scope));
  return matches.at(-1);
}

function overflowBatchQueries(): QueryOptions[] {
  return useQueriesOptions.at(-2)?.queries ?? [];
}

function perCommandQueries(): QueryOptions[] {
  return useQueriesOptions.at(-1)?.queries ?? [];
}

function batchCommandIds(options: QueryOptions | undefined): string[] {
  if (!Array.isArray(options?.queryKey)) {
    return [];
  }
  const input = options.queryKey.at(-1) as { commandIds?: string[] } | undefined;
  return input?.commandIds ?? [];
}

function Probe({ scope }: Readonly<{ scope: string }>) {
  useSecurityAgentCommands(scope);
  return null;
}

function mount(scope: string): void {
  act(() => {
    TestRenderer.create(createElement(Probe, { scope }));
  });
}

beforeEach(() => {
  _resetBatchProcedureAvailabilityForTests();
  trackedIdsFixture = [];
  batchErrorFixture = null;
  overflowBatchErrorFixture = null;
  activeListFixture = [];
  activeListUpdatedAtFixture = 0;
  activeListErrorUpdatedAtFixture = 0;
  batchStatusFixture = undefined;
  batchUpdatedAtFixture = 0;
  batchErrorUpdatedAtFixture = 0;
  overflowStatusFixture = undefined;
  overflowUpdatedAtFixture = 0;
  overflowErrorUpdatedAtFixture = 0;
  perCommandStatusFixture = undefined;
  perCommandUpdatedAtFixture = 0;
  perCommandErrorUpdatedAtFixture = 0;
  useQueryOptions.length = 0;
  useQueriesOptions.length = 0;
  queryStore.clear();
  publishedActivities.length = 0;
  queryClientMock.getQueryData.mockImplementation((key: unknown) => queryStore.get(storeKey(key)));
  queryClientMock.setQueryData.mockImplementation((key: unknown, updater: unknown) => {
    const store = storeKey(key);
    const previous = queryStore.get(store);
    const next =
      typeof updater === 'function' ? (updater as (old: unknown) => unknown)(previous) : updater;
    queryStore.set(store, next);
    if (isSyncActivityKey(key) && previous !== next) {
      const activity = next as {
        syncRunning: boolean;
        updatedAt: number;
        readFailedAt: number;
      };
      publishedActivities.push({
        scope: key[1],
        syncRunning: activity.syncRunning,
        updatedAt: activity.updatedAt,
        readFailedAt: activity.readFailedAt,
      });
    }
    return next;
  });
  queryClientMock.invalidateQueries.mockClear();
  vi.mocked(announcingToast.error).mockClear();
  vi.mocked(announcingToast.success).mockClear();
  vi.mocked(announcingToast.warning).mockClear();

  useQueryMock.mockImplementation((options: QueryOptions) => {
    useQueryOptions.push(options);
    const key = options.queryKey;
    if (isTrackedIdsKey(key)) {
      const stored = queryStore.get(storeKey(key));
      const data = stored === undefined ? trackedIdsFixture : (stored as string[]);
      return {
        data,
        error: null,
        isError: false,
        dataUpdatedAt: 0,
        errorUpdatedAt: 0,
        state: { data },
      };
    }
    if (isActiveListKey(key, 'personal') || isActiveListKey(key, 'org')) {
      return {
        data: activeListFixture,
        error: null,
        isError: false,
        dataUpdatedAt: activeListUpdatedAtFixture,
        errorUpdatedAt: activeListErrorUpdatedAtFixture,
        state: { data: activeListFixture },
      };
    }
    if (isBatchKey(key, 'personal') || isBatchKey(key, 'org')) {
      return {
        data: batchStatusFixture,
        error: batchErrorFixture,
        isError: batchErrorFixture !== null,
        dataUpdatedAt: batchUpdatedAtFixture,
        errorUpdatedAt: batchErrorUpdatedAtFixture,
        state: { data: batchStatusFixture },
      };
    }
    return {
      data: undefined,
      error: null,
      isError: false,
      dataUpdatedAt: 0,
      errorUpdatedAt: 0,
      state: { data: undefined },
    };
  });

  useQueriesMock.mockImplementation((options: { queries: QueryOptions[] }) => {
    useQueriesOptions.push(options);
    return options.queries.map(queryOptions => {
      const isOverflowBatch =
        isBatchKey(queryOptions.queryKey, 'personal') || isBatchKey(queryOptions.queryKey, 'org');
      if (isOverflowBatch) {
        return {
          data: overflowStatusFixture,
          error: overflowBatchErrorFixture,
          isError: overflowBatchErrorFixture !== null,
          dataUpdatedAt: overflowUpdatedAtFixture,
          errorUpdatedAt: overflowErrorUpdatedAtFixture,
          state: { data: overflowStatusFixture },
        };
      }
      return {
        data: perCommandStatusFixture,
        error: null,
        isError: false,
        dataUpdatedAt: perCommandUpdatedAtFixture,
        errorUpdatedAt: perCommandErrorUpdatedAtFixture,
        state: { data: perCommandStatusFixture },
      };
    });
  });
});

describe('useSecurityAgentCommands (batch observer wiring)', () => {
  it('mounts both batch query shapes with enabled gating (no conditional hook call)', () => {
    trackedIdsFixture = makeIds(3);
    mount('personal');

    expect(batchQueryOptions('personal')?.enabled).toBe(true);
    expect(batchQueryOptions('org')?.enabled).toBe(false);
  });

  it('enables the organization batch shape for an org scope', () => {
    trackedIdsFixture = makeIds(2);
    mount(ORG_ID);

    expect(batchQueryOptions('personal')?.enabled).toBe(false);
    expect(batchQueryOptions('org')?.enabled).toBe(true);
  });

  it('keeps React Query reconnect/mount refetch defaults on the batch query', () => {
    trackedIdsFixture = makeIds(2);
    mount('personal');

    const batch = batchQueryOptions('personal');
    expect(batch?.refetchOnReconnect).not.toBe(false);
    expect(batch?.refetchOnMount).not.toBe(false);
  });

  it('does not interval-poll listActiveCommands for personal or organization scopes', () => {
    trackedIdsFixture = makeIds(2);
    mount('personal');

    expect(activeListQueryOptions('personal')?.enabled).toBe(true);
    expect(activeListQueryOptions('org')?.enabled).toBe(false);
    expect(activeListQueryOptions('personal')?.refetchInterval).toBe(false);
    expect(activeListQueryOptions('org')?.refetchInterval).toBe(false);
    expect(
      batchQueryOptions('personal')?.refetchInterval?.({
        state: { data: [{ status: 'accepted' }] },
      })
    ).toBe(3000);

    useQueryOptions.length = 0;
    mount(ORG_ID);

    expect(activeListQueryOptions('personal')?.enabled).toBe(false);
    expect(activeListQueryOptions('org')?.enabled).toBe(true);
    expect(activeListQueryOptions('personal')?.refetchInterval).toBe(false);
    expect(activeListQueryOptions('org')?.refetchInterval).toBe(false);
    expect(
      batchQueryOptions('org')?.refetchInterval?.({
        state: { data: [{ status: 'accepted' }] },
      })
    ).toBe(3000);
  });

  it('polls the batch until the first status arrives and while a returned command is active', () => {
    trackedIdsFixture = makeIds(1);
    mount('personal');

    const refetchInterval = batchQueryOptions('personal')?.refetchInterval;
    expect(refetchInterval?.({ state: { data: [] } })).toBe(false);
    expect(refetchInterval?.({ state: { data: undefined } })).toBe(3000);
    expect(refetchInterval?.({ state: { data: [{ status: 'accepted' }] } })).toBe(3000);
  });

  it('sends 100 ids to the primary batch and chunks the overflow into batch queries', () => {
    trackedIdsFixture = makeIds(150);
    mount('personal');

    expect(batchCommandIds(batchQueryOptions('personal'))).toHaveLength(100);

    const overflowBatches = overflowBatchQueries();
    expect(overflowBatches).toHaveLength(1);
    expect(batchCommandIds(overflowBatches[0])).toEqual(makeIds(150).slice(100));
    expect(perCommandQueries()).toHaveLength(0);
  });

  it('chunks more than 200 ids into multiple 100-id overflow batches', () => {
    trackedIdsFixture = makeIds(250);
    mount(ORG_ID);

    expect(batchCommandIds(batchQueryOptions('org'))).toEqual(makeIds(250).slice(0, 100));
    const overflowBatches = overflowBatchQueries();
    expect(overflowBatches.map(options => batchCommandIds(options).length)).toEqual([100, 50]);
    expect(batchCommandIds(overflowBatches[1])).toEqual(makeIds(250).slice(200));
    expect(perCommandQueries()).toHaveLength(0);
  });

  it('polls overflow batches until the first status arrives and while a returned command is active', () => {
    trackedIdsFixture = makeIds(150);
    mount('personal');

    const refetchInterval = overflowBatchQueries()[0]?.refetchInterval;
    expect(refetchInterval?.({ state: { data: [] } })).toBe(false);
    expect(refetchInterval?.({ state: { data: undefined } })).toBe(3000);
    expect(refetchInterval?.({ state: { data: [{ status: 'succeeded' }] } })).toBe(false);
    expect(refetchInterval?.({ state: { data: [{ status: 'accepted' }] } })).toBe(3000);
  });

  it('disables the batch and runs no overflow or per-command queries with no tracked ids', () => {
    trackedIdsFixture = [];
    mount('personal');

    expect(batchQueryOptions('personal')?.enabled).toBe(false);
    expect(overflowBatchQueries()).toHaveLength(0);
    expect(perCommandQueries()).toHaveLength(0);
  });

  it('engages the per-command fallback only on the primary procedure-missing signature', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');

    // The fallback effect flushes inside the mount act: the batch disables and
    // the per-command queries cover every tracked id.
    expect(batchQueryOptions('personal')?.enabled).toBe(false);
    expect(overflowBatchQueries()).toHaveLength(0);
    expect(perCommandQueries()).toHaveLength(3);
    const perCommandRefetchInterval = perCommandQueries()[0]?.refetchInterval;
    expect(perCommandRefetchInterval?.({ state: { data: undefined } })).toBe(3000);
    expect(
      perCommandRefetchInterval?.({ state: { data: makeCommand({ status: 'succeeded' }) } })
    ).toBe(false);
  });

  it('engages the fallback when an overflow batch reports the procedure-missing signature', () => {
    trackedIdsFixture = makeIds(150);
    overflowBatchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');

    expect(batchQueryOptions('personal')?.enabled).toBe(false);
    expect(overflowBatchQueries()).toHaveLength(0);
    expect(perCommandQueries()).toHaveLength(150);
  });

  it('does not engage the fallback on a bare NOT_FOUND', () => {
    trackedIdsFixture = makeIds(150);
    batchErrorFixture = {
      message: 'Security Agent command not found',
      data: { code: 'NOT_FOUND' },
    };
    overflowBatchErrorFixture = {
      message: 'Security Agent command not found',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');

    expect(batchQueryOptions('personal')?.enabled).toBe(true);
    expect(overflowBatchQueries()).toHaveLength(1);
    expect(perCommandQueries()).toHaveLength(0);
  });

  it('publishes an active sync observed in the primary batch status poll', () => {
    trackedIdsFixture = ['cmd-1'];
    activeListUpdatedAtFixture = 100;
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    batchUpdatedAtFixture = 200;
    mount('personal');

    expect(latestActivity('personal')).toEqual({
      scope: 'personal',
      syncRunning: true,
      updatedAt: 200,
      readFailedAt: 0,
    });
  });

  it('keeps syncRunning false for active non-sync commands', () => {
    trackedIdsFixture = ['cmd-1'];
    batchStatusFixture = [
      makeCommand({ id: 'cmd-1', commandType: 'dismiss_finding', status: 'accepted' }),
    ];
    batchUpdatedAtFixture = 250;
    mount('personal');

    expect(latestActivity('personal')).toMatchObject({ syncRunning: false, updatedAt: 250 });

    trackedIdsFixture = [];
    activeListFixture = [
      makeCommand({ id: 'cmd-2', commandType: 'start_analysis', status: 'running' }),
    ];
    activeListUpdatedAtFixture = 300;
    mount(ORG_ID);
    expect(latestActivity(ORG_ID)).toMatchObject({ syncRunning: false, updatedAt: 300 });
  });

  it('lets a polled terminal status supersede a stale active-list sync entry', () => {
    trackedIdsFixture = ['cmd-1'];
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 100;
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'succeeded' })];
    batchUpdatedAtFixture = 200;
    mount('personal');

    expect(latestActivity('personal')).toMatchObject({
      syncRunning: false,
      updatedAt: 200,
    });
  });

  it('publishes an active sync recovered from listActiveCommands before any poll answers', () => {
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 150;
    mount('personal');

    expect(latestActivity('personal')).toMatchObject({
      syncRunning: true,
      updatedAt: 150,
    });
  });

  it('keeps polling a failed initial status fetch while the recovered active list reports a sync', () => {
    trackedIdsFixture = ['cmd-1'];
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 150;
    batchStatusFixture = undefined;
    batchErrorFixture = new Error('status fetch failed');
    batchErrorUpdatedAtFixture = 200;
    mount('personal');

    expect(latestActivity('personal')).toMatchObject({
      syncRunning: true,
      updatedAt: 150,
      readFailedAt: 200,
    });
    expect(batchQueryOptions('personal')?.refetchInterval?.({ state: { data: undefined } })).toBe(
      3000
    );
  });

  it('derives sync activity from overflow batch and per-command fallback polls', () => {
    trackedIdsFixture = makeIds(150);
    overflowStatusFixture = [
      makeCommand({ id: 'id-100', commandType: 'sync', status: 'accepted' }),
    ];
    overflowUpdatedAtFixture = 400;
    overflowErrorUpdatedAtFixture = 50;
    mount('personal');

    expect(latestActivity('personal')).toMatchObject({
      syncRunning: true,
      updatedAt: 400,
      readFailedAt: 50,
    });

    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    batchErrorUpdatedAtFixture = 450;
    perCommandStatusFixture = makeCommand({
      id: 'id-0',
      commandType: 'sync',
      status: 'running',
    });
    perCommandUpdatedAtFixture = 500;
    perCommandErrorUpdatedAtFixture = 60;
    mount(ORG_ID);

    expect(latestActivity(ORG_ID)).toMatchObject({
      syncRunning: true,
      updatedAt: 500,
      readFailedAt: 60,
    });
  });

  it('lets a later per-command fallback status supersede a stale batch entry for the same id', () => {
    trackedIdsFixture = ['cmd-1'];
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    batchUpdatedAtFixture = 100;
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    batchErrorUpdatedAtFixture = 150;
    perCommandStatusFixture = makeCommand({
      id: 'cmd-1',
      commandType: 'sync',
      status: 'succeeded',
    });
    perCommandUpdatedAtFixture = 200;
    mount('personal');

    expect(latestActivity('personal')).toMatchObject({
      syncRunning: false,
      updatedAt: 200,
      readFailedAt: 0,
    });
  });

  it('keeps updatedAt and readFailedAt monotonic after tracked ids are cleared', () => {
    trackedIdsFixture = ['cmd-1'];
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    batchUpdatedAtFixture = 700;
    batchErrorUpdatedAtFixture = 800;
    mount('personal');

    expect(latestActivity('personal')).toMatchObject({
      syncRunning: true,
      updatedAt: 700,
      readFailedAt: 800,
    });

    trackedIdsFixture = [];
    batchStatusFixture = undefined;
    batchUpdatedAtFixture = 0;
    batchErrorUpdatedAtFixture = 0;
    activeListFixture = [];
    activeListUpdatedAtFixture = 0;
    mount('personal');

    expect(latestActivity('personal')).toMatchObject({
      syncRunning: false,
      updatedAt: 700,
      readFailedAt: 800,
    });
  });

  it('excludes a processed terminal sync from a stale active-list entry after tracked ids clear', () => {
    trackedIdsFixture = ['cmd-1'];
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 100;
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'succeeded' })];
    batchUpdatedAtFixture = 200;
    const mounted = { current: null as ReturnType<typeof TestRenderer.create> | null };
    act(() => {
      mounted.current = TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });
    expect(latestActivity('personal')).toMatchObject({
      syncRunning: false,
      updatedAt: 200,
    });

    trackedIdsFixture = [];
    batchStatusFixture = undefined;
    batchUpdatedAtFixture = 0;
    activeListUpdatedAtFixture = 300;
    act(() => {
      mounted.current?.update(createElement(Probe, { scope: 'personal' }));
    });
    expect(latestActivity('personal')).toMatchObject({
      syncRunning: false,
      updatedAt: 300,
    });
  });

  it('does not re-track or re-notify a processed terminal command after remount', () => {
    trackedIdsFixture = ['cmd-1'];
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 100;
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'succeeded' })];
    batchUpdatedAtFixture = 200;
    const first = { current: null as ReturnType<typeof TestRenderer.create> | null };
    act(() => {
      first.current = TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });

    expect(processedIdsInStore('personal')).toEqual(['cmd-1']);
    expect(trackedIdsInStore('personal')).toEqual([]);
    expect(announcingToast.success).toHaveBeenCalledTimes(1);
    expect(queryClientMock.invalidateQueries).toHaveBeenCalled();

    vi.mocked(announcingToast.success).mockClear();
    vi.mocked(announcingToast.error).mockClear();
    queryClientMock.invalidateQueries.mockClear();
    act(() => first.current?.unmount());

    trackedIdsFixture = [];
    batchStatusFixture = undefined;
    batchUpdatedAtFixture = 0;
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 300;
    const second = { current: null as ReturnType<typeof TestRenderer.create> | null };
    act(() => {
      second.current = TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });

    expect(trackedIdsInStore('personal')).toEqual([]);
    expect(announcingToast.success).not.toHaveBeenCalled();
    expect(announcingToast.error).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
    expect(latestActivity('personal')).toMatchObject({ syncRunning: false, updatedAt: 300 });

    // If a re-merge re-added the id, a cache-driven re-render would poll the
    // stale terminal status again and repeat the toast/invalidation.
    trackedIdsFixture = trackedIdsInStore('personal') ?? [];
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'succeeded' })];
    batchUpdatedAtFixture = 300;
    act(() => {
      second.current?.unmount();
      TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });

    expect(trackedIdsInStore('personal')).toEqual([]);
    expect(announcingToast.success).not.toHaveBeenCalled();
    expect(queryClientMock.invalidateQueries).not.toHaveBeenCalled();
  });

  it('does not re-track an unavailable command id after remount', () => {
    trackedIdsFixture = ['cmd-1'];
    activeListFixture = [];
    activeListUpdatedAtFixture = 50;
    batchStatusFixture = [];
    batchUpdatedAtFixture = 100;
    const first = { current: null as ReturnType<typeof TestRenderer.create> | null };
    act(() => {
      first.current = TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });

    expect(processedIdsInStore('personal')).toEqual(['cmd-1']);
    expect(trackedIdsInStore('personal')).toEqual([]);
    expect(announcingToast.error).toHaveBeenCalledTimes(1);

    vi.mocked(announcingToast.error).mockClear();
    queryClientMock.invalidateQueries.mockClear();
    act(() => first.current?.unmount());

    trackedIdsFixture = [];
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 200;
    const second = { current: null as ReturnType<typeof TestRenderer.create> | null };
    act(() => {
      second.current = TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });

    expect(trackedIdsInStore('personal')).toEqual([]);
    expect(announcingToast.error).not.toHaveBeenCalled();
    expect(latestActivity('personal')).toMatchObject({ syncRunning: false, updatedAt: 200 });

    trackedIdsFixture = trackedIdsInStore('personal') ?? [];
    batchStatusFixture = [];
    batchUpdatedAtFixture = 250;
    act(() => {
      second.current?.unmount();
      TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });

    expect(trackedIdsInStore('personal')).toEqual([]);
    expect(announcingToast.error).not.toHaveBeenCalled();
  });

  it('isolates processed terminal ids per scope', () => {
    trackedIdsFixture = ['cmd-1'];
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'succeeded' })];
    batchUpdatedAtFixture = 200;
    const mounted = { current: null as ReturnType<typeof TestRenderer.create> | null };
    act(() => {
      mounted.current = TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });
    expect(processedIdsInStore('personal')).toEqual(['cmd-1']);

    trackedIdsFixture = [];
    batchStatusFixture = undefined;
    batchUpdatedAtFixture = 0;
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 300;
    act(() => {
      mounted.current?.update(createElement(Probe, { scope: ORG_ID }));
    });

    expect(processedIdsInStore(ORG_ID)).toBeUndefined();
    expect(trackedIdsInStore(ORG_ID)).toEqual(['cmd-1']);
    expect(latestActivity(ORG_ID)).toMatchObject({ syncRunning: true, updatedAt: 300 });
  });

  it('reprocesses a command id after queryClient.clear()', () => {
    trackedIdsFixture = ['cmd-1'];
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'succeeded' })];
    batchUpdatedAtFixture = 200;
    const mounted = { current: null as ReturnType<typeof TestRenderer.create> | null };
    act(() => {
      mounted.current = TestRenderer.create(createElement(Probe, { scope: 'personal' }));
    });
    expect(processedIdsInStore('personal')).toEqual(['cmd-1']);

    queryStore.clear();
    trackedIdsFixture = [];
    batchStatusFixture = undefined;
    batchUpdatedAtFixture = 0;
    activeListFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    activeListUpdatedAtFixture = 400;
    act(() => {
      mounted.current?.update(createElement(Probe, { scope: 'personal' }));
    });

    expect(processedIdsInStore('personal')).toBeUndefined();
    expect(trackedIdsInStore('personal')).toEqual(['cmd-1']);
    expect(latestActivity('personal')).toMatchObject({ syncRunning: true, updatedAt: 400 });
  });

  it('returns the previous activity object when the derived snapshot is unchanged', () => {
    trackedIdsFixture = ['cmd-1'];
    batchStatusFixture = [makeCommand({ id: 'cmd-1', commandType: 'sync', status: 'running' })];
    batchUpdatedAtFixture = 700;
    mount('personal');
    expect(publishedActivities).toHaveLength(1);

    mount('personal');
    expect(publishedActivities).toHaveLength(1);
  });
});
