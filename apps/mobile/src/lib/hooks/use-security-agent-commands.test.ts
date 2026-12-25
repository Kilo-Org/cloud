// P1-G-51b unit tests for the bounded batch observer's pure helpers: the
// 100-id slice, the procedure-missing fallback signature, the active-only
// poll interval, the terminal reconciliation (omission-equals-NOT_FOUND), and
// the push invalidation target. The hook wiring (enabled gating, no
// conditional hook call, reconnect defaults) is asserted in the mounted test.
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import {
  activeCommandPollInterval,
  invalidateSecurityAgentCommandObserver,
} from './use-security-agent-commands';
import {
  BATCH_COMMAND_LIMIT,
  chunkCommandIds,
  isMissingBatchProcedureError,
  reconcileCommandStatuses,
  type SecurityCommand,
  splitTrackedCommandIds,
} from '@/lib/security-agent';

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({}),
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/query/schedule-cache-maintenance', () => ({ scheduleCacheMaintenance: vi.fn() }));

function makeCommand(overrides: Partial<SecurityCommand> = {}): SecurityCommand {
  return {
    id: 'cmd-1',
    commandType: 'sync',
    origin: 'manual',
    findingId: null,
    repoFullName: null,
    status: 'accepted',
    resultCode: null,
    resultMetadata: null,
    lastErrorRedacted: null,
    acceptedAt: null,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    ...overrides,
  };
}

function makeIds(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `id-${i}`);
}

function trpcError(code: string, message: string): unknown {
  return { message, data: { code } };
}

type QueryKeyStub = { queryKey: (input?: unknown) => readonly unknown[] };
type SecurityAgentQueryKeyStub = Record<'getCommandStatuses' | 'listActiveCommands', QueryKeyStub>;
type InvalidationTrpcStub = {
  securityAgent: SecurityAgentQueryKeyStub;
  organizations: { securityAgent: SecurityAgentQueryKeyStub };
};

const makeStub = (key: string[]): QueryKeyStub => ({
  queryKey: (input?: unknown) => (input === undefined ? key : [...key, input]),
});

function makeTrpcStub(): InvalidationTrpcStub {
  return {
    securityAgent: {
      getCommandStatuses: makeStub(['securityAgent', 'getCommandStatuses']),
      listActiveCommands: makeStub(['securityAgent', 'listActiveCommands']),
    },
    organizations: {
      securityAgent: {
        getCommandStatuses: makeStub(['organizations', 'securityAgent', 'getCommandStatuses']),
        listActiveCommands: makeStub(['organizations', 'securityAgent', 'listActiveCommands']),
      },
    },
  };
}

function reconcile(
  trackedIds: readonly string[],
  overrides: Partial<Parameters<typeof reconcileCommandStatuses>[0]> = {}
) {
  return reconcileCommandStatuses({
    trackedIds,
    batchIds: trackedIds,
    batchSettled: true,
    perCommandResults: [],
    processedTerminalIds: new Set(),
    ...overrides,
  });
}

describe('splitTrackedCommandIds (100-id slice)', () => {
  it('slices the first 100 ids into the batch and the rest into overflow', () => {
    const { batchIds, overflowIds } = splitTrackedCommandIds(makeIds(150));

    expect(batchIds).toHaveLength(BATCH_COMMAND_LIMIT);
    expect(overflowIds).toHaveLength(50);
    expect(batchIds.at(0)).toBe('id-0');
    expect(batchIds.at(99)).toBe('id-99');
    expect(overflowIds.at(0)).toBe('id-100');
    expect(overflowIds.at(49)).toBe('id-149');
  });

  it('returns an empty overflow slice for 100 or fewer ids', () => {
    expect(splitTrackedCommandIds([])).toEqual({ batchIds: [], overflowIds: [] });

    const { batchIds, overflowIds } = splitTrackedCommandIds(['a', 'b']);
    expect(batchIds).toEqual(['a', 'b']);
    expect(overflowIds).toEqual([]);
  });

  it('chunks overflow ids into bounded batches', () => {
    const chunks = chunkCommandIds(makeIds(150).slice(BATCH_COMMAND_LIMIT));

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toHaveLength(50);
    expect(
      chunkCommandIds(makeIds(250).slice(BATCH_COMMAND_LIMIT)).map(chunk => chunk.length)
    ).toEqual([100, 50]);
    expect(chunkCommandIds([])).toEqual([]);
  });
});

describe('isMissingBatchProcedureError (fallback signature)', () => {
  it('engages only on the procedure-missing NOT_FOUND signature', () => {
    expect(
      isMissingBatchProcedureError(
        trpcError('NOT_FOUND', 'No "query"-procedure on path "securityAgent.getCommandStatuses"')
      )
    ).toBe(true);
  });

  it('rejects a bare NOT_FOUND (the per-command purge path)', () => {
    expect(
      isMissingBatchProcedureError(trpcError('NOT_FOUND', 'Security Agent command not found'))
    ).toBe(false);
  });

  it('rejects a non-NOT_FOUND code even with the procedure-missing message', () => {
    expect(
      isMissingBatchProcedureError(
        trpcError('INTERNAL_SERVER_ERROR', 'No "query"-procedure on path "x"')
      )
    ).toBe(false);
  });

  it('rejects non-tRPC errors and empty values', () => {
    expect(isMissingBatchProcedureError(new Error('Network request failed'))).toBe(false);
    expect(isMissingBatchProcedureError(null)).toBe(false);
    expect(isMissingBatchProcedureError(undefined)).toBe(false);
  });
});

describe('activeCommandPollInterval (no polling with no active commands)', () => {
  it('returns false for an empty or absent result', () => {
    expect(activeCommandPollInterval(undefined)).toBe(false);
    expect(activeCommandPollInterval([])).toBe(false);
  });

  it('returns false when every returned command is terminal', () => {
    expect(activeCommandPollInterval([makeCommand({ status: 'succeeded' })])).toBe(false);
    expect(activeCommandPollInterval([makeCommand({ status: 'failed' })])).toBe(false);
  });

  it('returns the 3s interval while any returned command is active', () => {
    expect(activeCommandPollInterval([makeCommand({ status: 'accepted' })])).toBe(3000);
    expect(
      activeCommandPollInterval([
        makeCommand({ status: 'succeeded' }),
        makeCommand({ id: 'cmd-2', status: 'running' }),
      ])
    ).toBe(3000);
  });
});

describe('reconcileCommandStatuses (terminal + omission purge)', () => {
  const processed = new Set<string>();

  it('collects a terminal command once', () => {
    const terminal = makeCommand({ id: 'cmd-1', status: 'succeeded' });
    const result = reconcile(['cmd-1'], {
      batchCommands: [terminal],
      processedTerminalIds: processed,
    });

    expect(result.terminalCommands).toEqual([terminal]);
    expect(result.unavailableIds).toEqual([]);
  });

  it('skips a terminal command whose id is already processed (no second toast)', () => {
    const result = reconcile(['cmd-1'], {
      batchCommands: [makeCommand({ id: 'cmd-1', status: 'succeeded' })],
      processedTerminalIds: new Set(['cmd-1']),
    });

    expect(result.terminalCommands).toEqual([]);
    expect(result.unavailableIds).toEqual([]);
  });

  it('does not drop an already-processed id the settled batch omitted', () => {
    const result = reconcile(['cmd-1'], {
      batchCommands: [],
      processedTerminalIds: new Set(['cmd-1']),
    });

    expect(result.unavailableIds).toEqual([]);
    expect(result.terminalCommands).toEqual([]);
  });

  it('purges a batch id the settled batch omitted (omission-equals-NOT_FOUND)', () => {
    const result = reconcile(['cmd-1', 'cmd-2'], {
      batchCommands: [makeCommand({ id: 'cmd-1', status: 'accepted' })],
      processedTerminalIds: processed,
    });

    expect(result.unavailableIds).toEqual(['cmd-2']);
    expect(result.terminalCommands).toEqual([]);
  });

  it('does not purge a batch id while the batch is still loading', () => {
    const result = reconcile(['cmd-1'], {
      batchSettled: false,
      processedTerminalIds: processed,
    });

    expect(result.unavailableIds).toEqual([]);
  });

  it('purges an overflow id only when its per-command query is NOT_FOUND', () => {
    const result = reconcile(['cmd-100', 'cmd-101'], {
      batchIds: ['cmd-100'],
      batchCommands: [makeCommand({ id: 'cmd-100', status: 'accepted' })],
      perCommandResults: [{ id: 'cmd-101', result: { error: { data: { code: 'NOT_FOUND' } } } }],
      processedTerminalIds: processed,
    });

    expect(result.unavailableIds).toEqual(['cmd-101']);
  });

  it('purges by id when the paired results arrive in another order', () => {
    const result = reconcile(['cmd-100', 'cmd-101'], {
      batchIds: ['cmd-100'],
      batchCommands: [makeCommand({ id: 'cmd-100', status: 'accepted' })],
      perCommandResults: [
        { id: 'cmd-102', result: {} },
        { id: 'cmd-101', result: { error: { data: { code: 'NOT_FOUND' } } } },
      ],
      processedTerminalIds: processed,
    });

    expect(result.unavailableIds).toEqual(['cmd-101']);
  });

  it('keeps a loading overflow id and a terminal overflow command', () => {
    const terminal = makeCommand({ id: 'cmd-101', status: 'failed' });
    const result = reconcile(['cmd-100', 'cmd-101', 'cmd-102'], {
      batchIds: ['cmd-100'],
      batchCommands: [makeCommand({ id: 'cmd-100', status: 'accepted' })],
      perCommandResults: [
        { id: 'cmd-101', result: { data: terminal } },
        { id: 'cmd-102', result: {} },
      ],
      processedTerminalIds: processed,
    });

    expect(result.terminalCommands).toEqual([terminal]);
    expect(result.unavailableIds).toEqual([]);
  });

  it('only purges an omitted id after its own batch chunk settles', () => {
    const result = reconcile(['cmd-1', 'cmd-2'], {
      batchChunks: [
        { ids: ['cmd-1'], commands: [], settled: true },
        { ids: ['cmd-2'], commands: undefined, settled: false },
      ],
      processedTerminalIds: processed,
    });
    expect(result.unavailableIds).toEqual(['cmd-1']);
  });

  it('collects terminal commands from every chunk once and skips processed ids', () => {
    const terminal = makeCommand({ id: 'cmd-2', status: 'succeeded' });
    const result = reconcile(['cmd-1', 'cmd-2', 'cmd-3', 'cmd-4'], {
      batchChunks: [
        { ids: ['cmd-1'], commands: [makeCommand({ status: 'accepted' })], settled: true },
        {
          ids: ['cmd-2', 'cmd-3', 'cmd-4'],
          commands: [terminal, makeCommand({ id: 'cmd-3', status: 'failed' })],
          settled: true,
        },
      ],
      processedTerminalIds: new Set(['cmd-3']),
    });
    expect(result.terminalCommands).toEqual([terminal]);
    expect(result.unavailableIds).toEqual(['cmd-4']);
  });
});

describe('invalidateSecurityAgentCommandObserver (push hint)', () => {
  it('invalidates the personal batch and active-command queries', () => {
    const invalidateQueries = vi.fn();
    const queryClient = { invalidateQueries };

    invalidateSecurityAgentCommandObserver(
      queryClient as never,
      makeTrpcStub() as never,
      'personal'
    );

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'getCommandStatuses'],
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['securityAgent', 'listActiveCommands'],
    });
  });

  it('invalidates only the pushed organization command-observer cache', async () => {
    const queryClient = new QueryClient();
    const org = (name: string, organizationId: string): readonly unknown[] => [
      'organizations',
      'securityAgent',
      name,
      { organizationId },
    ];
    const targeted = [org('getCommandStatuses', 'org_1'), org('listActiveCommands', 'org_1')];
    const untouched = [
      org('getCommandStatuses', 'org_2'),
      org('listActiveCommands', 'org_2'),
      ['securityAgent', 'getCommandStatuses'],
      ['securityAgent', 'listActiveCommands'],
    ];
    for (const queryKey of [...targeted, ...untouched]) {
      queryClient.setQueryData(queryKey, []);
    }

    invalidateSecurityAgentCommandObserver(queryClient, makeTrpcStub() as never, 'org_1');
    await Promise.resolve();

    const cache = queryClient.getQueryCache();
    const invalidated = (queryKey: readonly unknown[]) =>
      cache.find({ queryKey })?.state.isInvalidated;
    expect(targeted.map(queryKey => invalidated(queryKey))).toEqual([true, true]);
    expect(untouched.map(queryKey => invalidated(queryKey))).toEqual([false, false, false, false]);
    queryClient.clear();
  });
});
