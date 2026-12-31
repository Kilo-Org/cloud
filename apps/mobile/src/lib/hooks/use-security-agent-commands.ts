/* eslint-disable max-lines -- the shared security query invalidation helper and command observer share one hook module */
import {
  getSecurityCommandInvalidationScopes,
  isActiveSecurityCommand,
  isPersonalSecurityScope,
  mergeTrackedCommandIds,
  securityCommandIdsKey,
  type SecurityQueryScope,
} from '@kilocode/app-shared/security-agent';
import { useEffect, useMemo, useRef, useState } from 'react';
import { type QueryClient, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';

import { i18n } from '@/i18n';
import { getSecurityCommandFailureMessage } from '@/lib/hooks/security-command-failure-copy';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { scheduleCacheMaintenance } from '@/lib/query/schedule-cache-maintenance';
import {
  chunkCommandIds,
  type OrganizationSecurityCommandStatusesInput,
  reconcileCommandStatuses,
  type SecurityCommand,
  type SecurityCommandBatch,
  splitTrackedCommandIds,
} from '@/lib/security-agent';
import { useTRPC } from '@/lib/trpc';
import { isMissingQueryProcedureError } from '@/lib/trpc-error';

const COMMAND_POLL_INTERVAL_MS = 3000;
const EMPTY_COMMANDS: readonly SecurityCommand[] = [];

export type SecuritySyncActivity = {
  syncRunning: boolean;
  updatedAt: number;
  readFailedAt: number;
};

export const EMPTY_SYNC_ACTIVITY: SecuritySyncActivity = {
  syncRunning: false,
  updatedAt: 0,
  readFailedAt: 0,
};

export function securitySyncActivityKey(scope: string) {
  return ['security-agent-sync-activity', scope] as const;
}

export function hasActiveSyncCommand(commands: readonly SecurityCommand[] | undefined): boolean {
  return (commands ?? []).some(
    command => command.commandType === 'sync' && isActiveSecurityCommand(command)
  );
}

// Compatibility: per-command polling fallback for servers without getCommandStatuses; remove when all deployed servers serve the batch procedure.
let batchProcedureUnavailable = false;

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

// 3s polling only while at least one returned command is still active.
export function activeCommandPollInterval(
  commands: readonly SecurityCommand[] | undefined
): number | false {
  const anyActive = commands?.some(command => isActiveSecurityCommand(command));
  return anyActive ? COMMAND_POLL_INTERVAL_MS : false;
}

// Status queries keep polling until their first successful response: a failed
// initial poll leaves `data` undefined, and stopping there would strand the
// active commands still reported by the recovered active list.
function observerCommandPollInterval(
  commands: readonly SecurityCommand[] | undefined
): number | false {
  return commands === undefined ? COMMAND_POLL_INTERVAL_MS : activeCommandPollInterval(commands);
}

// Registers a freshly created command for background tracking (polling, invalidation, toast).
export function trackSecurityAgentCommand(
  queryClient: QueryClient,
  scope: string,
  commandId: string
): void {
  queryClient.setQueryData<string[]>(securityCommandIdsKey(scope), old =>
    mergeTrackedCommandIds(old ?? [], [commandId])
  );
}

// Invalidation target for `security_lifecycle` pushes: refetch batch status and active commands
// immediately for the affected scope.
export function invalidateSecurityAgentCommandObserver(
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  scope: string
): void {
  if (isPersonalSecurityScope(scope)) {
    const agent = trpc.securityAgent;
    void queryClient.invalidateQueries({ queryKey: agent.getCommandStatuses.queryKey() });
    void queryClient.invalidateQueries({ queryKey: agent.listActiveCommands.queryKey() });
    return;
  }
  const agent = trpc.organizations.securityAgent;
  // React Query matches the query key's input object partially, so an
  // organization-only filter invalidates every cached command-status batch in
  // that scope. The procedure input also requires `commandIds`, which an
  // all-batches invalidation does not know.
  const scopeInput = { organizationId: scope };
  // SAFETY: the assertion only widens the filter object consumed by `queryKey`;
  // `commandIds` is never sent because no request uses this key.
  const commandStatusFilter = scopeInput as OrganizationSecurityCommandStatusesInput;
  void queryClient.invalidateQueries({
    queryKey: agent.getCommandStatuses.queryKey(commandStatusFilter),
  });
  void queryClient.invalidateQueries({
    queryKey: agent.listActiveCommands.queryKey({ organizationId: scope }),
  });
}

// Invalidates only the query families mapped to `scopes`, branching on personal vs. organization
// procedures (their input shapes are nominally distinct). Exported so the push consumer reuses it.
// When `findingId` is supplied, findingDetails and analysis invalidate only that finding.
// Findings reconciliation is scheduled synchronously unless `deferFindingsReconcile` is set,
// in which case it runs once all invalidations have settled.
export async function invalidateSecurityQueryScopes(
  deps: {
    trpc: ReturnType<typeof useTRPC>;
    queryClient: QueryClient;
    findingId?: string;
    deferFindingsReconcile?: boolean;
  },
  scope: string,
  scopes: readonly SecurityQueryScope[]
): Promise<void> {
  const { trpc, queryClient, findingId, deferFindingsReconcile = false } = deps;
  const pending: Promise<unknown>[] = [];
  const invalidate = (key: readonly unknown[]) => {
    pending.push(queryClient.invalidateQueries({ queryKey: key }));
  };

  const findingsKeys: (readonly unknown[])[] = [];
  const scheduleFindings = (key: readonly unknown[]) => {
    findingsKeys.push(key);
    if (!deferFindingsReconcile) {
      scheduleCacheMaintenance(() => void reconcileFirstPage(queryClient, key));
    }
  };

  const personalInvalidators = (agent: typeof trpc.securityAgent) =>
    ({
      findings: () => {
        scheduleFindings(agent.listFindings.queryKey());
      },
      findingDetails: () => {
        invalidate(
          findingId ? agent.getFinding.queryKey({ id: findingId }) : agent.getFinding.queryKey()
        );
      },
      analysis: () => {
        invalidate(
          findingId ? agent.getAnalysis.queryKey({ findingId }) : agent.getAnalysis.queryKey()
        );
        invalidate(agent.getAnalysisCapacity.queryKey());
      },
      stats: () => {
        invalidate(agent.getStats.queryKey());
      },
      dashboardStats: () => {
        invalidate(agent.getDashboardStats.queryKey());
      },
      lastSyncTime: () => {
        invalidate(agent.getLastSyncTime.queryKey());
      },
      repositories: () => {
        invalidate(agent.getRepositories.queryKey());
        invalidate(agent.getRepositoryCount.queryKey());
      },
      orphanedRepositories: () => {
        invalidate(agent.getOrphanedRepositories.queryKey());
      },
      // Mobile never queries auto-dismiss eligibility, and the server procedure
      // carries no UTS scope metadata, so there is nothing to invalidate here.
      autoDismissEligible: () => undefined,
      permissionStatus: () => {
        invalidate(agent.getPermissionStatus.queryKey());
      },
      config: () => {
        invalidate(agent.getConfig.queryKey());
      },
    }) satisfies Record<SecurityQueryScope, () => void>;

  const organizationInvalidators = (
    agent: typeof trpc.organizations.securityAgent,
    ownerInput: { organizationId: string }
  ) =>
    ({
      findings: () => {
        scheduleFindings(agent.listFindings.queryKey(ownerInput));
      },
      findingDetails: () => {
        invalidate(
          findingId
            ? agent.getFinding.queryKey({ ...ownerInput, id: findingId })
            : agent.getFinding.queryKey(ownerInput)
        );
      },
      analysis: () => {
        invalidate(
          findingId
            ? agent.getAnalysis.queryKey({ ...ownerInput, findingId })
            : agent.getAnalysis.queryKey(ownerInput)
        );
        invalidate(agent.getAnalysisCapacity.queryKey(ownerInput));
      },
      stats: () => {
        invalidate(agent.getStats.queryKey(ownerInput));
      },
      dashboardStats: () => {
        invalidate(agent.getDashboardStats.queryKey(ownerInput));
      },
      lastSyncTime: () => {
        invalidate(agent.getLastSyncTime.queryKey(ownerInput));
      },
      repositories: () => {
        invalidate(agent.getRepositories.queryKey(ownerInput));
        invalidate(agent.getRepositoryCount.queryKey(ownerInput));
      },
      orphanedRepositories: () => {
        invalidate(agent.getOrphanedRepositories.queryKey(ownerInput));
      },
      // Mobile never queries auto-dismiss eligibility, and the server procedure
      // carries no UTS scope metadata, so there is nothing to invalidate here.
      autoDismissEligible: () => undefined,
      permissionStatus: () => {
        invalidate(agent.getPermissionStatus.queryKey(ownerInput));
      },
      config: () => {
        invalidate(agent.getConfig.queryKey(ownerInput));
      },
    }) satisfies Record<SecurityQueryScope, () => void>;

  const invalidators = isPersonalSecurityScope(scope)
    ? personalInvalidators(trpc.securityAgent)
    : organizationInvalidators(trpc.organizations.securityAgent, { organizationId: scope });

  for (const name of new Set(scopes)) {
    invalidators[name]();
  }

  await Promise.all(pending);
  const findingsKey = findingsKeys[0];
  if (deferFindingsReconcile && findingsKey) {
    scheduleCacheMaintenance(() => void reconcileFirstPage(queryClient, findingsKey));
  }
}

function successMessageForCommand(command: SecurityCommand): string {
  if (command.commandType === 'dismiss_finding') {
    return command.status === 'no_op'
      ? i18n.t('securityAgent.commands.findingAlreadyDismissed')
      : i18n.t('securityAgent.commands.findingDismissed');
  }
  if (command.commandType === 'apply_auto_remediation') {
    return command.status === 'no_op'
      ? i18n.t('securityAgent.commands.noRemediationsQueued')
      : i18n.t('securityAgent.commands.remediationsQueued');
  }
  if (command.commandType === 'start_analysis') {
    return i18n.t('securityAgent.commands.analysisComplete');
  }
  return i18n.t('securityAgent.commands.syncComplete');
}

// Polls and reconciles background Security Agent commands for one scope ('personal' or an
// organization id): recovers in-flight ids, polls tracked ids via bounded 100-id batches every 3s
// while active, invalidates affected queries on terminal state, toasts once per terminal id, then
// drops it from the tracked list.
export function useSecurityAgentCommands(scope: string): void {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const isPersonal = isPersonalSecurityScope(scope);
  const trackedIdsKey = securityCommandIdsKey(scope);
  const processedTerminalIdsRef = useRef<Set<string>>(new Set());
  const [batchUnavailable, setBatchUnavailable] = useState(batchProcedureUnavailable);

  const personalActive = useQuery({
    ...trpc.securityAgent.listActiveCommands.queryOptions(),
    enabled: isPersonal,
    refetchInterval: false,
  });
  const orgActive = useQuery({
    ...trpc.organizations.securityAgent.listActiveCommands.queryOptions({
      organizationId: scope,
    }),
    enabled: !isPersonal,
    refetchInterval: false,
  });
  const activeQuery = isPersonal ? personalActive : orgActive;
  const recoveredCommands = activeQuery.data ?? EMPTY_COMMANDS;

  // A local-only cache slot for the tracked id list — read reactively via
  // `useQuery` so writes from `trackSecurityAgentCommand` (called by
  // mutation hooks elsewhere) trigger a re-render here too.
  const { data: trackedIds } = useQuery({
    queryKey: trackedIdsKey,
    queryFn: () => queryClient.getQueryData<string[]>(trackedIdsKey) ?? [],
    initialData: () => queryClient.getQueryData<string[]>(trackedIdsKey) ?? [],
    staleTime: Infinity,
    enabled: false,
  });

  useEffect(() => {
    // `listActiveCommands` can lag `getCommandStatuses` and still report a terminal command as
    // active. Filtering those ids stops us re-adding one already toasted and dropped, which the
    // `processedTerminalIdsRef` gate would otherwise strand in `trackedIds`.
    const merged = mergeTrackedCommandIds(
      recoveredCommands
        .map(command => command.id)
        .filter(id => !processedTerminalIdsRef.current.has(id)),
      trackedIds
    );
    if (!sameIds(merged, trackedIds)) {
      queryClient.setQueryData(trackedIdsKey, merged);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- recoveredCommands is derived per render; comparing by content via sameIds avoids the loop
  }, [recoveredCommands, trackedIds, queryClient, trackedIdsKey]);

  const useBatchPath = !batchUnavailable;
  const { batchIds, overflowBatchIds, perCommandIds } = useMemo(() => {
    const split = splitTrackedCommandIds(trackedIds);
    return {
      batchIds: split.batchIds,
      overflowBatchIds: useBatchPath ? chunkCommandIds(split.overflowIds) : [],
      perCommandIds: useBatchPath ? [] : trackedIds,
    };
  }, [trackedIds, useBatchPath]);

  // One bounded batch query for the first 100 ids. Both personal and org
  // shapes stay mounted unconditionally; `enabled` picks the active one, the
  // same pattern as `personalActive`/`orgActive` above.
  const personalBatchStatus = useQuery({
    ...trpc.securityAgent.getCommandStatuses.queryOptions({ commandIds: batchIds }),
    enabled: isPersonal && useBatchPath && batchIds.length > 0,
    refetchInterval: query => observerCommandPollInterval(query.state.data),
  });
  const orgBatchStatus = useQuery({
    ...trpc.organizations.securityAgent.getCommandStatuses.queryOptions({
      organizationId: scope,
      commandIds: batchIds,
    }),
    enabled: !isPersonal && useBatchPath && batchIds.length > 0,
    refetchInterval: query => observerCommandPollInterval(query.state.data),
  });
  const batchStatusQuery = isPersonal ? personalBatchStatus : orgBatchStatus;

  // Overflow ids are chunked into bounded batch queries, each polling while its commands are active.
  const overflowBatchQueries = useQueries({
    queries: overflowBatchIds.map(commandIds => ({
      ...(isPersonal
        ? trpc.securityAgent.getCommandStatuses.queryOptions({ commandIds })
        : trpc.organizations.securityAgent.getCommandStatuses.queryOptions({
            organizationId: scope,
            commandIds,
          })),
      enabled: useBatchPath,
      refetchInterval: (query: { state: { data?: SecurityCommandBatch } }) =>
        observerCommandPollInterval(query.state.data),
    })),
  });

  // Per-command queries cover every id only when the old-server fallback is active.
  const commandStatusQueries = useQueries({
    queries: perCommandIds.map(commandId => ({
      ...(isPersonal
        ? trpc.securityAgent.getCommandStatus.queryOptions({ commandId })
        : trpc.organizations.securityAgent.getCommandStatus.queryOptions({
            organizationId: scope,
            commandId,
          })),
      refetchInterval: (query: { state: { data?: SecurityCommand } }) =>
        query.state.data === undefined || isActiveSecurityCommand(query.state.data)
          ? COMMAND_POLL_INTERVAL_MS
          : false,
    })),
  });

  const hasMissingBatchProcedureError =
    isMissingQueryProcedureError(batchStatusQuery.error) ||
    overflowBatchQueries.some(query => isMissingQueryProcedureError(query.error));
  useEffect(() => {
    if (hasMissingBatchProcedureError) {
      batchProcedureUnavailable = true;
      setBatchUnavailable(true);
    }
  }, [hasMissingBatchProcedureError]);
  useEffect(() => {
    const primaryCommands = batchStatusQuery.data;
    const batchChunks = useBatchPath
      ? [
          { ids: batchIds, commands: primaryCommands, settled: primaryCommands !== undefined },
          ...overflowBatchIds.map((ids, index) => {
            const commands = overflowBatchQueries[index]?.data;
            return { ids, commands, settled: commands !== undefined };
          }),
        ]
      : [];
    const perCommandResults = perCommandIds.map((id, index) => ({
      id,
      result: commandStatusQueries[index] ?? {},
    }));
    const { terminalCommands, unavailableIds } = reconcileCommandStatuses({
      trackedIds,
      batchChunks,
      perCommandResults,
      processedTerminalIds: processedTerminalIdsRef.current,
    });

    if (terminalCommands.length === 0 && unavailableIds.length === 0) {
      return;
    }
    if (unavailableIds.length > 0) {
      announcingToast.error(i18n.t('securityAgent.queuedActionUntracked'));
      for (const id of unavailableIds) {
        processedTerminalIdsRef.current.add(id);
      }
    }

    for (const command of terminalCommands) {
      processedTerminalIdsRef.current.add(command.id);
      if (command.status === 'failed') {
        announcingToast.error(getSecurityCommandFailureMessage(command));
      } else {
        announcingToast.success(successMessageForCommand(command));
      }
      void invalidateSecurityQueryScopes(
        { trpc, queryClient },
        scope,
        getSecurityCommandInvalidationScopes(command.commandType)
      );
    }

    const terminalIds = new Set(terminalCommands.map(command => command.id));
    const completedIds = new Set([...terminalIds, ...unavailableIds]);
    queryClient.setQueryData(
      trackedIdsKey,
      trackedIds.filter(id => !completedIds.has(id))
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- trpc/queryClient are stable; trackedIds/scope drive the effect body directly
  }, [
    batchStatusQuery.data,
    overflowBatchQueries,
    commandStatusQueries,
    trackedIds,
    scope,
    trackedIdsKey,
    useBatchPath,
    batchIds,
    overflowBatchIds,
    perCommandIds,
  ]);

  useEffect(() => {
    const polledById = new Map<string, SecurityCommand>();
    const addPolled = (commands: readonly SecurityCommand[] | undefined) => {
      for (const command of commands ?? []) {
        // A later polled source supersedes an earlier one for the same id: a
        // stale batch entry must not keep a command active after its
        // per-command status reported terminal.
        polledById.set(command.id, command);
      }
    };
    addPolled(batchStatusQuery.data);
    for (const query of overflowBatchQueries) {
      addPolled(query.data);
    }
    for (const query of commandStatusQueries) {
      if (query.data) {
        addPolled([query.data]);
      }
    }
    const recovered = recoveredCommands.filter(
      command => !processedTerminalIdsRef.current.has(command.id) && !polledById.has(command.id)
    );
    const syncRunning = hasActiveSyncCommand([...polledById.values(), ...recovered]);
    const updatedAt = Math.max(
      activeQuery.dataUpdatedAt,
      batchStatusQuery.dataUpdatedAt,
      ...overflowBatchQueries.map(query => query.dataUpdatedAt),
      ...commandStatusQueries.map(query => query.dataUpdatedAt)
    );
    const readFailedAt = Math.max(
      activeQuery.errorUpdatedAt,
      isMissingQueryProcedureError(batchStatusQuery.error) ? 0 : batchStatusQuery.errorUpdatedAt,
      ...overflowBatchQueries.map(query =>
        isMissingQueryProcedureError(query.error) ? 0 : query.errorUpdatedAt
      ),
      ...commandStatusQueries.map(query => query.errorUpdatedAt)
    );
    queryClient.setQueryData<SecuritySyncActivity>(securitySyncActivityKey(scope), previous => {
      const next: SecuritySyncActivity = {
        syncRunning,
        updatedAt: Math.max(previous?.updatedAt ?? 0, updatedAt),
        readFailedAt: Math.max(previous?.readFailedAt ?? 0, readFailedAt),
      };
      if (
        previous &&
        previous.syncRunning === next.syncRunning &&
        previous.updatedAt === next.updatedAt &&
        previous.readFailedAt === next.readFailedAt
      ) {
        return previous;
      }
      return next;
    });
  }, [
    activeQuery.data,
    activeQuery.dataUpdatedAt,
    activeQuery.errorUpdatedAt,
    batchStatusQuery.data,
    batchStatusQuery.dataUpdatedAt,
    batchStatusQuery.error,
    batchStatusQuery.errorUpdatedAt,
    overflowBatchQueries,
    commandStatusQueries,
    recoveredCommands,
    trackedIds,
    scope,
    queryClient,
  ]);
}

// Test seam: resets the module-level fallback latch between tests.
export function _resetBatchProcedureAvailabilityForTests(): void {
  batchProcedureUnavailable = false;
}
