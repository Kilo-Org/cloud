/* eslint-disable max-lines -- the bounded batch observer suite and shared scope invalidation suite share one harness. */
// P1-G-51b unit tests for the bounded batch observer's pure helpers: the
// 100-id slice, the procedure-missing fallback signature, the active-only
// poll interval, the terminal reconciliation (omission-equals-NOT_FOUND), and
// the push invalidation target. The hook wiring (enabled gating, no
// conditional hook call, reconnect defaults) is asserted in the mounted test.
import {
  getSecurityCommandInvalidationScopes,
  SECURITY_COMMAND_TYPES,
} from '@kilocode/app-shared/security-agent';
import type * as ReactQueryModule from '@tanstack/react-query';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import {
  activeCommandPollInterval,
  invalidateSecurityAgentCommandObserver,
  invalidateSecurityQueryScopes,
} from './use-security-agent-commands';
import { useDeleteFindingsByRepository } from './use-security-orphaned-findings';
import {
  makeCommand,
  makeIds,
  makeTrpcStub,
  reconcile,
  trpcError,
} from './use-security-agent-commands.test-helpers';
import { BATCH_COMMAND_LIMIT, chunkCommandIds, splitTrackedCommandIds } from '@/lib/security-agent';
import { type useTRPC } from '@/lib/trpc';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import { isMissingQueryProcedureError } from '@/lib/trpc-error';

const trpcMock = vi.hoisted(() => ({ current: {} as unknown }));
const mutationCapture = vi.hoisted(() => ({
  options: null as null | { onSettled?: () => Promise<void> },
  queryClient: { invalidateQueries: vi.fn(() => Promise.resolve(undefined)) },
  reset() {
    this.options = null;
  },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => trpcMock.current,
  trpcClient: {},
}));

vi.mock('@tanstack/react-query', async importOriginal => {
  const actual = await importOriginal<typeof ReactQueryModule>();
  return {
    ...actual,
    useMutation: (options: { onSettled?: () => Promise<void> }) => {
      mutationCapture.options = options;
      return {};
    },
    useQueryClient: () => mutationCapture.queryClient,
  };
});

vi.mock('@/i18n', () => ({
  i18n: { t: (key: string) => key },
}));

vi.mock('@/lib/refusal-toast', () => ({
  announceTrialRefusal: vi.fn(),
}));

vi.mock('@/lib/trial-refusal', () => ({
  useCanManageBilling: () => false,
  useBillingAction: () => undefined,
}));

vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock('@/lib/query/schedule-cache-maintenance', () => ({ scheduleCacheMaintenance: vi.fn() }));

function asTrpcStub(stub: unknown): ReturnType<typeof useTRPC> {
  return stub as ReturnType<typeof useTRPC>;
}

function asQueryClient(stub: { invalidateQueries: unknown }): QueryClient {
  return stub as unknown as QueryClient;
}

describe('invalidateSecurityQueryScopes (shared scope invalidation)', () => {
  const makeKeyer = (prefix: string) => (input?: unknown) =>
    input === undefined ? [prefix] : [prefix, input];

  function makeScopeTrpcStub() {
    const personal = {
      listFindings: { queryKey: makeKeyer('personal:listFindings') },
      getFinding: { queryKey: makeKeyer('personal:getFinding') },
      getAnalysis: { queryKey: makeKeyer('personal:getAnalysis') },
      getAnalysisCapacity: { queryKey: makeKeyer('personal:getAnalysisCapacity') },
      getStats: { queryKey: makeKeyer('personal:getStats') },
      getDashboardStats: { queryKey: makeKeyer('personal:getDashboardStats') },
      getLastSyncTime: { queryKey: makeKeyer('personal:getLastSyncTime') },
      getRepositories: { queryKey: makeKeyer('personal:getRepositories') },
      getRepositoryCount: { queryKey: makeKeyer('personal:getRepositoryCount') },
      getOrphanedRepositories: { queryKey: makeKeyer('personal:getOrphanedRepositories') },
      getAutoDismissEligible: { queryKey: makeKeyer('personal:getAutoDismissEligible') },
      getPermissionStatus: { queryKey: makeKeyer('personal:getPermissionStatus') },
      getConfig: { queryKey: makeKeyer('personal:getConfig') },
    };
    const organization = {
      listFindings: { queryKey: makeKeyer('org:listFindings') },
      getFinding: { queryKey: makeKeyer('org:getFinding') },
      getAnalysis: { queryKey: makeKeyer('org:getAnalysis') },
      getAnalysisCapacity: { queryKey: makeKeyer('org:getAnalysisCapacity') },
      getStats: { queryKey: makeKeyer('org:getStats') },
      getDashboardStats: { queryKey: makeKeyer('org:getDashboardStats') },
      getLastSyncTime: { queryKey: makeKeyer('org:getLastSyncTime') },
      getRepositories: { queryKey: makeKeyer('org:getRepositories') },
      getRepositoryCount: { queryKey: makeKeyer('org:getRepositoryCount') },
      getOrphanedRepositories: { queryKey: makeKeyer('org:getOrphanedRepositories') },
      getAutoDismissEligible: { queryKey: makeKeyer('org:getAutoDismissEligible') },
      getPermissionStatus: { queryKey: makeKeyer('org:getPermissionStatus') },
      getConfig: { queryKey: makeKeyer('org:getConfig') },
    };
    return {
      securityAgent: personal,
      organizations: { securityAgent: organization },
    };
  }

  it.each([
    { scope: 'personal', prefix: 'personal', expectedInput: undefined },
    { scope: 'org_1', prefix: 'org', expectedInput: { organizationId: 'org_1' } },
  ])(
    'invalidates config when the config scope is requested for $scope',
    async ({ scope, prefix, expectedInput }) => {
      const invalidateQueries = vi.fn(() => Promise.resolve(undefined));
      await invalidateSecurityQueryScopes(
        {
          trpc: asTrpcStub(makeScopeTrpcStub()),
          queryClient: asQueryClient({ invalidateQueries }),
        },
        scope,
        ['config']
      );

      expect(invalidateQueries).toHaveBeenCalledTimes(1);
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey:
          expectedInput === undefined
            ? [`${prefix}:getConfig`]
            : [`${prefix}:getConfig`, expectedInput],
      });
    }
  );

  it('targets only the supplied finding for personal findingDetails and analysis', async () => {
    const invalidateQueries = vi.fn(() => Promise.resolve(undefined));
    await invalidateSecurityQueryScopes(
      {
        trpc: asTrpcStub(makeScopeTrpcStub()),
        queryClient: asQueryClient({ invalidateQueries }),
        findingId: 'finding-1',
      },
      'personal',
      ['findingDetails', 'analysis']
    );

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['personal:getFinding', { id: 'finding-1' }],
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['personal:getAnalysis', { findingId: 'finding-1' }],
    });
    expect(invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ['personal:getFinding'],
    });
    expect(invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ['personal:getAnalysis'],
    });
  });

  it.each([
    { scope: 'personal', key: ['personal:getAnalysisCapacity'] },
    { scope: 'org_1', key: ['org:getAnalysisCapacity', { organizationId: 'org_1' }] },
  ])(
    'invalidates the analysis capacity probe alongside analysis for $scope',
    async ({ scope, key }) => {
      const invalidateQueries = vi.fn(() => Promise.resolve(undefined));
      await invalidateSecurityQueryScopes(
        {
          trpc: asTrpcStub(makeScopeTrpcStub()),
          queryClient: asQueryClient({ invalidateQueries }),
        },
        scope,
        ['analysis']
      );

      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: key });
    }
  );

  it('targets only the supplied finding for organization findingDetails and analysis', async () => {
    const invalidateQueries = vi.fn(() => Promise.resolve(undefined));
    await invalidateSecurityQueryScopes(
      {
        trpc: asTrpcStub(makeScopeTrpcStub()),
        queryClient: asQueryClient({ invalidateQueries }),
        findingId: 'finding-2',
      },
      'org_1',
      ['findingDetails', 'analysis']
    );

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['org:getFinding', { organizationId: 'org_1', id: 'finding-2' }],
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['org:getAnalysis', { organizationId: 'org_1', findingId: 'finding-2' }],
    });
    expect(invalidateQueries).not.toHaveBeenCalledWith({
      queryKey: ['org:getFinding', { organizationId: 'org_1' }],
    });
  });

  it.each([
    {
      scope: 'personal',
      listKey: ['personal:getRepositories'],
      countKey: ['personal:getRepositoryCount'],
    },
    {
      scope: 'org_1',
      listKey: ['org:getRepositories', { organizationId: 'org_1' }],
      countKey: ['org:getRepositoryCount', { organizationId: 'org_1' }],
    },
  ])(
    'invalidates the repository count alongside the repository list for $scope',
    async ({ scope, listKey, countKey }) => {
      const invalidateQueries = vi.fn(() => Promise.resolve(undefined));
      await invalidateSecurityQueryScopes(
        {
          trpc: asTrpcStub(makeScopeTrpcStub()),
          queryClient: asQueryClient({ invalidateQueries }),
        },
        scope,
        ['repositories']
      );

      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: listKey });
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: countKey });
    }
  );

  it('resolves only after every invalidation settles', async () => {
    let settle = (): void => undefined;
    const pending = new Promise<void>(resolve => {
      settle = resolve;
    });
    const invalidateQueries = vi.fn(() => pending);
    let settled = false;
    const result = invalidateSecurityQueryScopes(
      { trpc: asTrpcStub(makeScopeTrpcStub()), queryClient: asQueryClient({ invalidateQueries }) },
      'personal',
      ['config', 'dashboardStats']
    );
    const observeSettlement = (async () => {
      await result;
      settled = true;
    })();

    await Promise.resolve();
    expect(settled).toBe(false);
    settle();
    await result;
    await observeSettlement;
    expect(settled).toBe(true);
  });

  it.each([
    {
      scope: 'personal',
      orphanedKey: ['personal:getOrphanedRepositories'],
      autoDismissKey: ['personal:getAutoDismissEligible'],
    },
    {
      scope: 'org_1',
      orphanedKey: ['org:getOrphanedRepositories', { organizationId: 'org_1' }],
      autoDismissKey: ['org:getAutoDismissEligible', { organizationId: 'org_1' }],
    },
  ])(
    'invalidates orphanedRepositories and autoDismissEligible for $scope',
    async ({ scope, orphanedKey, autoDismissKey }) => {
      const invalidateQueries = vi.fn(() => Promise.resolve(undefined));
      await invalidateSecurityQueryScopes(
        {
          trpc: asTrpcStub(makeScopeTrpcStub()),
          queryClient: asQueryClient({ invalidateQueries }),
        },
        scope,
        ['orphanedRepositories', 'autoDismissEligible']
      );

      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: orphanedKey });
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: autoDismissKey });
    }
  );

  it.each([
    {
      scope: 'personal',
      keys: [
        ['personal:getFinding'],
        ['personal:getStats'],
        ['personal:getDashboardStats'],
        ['personal:getOrphanedRepositories'],
        ['personal:getAutoDismissEligible'],
      ],
    },
    {
      scope: 'org_1',
      keys: [
        ['org:getFinding', { organizationId: 'org_1' }],
        ['org:getStats', { organizationId: 'org_1' }],
        ['org:getDashboardStats', { organizationId: 'org_1' }],
        ['org:getOrphanedRepositories', { organizationId: 'org_1' }],
        ['org:getAutoDismissEligible', { organizationId: 'org_1' }],
      ],
    },
  ])(
    'deleting a repository findings invalidates every shared bulk-delete scope for $scope',
    async ({ scope, keys }) => {
      const invalidateQueries = mutationCapture.queryClient.invalidateQueries;
      invalidateQueries.mockClear();
      vi.mocked(scheduleCacheMaintenance).mockClear();
      mutationCapture.reset();
      trpcMock.current = makeScopeTrpcStub();

      useDeleteFindingsByRepository(scope);
      const options: { onSettled?: () => Promise<void> } | null = mutationCapture.options;
      expect(options?.onSettled).toBeTypeOf('function');
      await options?.onSettled?.();

      expect(invalidateQueries).toHaveBeenCalledTimes(keys.length);
      for (const key of keys) {
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: key });
      }
      expect(scheduleCacheMaintenance).toHaveBeenCalledTimes(1);
    }
  );

  it.each(SECURITY_COMMAND_TYPES)(
    'keeps %s command invalidation from widening to config',
    commandType => {
      const scopes = getSecurityCommandInvalidationScopes(commandType);
      expect(scopes).not.toContain('config');
    }
  );
});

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

describe('isMissingQueryProcedureError (fallback signature)', () => {
  const missingProcedureMessage = 'No "query"-procedure on path "securityAgent.getCommandStatuses"';

  it('engages only on the procedure-missing NOT_FOUND signature', () => {
    expect(isMissingQueryProcedureError(trpcError('NOT_FOUND', missingProcedureMessage))).toBe(
      true
    );
  });

  it('reads the signature from shaped and envelope-carried errors', () => {
    expect(
      isMissingQueryProcedureError({
        message: 'shape carry',
        shape: { data: { code: 'NOT_FOUND', message: missingProcedureMessage } },
      })
    ).toBe(true);
    expect(
      isMissingQueryProcedureError({
        data: { code: 'NOT_FOUND', message: missingProcedureMessage },
      })
    ).toBe(true);
    expect(
      isMissingQueryProcedureError({
        code: 'NOT_FOUND',
        message: missingProcedureMessage,
      })
    ).toBe(true);
  });

  it('rejects a bare NOT_FOUND (the per-command purge path)', () => {
    expect(
      isMissingQueryProcedureError(trpcError('NOT_FOUND', 'Security Agent command not found'))
    ).toBe(false);
  });

  it('rejects a non-NOT_FOUND code even with the procedure-missing message', () => {
    expect(
      isMissingQueryProcedureError(trpcError('INTERNAL_SERVER_ERROR', missingProcedureMessage))
    ).toBe(false);
  });

  it('rejects non-tRPC errors and empty values', () => {
    expect(isMissingQueryProcedureError(new Error('Network request failed'))).toBe(false);
    expect(isMissingQueryProcedureError(null)).toBe(false);
    expect(isMissingQueryProcedureError(undefined)).toBe(false);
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
    const commandStatusesKey = (
      organizationId: string,
      commandIds: string[]
    ): readonly unknown[] => [
      'organizations',
      'securityAgent',
      'getCommandStatuses',
      { organizationId, commandIds },
    ];
    const activeCommandsKey = (organizationId: string): readonly unknown[] => [
      'organizations',
      'securityAgent',
      'listActiveCommands',
      { organizationId },
    ];
    const targeted = [
      commandStatusesKey('org_1', ['cmd-1']),
      commandStatusesKey('org_1', ['cmd-2', 'cmd-3']),
      activeCommandsKey('org_1'),
    ];
    const untouched = [
      commandStatusesKey('org_2', ['cmd-4']),
      activeCommandsKey('org_2'),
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
    expect(targeted.map(queryKey => invalidated(queryKey))).toEqual([true, true, true]);
    expect(untouched.map(queryKey => invalidated(queryKey))).toEqual([false, false, false, false]);
    queryClient.clear();
  });
});
