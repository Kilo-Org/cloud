// P1-G-51b mounted wiring tests for `useSecurityAgentCommands`: both batch
// query shapes stay mounted unconditionally with `enabled` gating, tracked ids
// over 100 are polled in bounded `getCommandStatuses` chunks with zero
// per-command queries, the batch keeps React Query's reconnect/mount refetch
// defaults, and the old-server fallback engages only on the procedure-missing
// signature.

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
const useQueryOptions: QueryOptions[] = [];
const useQueriesOptions: { queries: QueryOptions[] }[] = [];

function makeIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `id-${i}`);
}

function isTrackedIdsKey(key: unknown): boolean {
  return Array.isArray(key) && key[0] === 'security-agent-command-ids';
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

function isPerCommandKey(key: unknown): boolean {
  if (!Array.isArray(key)) {
    return false;
  }
  if (key[0] === 'securityAgent') {
    return key[1] === 'getCommandStatus';
  }
  return key[0] === 'organizations' && key[1] === 'securityAgent' && key[2] === 'getCommandStatus';
}

// Each render invokes `useQueries` three times (personal batch, org batch,
// per-command fallback); inspect only the latest render's calls.
function latestQueriesOptions(): QueryOptions[] {
  return useQueriesOptions.slice(-3).flatMap(options => options.queries);
}

function batchQueriesOptions(scope: 'personal' | 'org'): QueryOptions[] {
  return latestQueriesOptions().filter(query => isBatchKey(query.queryKey, scope));
}

function perCommandQueriesOptions(): QueryOptions[] {
  return latestQueriesOptions().filter(query => isPerCommandKey(query.queryKey));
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
  useQueryOptions.length = 0;
  useQueriesOptions.length = 0;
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
    return options.queries.map(query => {
      const isBatch = isBatchKey(query.queryKey, 'personal') || isBatchKey(query.queryKey, 'org');
      return {
        data: undefined,
        error: isBatch ? batchErrorFixture : null,
        isError: isBatch && batchErrorFixture !== null,
        state: { data: undefined },
      };
    });
  });
});

describe('useSecurityAgentCommands (batch observer wiring)', () => {
  it('mounts both batch query shapes with enabled gating (no conditional hook call)', () => {
    trackedIdsFixture = makeIds(3);
    mount('personal');

    const personal = batchQueriesOptions('personal');
    const org = batchQueriesOptions('org');
    expect(personal).toHaveLength(1);
    expect(personal[0]?.enabled).toBe(true);
    expect(org).toHaveLength(1);
    expect(org[0]?.enabled).toBe(false);
  });

  it('enables the organization batch shape for an org scope', () => {
    trackedIdsFixture = makeIds(2);
    mount(ORG_ID);

    expect(batchQueriesOptions('personal').every(query => query.enabled === false)).toBe(true);
    expect(batchQueriesOptions('org')[0]?.enabled).toBe(true);
  });

  it('keeps React Query reconnect/mount refetch defaults on every batch chunk', () => {
    trackedIdsFixture = makeIds(150);
    mount('personal');

    for (const batch of batchQueriesOptions('personal')) {
      expect(batch.refetchOnReconnect).not.toBe(false);
      expect(batch.refetchOnMount).not.toBe(false);
    }
  });

  it('polls each batch chunk only while a command in that chunk is active', () => {
    trackedIdsFixture = makeIds(1);
    mount('personal');

    const refetchInterval = batchQueriesOptions('personal')[0]?.refetchInterval;
    expect(refetchInterval?.({ state: { data: [] } })).toBe(false);
    expect(refetchInterval?.({ state: { data: undefined } })).toBe(false);
    expect(refetchInterval?.({ state: { data: [{ status: 'accepted' }] } })).toBe(3000);
  });

  it('chunks tracked ids over 100 into bounded getCommandStatuses queries with zero per-command queries', () => {
    trackedIdsFixture = makeIds(150);
    mount('personal');

    const personal = batchQueriesOptions('personal');
    expect(personal).toHaveLength(2);
    expect(personal.map(query => query.enabled)).toEqual([true, true]);

    const commandIdChunks = personal.map(
      query => (query.queryKey as [string, string, { commandIds: string[] }])[2].commandIds
    );
    expect(commandIdChunks.map(chunk => chunk.length)).toEqual([100, 50]);
    expect(commandIdChunks[0]?.[0]).toBe('id-0');
    expect(commandIdChunks[0]?.[99]).toBe('id-99');
    expect(commandIdChunks[1]?.[0]).toBe('id-100');
    expect(commandIdChunks[1]?.[49]).toBe('id-149');

    expect(perCommandQueriesOptions()).toHaveLength(0);
  });

  it('disables the batch and runs no per-command queries with no tracked ids', () => {
    trackedIdsFixture = [];
    mount('personal');

    expect(batchQueriesOptions('personal')).toHaveLength(0);
    expect(perCommandQueriesOptions()).toHaveLength(0);
  });

  it('engages the per-command fallback only on the procedure-missing signature', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'No "query"-procedure on path "securityAgent.getCommandStatuses"',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');

    // The fallback effect flushes inside the mount act: every batch chunk
    // disables and the per-command queries cover every tracked id.
    expect(batchQueriesOptions('personal').every(query => query.enabled === false)).toBe(true);
    expect(perCommandQueriesOptions()).toHaveLength(3);
  });

  it('does not engage the fallback on a bare NOT_FOUND', () => {
    trackedIdsFixture = makeIds(3);
    batchErrorFixture = {
      message: 'Security Agent command not found',
      data: { code: 'NOT_FOUND' },
    };
    mount('personal');

    expect(batchQueriesOptions('personal')[0]?.enabled).toBe(true);
    expect(perCommandQueriesOptions()).toHaveLength(0);
  });
});
