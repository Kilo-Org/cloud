import { isPersonalSecurityScope } from '@kilocode/app-shared/security-agent';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useTRPC } from '@/lib/trpc';
import {
  EMPTY_SYNC_ACTIVITY,
  hasActiveSyncCommand,
  type SecuritySyncActivity,
  securitySyncActivityKey,
} from './use-security-agent-commands';

// The command observer already polls a tracked sync every 3 s; the dashboard
// reads the same list, so it shares that cadence instead of inventing another.
const SYNC_POLL_INTERVAL_MS = 3000;

/**
 * Whether the server still holds a sync command for this scope, and keeps that
 * read polling while `watching`.
 *
 * A sync outlives the request that started it: the 202 means the command was
 * accepted, not finished, and a second submit while it runs is answered with
 * the ledger's in-progress conflict. The command observer owns status polling
 * and publishes the derived run state on a scope-keyed local cache slot; this
 * hook reads that slot and only polls `listActiveCommands` as a discovery
 * fallback while watching for a run the observer has not reported yet.
 *
 * `updatedAt` is the last successful read's timestamp: a caller that starts
 * watching at time T can tell a fresh, empty answer from a cached one that
 * predates its own subject. `readFailedAt` is the last failed read's: a poll
 * that errors never advances `updatedAt`, so a caller must be able to tell
 * "nothing to report" from "nothing can be read".
 */
export function useSecurityAgentSyncRunning(scope: string, watching: boolean) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const isPersonal = isPersonalSecurityScope(scope);
  const activityKey = securitySyncActivityKey(scope);
  // The command observer owns the active-sync polling loop and publishes its
  // derived state here; subscribing to the local-only slot keeps this hook in
  // step without issuing a second status request.
  const { data: syncActivity } = useQuery({
    queryKey: activityKey,
    queryFn: () =>
      queryClient.getQueryData<SecuritySyncActivity>(activityKey) ?? EMPTY_SYNC_ACTIVITY,
    initialData: () =>
      queryClient.getQueryData<SecuritySyncActivity>(activityKey) ?? EMPTY_SYNC_ACTIVITY,
    staleTime: Infinity,
    enabled: false,
  });
  const syncObserved = syncActivity;
  // Discovery fallback only: while watching for a run the observer has not
  // reported yet, poll the active list until the observer confirms it.
  const refetchInterval = () =>
    watching && !syncObserved.syncRunning ? SYNC_POLL_INTERVAL_MS : false;
  // Personal and org procedures resolve to nominally distinct option types, so
  // both stay mounted and `enabled` picks the active one (see use-security-agent.ts).
  const personal = useQuery({
    ...trpc.securityAgent.listActiveCommands.queryOptions(),
    enabled: isPersonal,
    refetchInterval,
  });
  const organization = useQuery({
    ...trpc.organizations.securityAgent.listActiveCommands.queryOptions({
      organizationId: scope,
    }),
    enabled: !isPersonal,
    refetchInterval,
  });
  const query = isPersonal ? personal : organization;
  const hasObserverSnapshot = syncObserved.updatedAt > 0 || syncObserved.readFailedAt > 0;
  // Prefer whichever source produced the newer successful read. An observer
  // snapshot wins over an older active-list response so a stale list cannot
  // resurrect a sync the status poll reported terminal; a newer successful
  // active-list read wins over an older snapshot so a snapshot that has not
  // caught up cannot clear a run the list still reports.
  const activeListIsNewer = query.dataUpdatedAt > syncObserved.updatedAt;
  const syncRunning =
    !hasObserverSnapshot || activeListIsNewer
      ? hasActiveSyncCommand(query.data)
      : syncObserved.syncRunning;
  return {
    syncRunning,
    updatedAt: Math.max(syncObserved.updatedAt, query.dataUpdatedAt),
    // A failed read cannot tell a finished run from a running one, so a caller
    // waiting for its own submit must not treat the silence as progress.
    readFailedAt: Math.max(syncObserved.readFailedAt, query.errorUpdatedAt),
  };
}
