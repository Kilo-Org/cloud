// Mounted wiring tests for `useSecurityAgentCommands` bounded batch polling,
// constant hook order, per-chunk settlement, and the old-server fallback.

import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetBatchProcedureAvailabilityForTests,
  useSecurityAgentCommands,
} from './use-security-agent-commands';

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
  getQueryData: vi.fn(() => []),
  setQueryData: vi.fn(),
  invalidateQueries: vi.fn(),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: useQueryMock,
  useQueries: useQueriesMock,
  useQueryClient: () => queryClientMock,
}));

const invalidationQueryKeys = {
  listFindings: { queryKey: () => ['securityAgent', 'listFindings'] },
  getFinding: { queryKey: () => ['securityAgent', 'getFinding'] },
  getAnalysis: { queryKey: () => ['securityAgent', 'getAnalysis'] },
  getStats: { queryKey: () => ['securityAgent', 'getStats'] },
  getDashboardStats: { queryKey: () => ['securityAgent', 'getDashboardStats'] },
  getLastSyncTime: { queryKey: () => ['securityAgent', 'getLastSyncTime'] },
  getRepositories: { queryKey: () => ['securityAgent', 'getRepositories'] },
  getPermissionStatus: { queryKey: () => ['securityAgent', 'getPermissionStatus'] },
};

const trpcStub = {
  securityAgent: {
    ...invalidationQueryKeys,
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
  },
  organizations: {
    securityAgent: {
      ...invalidationQueryKeys,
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
let batchErrorByChunkFixture: unknown[] = [];
let batchDataByChunkFixture: unknown[] = [];
let commandResultFixture: Record<string, { data?: unknown; error?: unknown }> = {};
const useQueryOptions: QueryOptions[] = [];
const useQueriesOptions: { queries: QueryOptions[] }[] = [];
const useQueriesResultCache: { signature: string; result: unknown[] }[] = [];

type HookKind = 'useQuery' | 'useQueries';
const EXPECTED_HOOK_SEQUENCE: HookKind[] = [
  'useQuery',
  'useQuery',
  'useQuery',
  'useQueries',
  'useQueries',
];
const hookCallSequence: HookKind[] = [];

function makeIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `id-${i}`);
}

function isTrackedIdsKey(key: unknown): boolean {
  return Array.isArray(key) && key[0] === 'security-agent-command-ids';
}

function isBatchKey(key: unknown): boolean {
  if (!Array.isArray(key)) {
    return false;
  }
  return (
    (key[0] === 'securityAgent' && key[1] === 'getCommandStatuses') ||
    (key[0] === 'organizations' && key[1] === 'securityAgent' && key[2] === 'getCommandStatuses')
  );
}

function commandIdFromKey(key: unknown): string | undefined {
  if (!Array.isArray(key)) {
    return undefined;
  }
  if (key[0] === 'securityAgent' && key[1] === 'getCommandStatus') {
    return (key[2] as { commandId?: string } | undefined)?.commandId;
  }
  if (key[0] === 'organizations' && key[1] === 'securityAgent' && key[2] === 'getCommandStatus') {
    return (key[3] as { commandId?: string } | undefined)?.commandId;
  }
  return undefined;
}

function batchCommandIds(
  options: QueryOptions | undefined,
  scope: 'personal' | 'org'
): string[] | undefined {
  const key = options?.queryKey;
  if (!Array.isArray(key)) {
    return undefined;
  }
  const input = scope === 'personal' ? key[2] : key[3];
  return (input as { commandIds?: string[] } | undefined)?.commandIds;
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

// `useSecurityAgentCommands` always invokes `useQueries` twice per render:
// batch chunks first, then per-command fallback queries.
function latestBatchQueries(): QueryOptions[] {
  return useQueriesOptions.at(-2)?.queries ?? [];
}

function latestCommandQueries(): QueryOptions[] {
  return useQueriesOptions.at(-1)?.queries ?? [];
}

function Probe({ scope }: Readonly<{ scope: string }>) {
  useSecurityAgentCommands(scope);
  return null;
}

function mount(scope: string): TestRenderer.ReactTestRenderer {
  const holder: { current?: TestRenderer.ReactTestRenderer } = {};
  act(() => {
    holder.current = TestRenderer.create(createElement(Probe, { scope }));
  });
  const renderer = holder.current;
  if (!renderer) {
    throw new Error('Failed to mount useSecurityAgentCommands probe');
  }
  return renderer;
}

function latestTrackedIdsWrite(previous: readonly string[] = trackedIdsFixture): {
  key: unknown;
  remaining: string[] | undefined;
} {
  const call = queryClientMock.setQueryData.mock.calls.at(-1);
  const written: unknown = call?.[1];
  if (typeof written === 'function') {
    return {
      key: call?.[0],
      remaining: (written as (old: readonly string[]) => string[])(previous),
    };
  }
  return { key: call?.[0], remaining: written as string[] | undefined };
}

beforeEach(() => {
  _resetBatchProcedureAvailabilityForTests();
  trackedIdsFixture = [];
  batchErrorFixture = null;
  batchErrorByChunkFixture = [];
  batchDataByChunkFixture = [];
  commandResultFixture = {};
  useQueryOptions.length = 0;
  useQueriesOptions.length = 0;
  useQueriesResultCache.length = 0;
  hookCallSequence.length = 0;
  useQueryMock.mockReset();
  useQueriesMock.mockReset();
  queryClientMock.getQueryData.mockReturnValue([]);
  queryClientMock.setQueryData.mockClear();
  queryClientMock.invalidateQueries.mockClear();

  useQueryMock.mockImplementation((options: QueryOptions) => {
    hookCallSequence.push('useQuery');
    useQueryOptions.push(options);
    const key = options.queryKey;
    if (isTrackedIdsKey(key)) {
      return {
        data: trackedIdsFixture,
        error: null,
        isError: false,
        state: { data: trackedIdsFixture },
      };
    }
    return { data: undefined, error: null, isError: false, state: { data: undefined } };
  });

  useQueriesMock.mockImplementation((options: { queries: QueryOptions[] }) => {
    hookCallSequence.push('useQueries');
    useQueriesOptions.push(options);
    const results = options.queries.map((opts, index) => {
      if (isBatchKey(opts.queryKey)) {
        const data = batchDataByChunkFixture[index];
        const error =
          index in batchErrorByChunkFixture ? batchErrorByChunkFixture[index] : batchErrorFixture;
        return {
          data,
          error,
          isError: error !== null && error !== undefined,
          state: { data },
        };
      }
      const commandId = commandIdFromKey(opts.queryKey);
      const entry = commandId === undefined ? undefined : commandResultFixture[commandId];
      const error = entry?.error ?? null;
      return {
        data: entry?.data,
        error,
        isError: error !== null,
        state: { data: entry?.data },
      };
    });
    // Keep result arrays referentially stable while their inputs are unchanged,
    // so effect dependency regressions are observable on same-instance renders.
    const signature = JSON.stringify(
      options.queries.map((opts, index) => [
        opts.queryKey,
        opts.enabled,
        results[index]?.data ?? null,
        results[index]?.error ?? null,
      ])
    );
    const cached = useQueriesResultCache.find(entry => entry.signature === signature);
    if (cached) {
      return cached.result;
    }
    useQueriesResultCache.push({ signature, result: results });
    return results;
  });
});

describe('useSecurityAgentCommands (batch observer wiring)', () => {
  it('polls organization tracked ids through the organization batch shape', () => {
    trackedIdsFixture = makeIds(2);
    mount(ORG_ID);

    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(1);
    expect(batchQueries[0]?.enabled).toBe(true);
    expect(batchQueries[0]?.queryKey).toEqual([
      'organizations',
      'securityAgent',
      'getCommandStatuses',
      { organizationId: ORG_ID, commandIds: ['id-0', 'id-1'] },
    ]);
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('keeps a constant hook call count across same-instance scope and tracked-id transitions', () => {
    trackedIdsFixture = [];
    const renderer = mount('personal');
    expect(useQueriesMock).toHaveBeenCalledTimes(2);
    expect(hookCallSequence).toEqual(EXPECTED_HOOK_SEQUENCE);
    expect(latestBatchQueries()).toHaveLength(0);
    expect(latestCommandQueries()).toHaveLength(0);

    useQueriesMock.mockClear();
    hookCallSequence.length = 0;
    trackedIdsFixture = makeIds(3);
    act(() => {
      renderer.update(createElement(Probe, { scope: 'personal' }));
    });
    expect(useQueriesMock).toHaveBeenCalledTimes(2);
    expect(hookCallSequence).toEqual(EXPECTED_HOOK_SEQUENCE);
    const personalBatchQueries = latestBatchQueries();
    expect(personalBatchQueries).toHaveLength(1);
    expect(personalBatchQueries[0]?.enabled).toBe(true);
    expect(batchCommandIds(personalBatchQueries[0], 'personal')).toEqual(['id-0', 'id-1', 'id-2']);
    expect(latestCommandQueries()).toHaveLength(0);

    useQueriesMock.mockClear();
    hookCallSequence.length = 0;
    act(() => {
      renderer.update(createElement(Probe, { scope: ORG_ID }));
    });
    expect(useQueriesMock).toHaveBeenCalledTimes(2);
    expect(hookCallSequence).toEqual(EXPECTED_HOOK_SEQUENCE);
    const orgBatchQueries = latestBatchQueries();
    expect(orgBatchQueries).toHaveLength(1);
    expect(orgBatchQueries[0]?.enabled).toBe(true);
    expect(batchCommandIds(orgBatchQueries[0], 'org')).toEqual(['id-0', 'id-1', 'id-2']);
    expect(latestCommandQueries()).toHaveLength(0);

    useQueriesMock.mockClear();
    hookCallSequence.length = 0;
    trackedIdsFixture = makeIds(250);
    act(() => {
      renderer.update(createElement(Probe, { scope: ORG_ID }));
    });
    expect(useQueriesMock).toHaveBeenCalledTimes(2);
    expect(hookCallSequence).toEqual(EXPECTED_HOOK_SEQUENCE);
    const chunks = latestBatchQueries();
    expect(chunks).toHaveLength(3);
    expect(chunks.map(query => batchCommandIds(query, 'org')?.length)).toEqual([100, 100, 50]);
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('keeps React Query reconnect/mount refetch defaults on every batch chunk query', () => {
    trackedIdsFixture = makeIds(150);
    mount('personal');

    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(2);
    for (const batch of batchQueries) {
      expect(batch.refetchOnReconnect).not.toBe(false);
      expect(batch.refetchOnMount).not.toBe(false);
    }
  });

  it('does not interval-poll listActiveCommands for personal or organization scopes', () => {
    trackedIdsFixture = makeIds(2);
    mount('personal');

    expect(activeListQueryOptions('personal')?.enabled).toBe(true);
    expect(activeListQueryOptions('org')?.enabled).toBe(false);
    expect(activeListQueryOptions('personal')?.refetchInterval).toBe(false);
    expect(activeListQueryOptions('org')?.refetchInterval).toBe(false);
    expect(
      latestBatchQueries()[0]?.refetchInterval?.({
        state: { data: [{ status: 'accepted' }] },
      })
    ).toBe(3000);

    useQueryOptions.length = 0;
    mount(ORG_ID);

    expect(activeListQueryOptions('personal')?.enabled).toBe(false);
    expect(activeListQueryOptions('org')?.enabled).toBe(true);
    expect(activeListQueryOptions('org')?.refetchInterval).toBe(false);
    expect(
      latestBatchQueries()[0]?.refetchInterval?.({
        state: { data: [{ status: 'accepted' }] },
      })
    ).toBe(3000);
  });

  it('polls each batch chunk only while a returned command is active', () => {
    trackedIdsFixture = makeIds(150);
    mount('personal');

    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(2);
    for (const query of batchQueries) {
      const refetchInterval = query.refetchInterval;
      expect(refetchInterval?.({ state: { data: [] } })).toBe(false);
      expect(refetchInterval?.({ state: { data: undefined } })).toBe(false);
      expect(refetchInterval?.({ state: { data: [{ status: 'accepted' }] } })).toBe(3000);
    }
  });

  it('chunks all tracked ids into bounded batches with no per-command overflow queries', () => {
    trackedIdsFixture = makeIds(250);
    mount('personal');

    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(3);
    expect(batchQueries.map(query => batchCommandIds(query, 'personal')?.length)).toEqual([
      100, 100, 50,
    ]);
    expect(batchCommandIds(batchQueries[2], 'personal')?.at(0)).toBe('id-200');
    expect(batchCommandIds(batchQueries[2], 'personal')?.at(49)).toBe('id-249');
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('sends exactly 100 ids as a single batch and no per-command queries', () => {
    trackedIdsFixture = makeIds(100);
    mount('personal');

    expect(latestBatchQueries()).toHaveLength(1);
    expect(batchCommandIds(latestBatchQueries()[0], 'personal')).toHaveLength(100);
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('splits a single id past the batch cap into its own chunk', () => {
    trackedIdsFixture = makeIds(101);
    mount('personal');

    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(2);
    expect(batchQueries.map(query => batchCommandIds(query, 'personal')?.length)).toEqual([100, 1]);
    expect(batchCommandIds(batchQueries[1], 'personal')).toEqual(['id-100']);
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('issues no batch or per-command queries with no tracked ids', () => {
    trackedIdsFixture = [];
    mount('personal');

    expect(latestBatchQueries()).toHaveLength(0);
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('reconciles omission purges per chunk without dropping ids in another loading chunk', () => {
    trackedIdsFixture = makeIds(150);
    batchDataByChunkFixture = [[{ id: 'id-0', status: 'accepted' }], undefined];
    mount('personal');

    const write = latestTrackedIdsWrite();
    expect(write.key).toEqual(['security-agent-command-ids', 'personal']);
    const remaining = write.remaining ?? [];
    expect(remaining).toContain('id-0');
    expect(remaining).toContain('id-100');
    expect(remaining).toContain('id-149');
    expect(remaining).not.toContain('id-1');
  });

  it('judges omission purges by per-chunk settlement when a later chunk settles', () => {
    trackedIdsFixture = makeIds(150);
    batchDataByChunkFixture = [undefined, [{ id: 'id-100', status: 'accepted' }]];
    mount('personal');

    const write = latestTrackedIdsWrite();
    expect(write.key).toEqual(['security-agent-command-ids', 'personal']);
    const remaining = write.remaining ?? [];
    expect(remaining).toHaveLength(101);
    expect(remaining).toContain('id-0');
    expect(remaining).toContain('id-99');
    expect(remaining).toContain('id-100');
    expect(remaining).not.toContain('id-101');
    expect(remaining).not.toContain('id-149');
  });

  it('purges ids omitted by a settled empty chunk while another chunk is loading', () => {
    trackedIdsFixture = makeIds(150);
    batchDataByChunkFixture = [[], undefined];
    mount('personal');

    const write = latestTrackedIdsWrite();
    expect(write.key).toEqual(['security-agent-command-ids', 'personal']);
    const remaining = write.remaining ?? [];
    expect(remaining).toHaveLength(50);
    expect(remaining.at(0)).toBe('id-100');
    expect(remaining.at(-1)).toBe('id-149');
  });

  it('engages the per-command fallback only on the procedure-missing signature', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');
    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(1);
    expect(batchQueries[0]?.enabled).toBe(false);
    expect(latestCommandQueries()).toHaveLength(3);
  });

  it('engages the per-command fallback when a later batch chunk reports the missing procedure', () => {
    trackedIdsFixture = makeIds(250);
    batchErrorByChunkFixture = [
      null,
      {
        message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
        data: { code: 'NOT_FOUND' },
      },
      null,
    ];
    mount('personal');

    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(3);
    for (const query of batchQueries) {
      expect(query.enabled).toBe(false);
    }
    expect(latestCommandQueries()).toHaveLength(250);
    expect(hookCallSequence).toEqual([...EXPECTED_HOOK_SEQUENCE, ...EXPECTED_HOOK_SEQUENCE]);
  });

  it('ignores stale batch data once the per-command fallback engages', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    const renderer = mount('personal');
    expect(latestCommandQueries()).toHaveLength(3);
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();

    batchDataByChunkFixture = [[{ id: 'id-0', status: 'succeeded' }]];
    act(() => {
      renderer.update(createElement(Probe, { scope: 'personal' }));
    });
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();
    expect(latestCommandQueries()).toHaveLength(3);
  });

  it('tracks added ids while the per-command fallback is active', () => {
    trackedIdsFixture = makeIds(1);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    const renderer = mount('personal');
    expect(latestCommandQueries()).toHaveLength(1);

    trackedIdsFixture = makeIds(2);
    act(() => {
      renderer.update(createElement(Probe, { scope: 'personal' }));
    });
    expect(latestCommandQueries()).toHaveLength(2);
  });

  it('reconciles a batch chunk that settles after mount on the same instance', () => {
    trackedIdsFixture = makeIds(150);
    const renderer = mount('personal');
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();

    batchDataByChunkFixture = [
      undefined,
      [{ id: 'id-100', status: 'succeeded', commandType: 'sync' }],
    ];
    act(() => {
      renderer.update(createElement(Probe, { scope: 'personal' }));
    });

    const write = latestTrackedIdsWrite();
    expect(write.key).toEqual(['security-agent-command-ids', 'personal']);
    expect(write.remaining).toEqual(makeIds(100));
    expect(queryClientMock.invalidateQueries).toHaveBeenCalled();
  });

  it('engages the per-command fallback when a chunk error arrives after mount', () => {
    trackedIdsFixture = makeIds(150);
    const renderer = mount('personal');
    expect(latestCommandQueries()).toHaveLength(0);

    batchErrorByChunkFixture = [
      null,
      {
        message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
        data: { code: 'NOT_FOUND' },
      },
    ];
    act(() => {
      renderer.update(createElement(Probe, { scope: 'personal' }));
    });

    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(2);
    for (const query of batchQueries) {
      expect(query.enabled).toBe(false);
    }
    expect(latestCommandQueries()).toHaveLength(150);
  });

  it('reconciles a per-command result that settles after mount on the same instance', () => {
    trackedIdsFixture = makeIds(2);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    const renderer = mount('personal');
    expect(queryClientMock.setQueryData).not.toHaveBeenCalled();

    commandResultFixture = {
      'id-0': { data: { id: 'id-0', status: 'succeeded', commandType: 'sync' } },
    };
    act(() => {
      renderer.update(createElement(Probe, { scope: 'personal' }));
    });

    const write = latestTrackedIdsWrite();
    expect(write.key).toEqual(['security-agent-command-ids', 'personal']);
    expect(write.remaining).toEqual(['id-1']);
    expect(queryClientMock.invalidateQueries).toHaveBeenCalled();
  });

  it('preserves ids tracked concurrently with terminal reconciliation', () => {
    trackedIdsFixture = makeIds(2);
    batchDataByChunkFixture = [
      [
        { id: 'id-0', status: 'succeeded', commandType: 'sync' },
        { id: 'id-1', status: 'accepted' },
      ],
    ];
    mount('personal');

    const write = latestTrackedIdsWrite([...trackedIdsFixture, 'id-late']);
    expect(write.key).toEqual(['security-agent-command-ids', 'personal']);
    expect(write.remaining).toEqual(['id-1', 'id-late']);
  });

  it('keeps the fallback latched for subsequently mounted observers', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    const first = mount('personal');
    expect(latestCommandQueries()).toHaveLength(3);
    act(() => {
      first.unmount();
    });

    useQueriesOptions.length = 0;
    useQueryOptions.length = 0;
    batchErrorFixture = null;
    mount(ORG_ID);
    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(1);
    expect(batchQueries[0]?.enabled).toBe(false);
    expect(latestCommandQueries()).toHaveLength(3);
  });

  it('does not engage the fallback on a bare NOT_FOUND', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'Security Agent command not found',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');

    const batchQueries = latestBatchQueries();
    expect(batchQueries).toHaveLength(1);
    expect(batchQueries[0]?.enabled).toBe(true);
    expect(latestCommandQueries()).toHaveLength(0);
  });
});
