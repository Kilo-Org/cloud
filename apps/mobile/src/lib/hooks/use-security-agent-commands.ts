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
  chunkTrackedCommandIds,
  isMissingBatchProcedureError,
  reconcileCommandStatuses,
  type SecurityCommand,
} from '@/lib/security-agent';
import { useTRPC } from '@/lib/trpc';

const COMMAND_POLL_INTERVAL_MS = 3000;
const EMPTY_COMMANDS: readonly SecurityCommand[] = [];
const EMPTY_COMMAND_IDS: readonly string[] = [];

// Compatibility: per-command polling fallback for servers without getCommandStatuses; remove when all deployed servers serve the batch procedure.
let batchProcedureUnavailable = false;

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

// 3s polling only while at least one returned command is still active.
export function activeCommandPollInterval(
  commands: readonly SecurityCommand[] | undefined
): number | false {
  return commands?.some(command => isActiveSecurityCommand(command))
    ? COMMAND_POLL_INTERVAL_MS
    : false;
}

// Registers a freshly created command for background tracking (polling +
// invalidation + toast) by the observer for the given scope. Mutation hooks
// call this from their `onSuccess` once a command id comes back.
export function trackSecurityAgentCommand(
  queryClient: QueryClient,
  scope: string,
  commandId: string
): void {
  queryClient.setQueryData<string[]>(securityCommandIdsKey(scope), old =>
    mergeTrackedCommandIds(old ?? [], [commandId])
  );
}

// Invalidation target for the `security_lifecycle` push consumer: a push that
// changes a command's terminal state must refetch the batch status and the
// active-command list immediately for the affected scope.
export function invalidateSecurityAgentCommandObserver(
  queryClient: QueryClient,
  trpc: ReturnType<typeof useTRPC>,
  scope: string
): void {
  if (isPersonalSecurityScope(scope)) {
    void queryClient.invalidateQueries({
      queryKey: trpc.securityAgent.getCommandStatuses.queryKey(),
    });
    void queryClient.invalidateQueries({
      queryKey: trpc.securityAgent.listActiveCommands.queryKey(),
    });
    return;
  }
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.securityAgent.getCommandStatuses.queryKey(),
  });
  void queryClient.invalidateQueries({
    queryKey: trpc.organizations.securityAgent.listActiveCommands.queryKey(),
  });
}

// Invalidates only the query families mapped to `scopes`, branching on
// personal vs. organization procedures (their input shapes are nominally
// distinct, so each branch stays fully separate rather than sharing a
// polymorphic "agent" reference). Exported so the `security_lifecycle` push
// consumer reuses the same scope-key invalidation instead of duplicating it.
export function invalidateSecurityQueryScopes(
  deps: { trpc: ReturnType<typeof useTRPC>; queryClient: QueryClient },
  scope: string,
  scopes: readonly SecurityQueryScope[]
): void {
  const { trpc, queryClient } = deps;
  const scopeSet = new Set(scopes);

  if (isPersonalSecurityScope(scope)) {
    const agent = trpc.securityAgent;
    if (scopeSet.has('findings')) {
      scheduleCacheMaintenance(() => {
        void reconcileFirstPage(queryClient, agent.listFindings.queryKey());
      });
    }
    if (scopeSet.has('findingDetails')) {
      void queryClient.invalidateQueries({ queryKey: agent.getFinding.queryKey() });
    }
    if (scopeSet.has('analysis')) {
      void queryClient.invalidateQueries({ queryKey: agent.getAnalysis.queryKey() });
    }
    if (scopeSet.has('stats')) {
      void queryClient.invalidateQueries({ queryKey: agent.getStats.queryKey() });
    }
    if (scopeSet.has('dashboardStats')) {
      void queryClient.invalidateQueries({ queryKey: agent.getDashboardStats.queryKey() });
    }
    if (scopeSet.has('lastSyncTime')) {
      void queryClient.invalidateQueries({ queryKey: agent.getLastSyncTime.queryKey() });
    }
    if (scopeSet.has('repositories')) {
      void queryClient.invalidateQueries({ queryKey: agent.getRepositories.queryKey() });
    }
    if (scopeSet.has('permissionStatus')) {
      void queryClient.invalidateQueries({ queryKey: agent.getPermissionStatus.queryKey() });
    }
    return;
  }

  const agent = trpc.organizations.securityAgent;
  const ownerInput = { organizationId: scope };
  if (scopeSet.has('findings')) {
    scheduleCacheMaintenance(() => {
      void reconcileFirstPage(queryClient, agent.listFindings.queryKey(ownerInput));
    });
  }
  if (scopeSet.has('findingDetails')) {
    void queryClient.invalidateQueries({ queryKey: agent.getFinding.queryKey(ownerInput) });
  }
  if (scopeSet.has('analysis')) {
    void queryClient.invalidateQueries({ queryKey: agent.getAnalysis.queryKey(ownerInput) });
  }
  if (scopeSet.has('stats')) {
    void queryClient.invalidateQueries({ queryKey: agent.getStats.queryKey(ownerInput) });
  }
  if (scopeSet.has('dashboardStats')) {
    void queryClient.invalidateQueries({ queryKey: agent.getDashboardStats.queryKey(ownerInput) });
  }
  if (scopeSet.has('lastSyncTime')) {
    void queryClient.invalidateQueries({ queryKey: agent.getLastSyncTime.queryKey(ownerInput) });
  }
  if (scopeSet.has('repositories')) {
    void queryClient.invalidateQueries({ queryKey: agent.getRepositories.queryKey(ownerInput) });
  }
  if (scopeSet.has('permissionStatus')) {
    void queryClient.invalidateQueries({
      queryKey: agent.getPermissionStatus.queryKey(ownerInput),
    });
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

// Polls for and reconciles background Security Agent commands (sync,
// dismiss, analysis, remediation) for one scope ('personal' or an
// organization id): recovers in-flight command ids via `listActiveCommands`,
// polls the tracked ids via bounded `getCommandStatuses` batch chunks every 3s
// while active, invalidates the affected query families on terminal state,
// shows one toast per terminal id, then drops it from the tracked list.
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
    refetchInterval: query =>
      query.state.data && query.state.data.length > 0 ? COMMAND_POLL_INTERVAL_MS : false,
  });
  const orgActive = useQuery({
    ...trpc.organizations.securityAgent.listActiveCommands.queryOptions({
      organizationId: scope,
    }),
    enabled: !isPersonal,
    refetchInterval: query =>
      query.state.data && query.state.data.length > 0 ? COMMAND_POLL_INTERVAL_MS : false,
  });
  const recoveredCommands = (isPersonal ? personalActive.data : orgActive.data) ?? EMPTY_COMMANDS;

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
    // `listActiveCommands` can lag one poll behind `getCommandStatuses` and
    // still report an already-terminal command as active. Filtering those
    // ids here stops us from re-adding a command the terminal-processing
    // effect below already toasted and dropped — otherwise its
    // `processedTerminalIdsRef` gate would keep that effect from ever
    // removing it again, stranding the id (and its idle query) in
    // `trackedIds` for the rest of the session.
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

  const chunks = useMemo(() => chunkTrackedCommandIds(trackedIds), [trackedIds]);
  const useBatchPath = !batchUnavailable;
  const perCommandIds = useBatchPath ? EMPTY_COMMAND_IDS : trackedIds;

  // One bounded batch query per chunk of at most 100 ids. Both personal and
  // org shapes stay mounted unconditionally; `enabled` picks the active one,
  // the same pattern as `personalActive`/`orgActive` above.
  const personalBatchQueries = useQueries({
    queries: chunks.map(commandIds => ({
      ...trpc.securityAgent.getCommandStatuses.queryOptions({ commandIds }),
      enabled: isPersonal && useBatchPath && commandIds.length > 0,
      refetchInterval: (query: { state: { data?: SecurityCommand[] } }) =>
        activeCommandPollInterval(query.state.data),
    })),
  });
  const orgBatchQueries = useQueries({
    queries: chunks.map(commandIds => ({
      ...trpc.organizations.securityAgent.getCommandStatuses.queryOptions({
        organizationId: scope,
        commandIds,
      }),
      enabled: !isPersonal && useBatchPath && commandIds.length > 0,
      refetchInterval: (query: { state: { data?: SecurityCommand[] } }) =>
        activeCommandPollInterval(query.state.data),
    })),
  });
  const batchQueries = isPersonal ? personalBatchQueries : orgBatchQueries;
  const missingBatchProcedureError = batchQueries.find(query =>
    isMissingBatchProcedureError(query.error)
  )?.error;

  // Per-command queries cover only every tracked id when the old-server
  // fallback is active; on the batch path all ids live in bounded chunks.
  const commandStatusQueries = useQueries({
    queries: perCommandIds.map(commandId => ({
      ...(isPersonal
        ? trpc.securityAgent.getCommandStatus.queryOptions({ commandId })
        : trpc.organizations.securityAgent.getCommandStatus.queryOptions({
            organizationId: scope,
            commandId,
          })),
      refetchInterval: (query: { state: { data?: SecurityCommand } }) =>
        query.state.data && isActiveSecurityCommand(query.state.data)
          ? COMMAND_POLL_INTERVAL_MS
          : false,
    })),
  });

  useEffect(() => {
    if (missingBatchProcedureError) {
      batchProcedureUnavailable = true;
      setBatchUnavailable(true);
    }
  }, [missingBatchProcedureError]);

  useEffect(() => {
    const perCommandResults = perCommandIds.map((id, index) => ({
      id,
      result: commandStatusQueries[index] ?? {},
    }));
    const batchResults = useBatchPath
      ? chunks.map((commandIds, index) => ({
          commandIds,
          commands: batchQueries[index]?.data,
          settled: batchQueries[index]?.data !== undefined,
        }))
      : [];
    const { terminalCommands, unavailableIds } = reconcileCommandStatuses({
      trackedIds,
      batchResults,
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
      invalidateSecurityQueryScopes(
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
    batchQueries,
    chunks,
    commandStatusQueries,
    trackedIds,
    scope,
    trackedIdsKey,
    useBatchPath,
    perCommandIds,
  ]);
}

// Test seam: resets the module-level fallback latch between tests.
export function _resetBatchProcedureAvailabilityForTests(): void {
  batchProcedureUnavailable = false;
}
