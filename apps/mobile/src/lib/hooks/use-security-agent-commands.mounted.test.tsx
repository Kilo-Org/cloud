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
let batchDataByChunkFixture: unknown[] = [];
const useQueryOptions: QueryOptions[] = [];
const useQueriesOptions: { queries: QueryOptions[] }[] = [];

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

function mount(scope: string): void {
  act(() => {
    TestRenderer.create(createElement(Probe, { scope }));
  });
}

beforeEach(() => {
  _resetBatchProcedureAvailabilityForTests();
  trackedIdsFixture = [];
  batchErrorFixture = null;
  batchDataByChunkFixture = [];
  useQueryOptions.length = 0;
  useQueriesOptions.length = 0;
  useQueryMock.mockReset();
  useQueriesMock.mockReset();
  queryClientMock.getQueryData.mockReturnValue([]);
  queryClientMock.setQueryData.mockClear();
  queryClientMock.invalidateQueries.mockClear();

  useQueryMock.mockImplementation((options: QueryOptions) => {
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
    useQueriesOptions.push(options);
    return options.queries.map((opts, index) => {
      if (isBatchKey(opts.queryKey)) {
        const data = batchDataByChunkFixture[index];
        return {
          data,
          error: batchErrorFixture,
          isError: batchErrorFixture !== null,
          state: { data },
        };
      }
      return {
        data: undefined,
        error: null,
        isError: false,
        state: { data: undefined },
      };
    });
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

  it('keeps a constant hook call count across scope switches and tracked id counts', () => {
    trackedIdsFixture = makeIds(3);
    mount('personal');
    expect(useQueriesMock).toHaveBeenCalledTimes(2);

    useQueriesMock.mockClear();
    trackedIdsFixture = makeIds(250);
    mount(ORG_ID);
    expect(useQueriesMock).toHaveBeenCalledTimes(2);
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
    trackedIdsFixture = makeIds(1);
    mount('personal');

    const refetchInterval = latestBatchQueries()[0]?.refetchInterval;
    expect(refetchInterval?.({ state: { data: [] } })).toBe(false);
    expect(refetchInterval?.({ state: { data: undefined } })).toBe(false);
    expect(refetchInterval?.({ state: { data: [{ status: 'accepted' }] } })).toBe(3000);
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

    const write = queryClientMock.setQueryData.mock.calls.at(-1);
    expect(write?.[0]).toEqual(['security-agent-command-ids', 'personal']);
    const remaining = write?.[1] as string[];
    expect(remaining).toContain('id-0');
    expect(remaining).toContain('id-100');
    expect(remaining).toContain('id-149');
    expect(remaining).not.toContain('id-1');
  });

  it('engages the per-command fallback only on the procedure-missing signature', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');
    expect(latestBatchQueries().every(query => query.enabled === false)).toBe(true);
    expect(latestCommandQueries()).toHaveLength(3);
  });

  it('does not engage the fallback on a bare NOT_FOUND', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'Security Agent command not found',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');

    expect(latestBatchQueries().every(query => query.enabled === true)).toBe(true);
    expect(latestCommandQueries()).toHaveLength(0);
  });
});
