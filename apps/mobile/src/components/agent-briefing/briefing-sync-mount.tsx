import { partialMatchKey, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { useBriefingDismissals } from '@/lib/agent-briefing';
import {
  briefingSummaryStatusTerminalError,
  briefingSyncDelayMs,
  readableBriefingOrganizationIds,
} from '@/lib/agent-briefing-state';
import { purgeInaccessibleBriefingCache } from '@/lib/agent-briefing-cache';
import { staleBriefingQueryKeys } from '@/lib/agent-briefing-stale';
import { briefingDismissalKey, rememberAnnouncedDismissal } from '@/lib/agent-briefing-drain';
import {
  type BriefingDismissal,
  briefingDismissalsQueryKey,
} from '@/lib/agent-briefing-dismissals';
import { useAuth } from '@/lib/auth/auth-context';
import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useOfflineBannerState } from '@/lib/hooks/use-offline-banner-state';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';
import { type SurfaceAttempt } from '@/lib/surface-feedback';
import { useTRPC } from '@/lib/trpc';
import { parseTimestamp } from '@/lib/utils';

/** The dismissal drain could not finish a step; the ladder owns the retry. */
type DrainFailure = { readonly kind: 'sync-failed' };

/** A bounded batch keeps a large offline backlog from holding one timer open. */
const DISMISSAL_BATCH_SIZE = 8;

export function BriefingSyncMount() {
  const trpc = useTRPC();
  const client = useQueryClient();
  const { authEpoch, isSigningOut } = useAuth();
  const { userId } = useCurrentUserId();
  const { isActive } = useAppLifecycle();
  const offline = useOfflineBannerState();
  const { data, save } = useBriefingDismissals();
  const { mutateAsync: saveJournal, isPending: savingJournal } = save;
  const memberships = useOrganizationsList();
  const { feedback: drainPhase, begin: beginDrain } = useSurfaceFeedback<DrainFailure>();
  const [failures, setFailures] = useState(0);
  const lifecycleRef = useRef({ isActive, offline });
  lifecycleRef.current = { isActive, offline };
  // Hidden briefs whose failed dismissal the user already heard about. The
  // background retry ladder owns the recovery, so each report gets one
  // announcement, not one per attempt. The window is bounded and cleared per
  // account for the same reason `useSessionAutoApprove` bounds its ids.
  const announcedDismissFailures = useRef<Set<string>>(new Set());
  useEffect(() => {
    announcedDismissFailures.current.clear();
  }, [userId, authEpoch]);
  const { mutateAsync: dismissBatch } = useMutation(
    trpc.agentBriefing.dismissBatch.mutationOptions({})
  );

  useEffect(() => {
    if (!memberships.isSuccess || !userId || isSigningOut) {
      return;
    }
    const organizationIds = readableBriefingOrganizationIds(memberships.data);
    void (async () => {
      try {
        await purgeInaccessibleBriefingCache(client, { userId, authEpoch }, organizationIds);
      } catch {
        // Best-effort cleanup; the preferences refetch already shows its own
        // error state, so a failed purge adds nothing the user can act on.
      }
    })();
  }, [authEpoch, client, isSigningOut, memberships.data, memberships.isSuccess, userId]);

  useEffect(() => {
    setFailures(0);
  }, [isActive, offline, userId, authEpoch]);

  useEffect(() => {
    if (
      drainPhase.status === 'pending' ||
      savingJournal ||
      offline ||
      !isActive ||
      isSigningOut ||
      isSignOutActive() ||
      !isCurrentAuthEpoch(authEpoch) ||
      !data
    ) {
      return undefined;
    }
    const pending = data.filter(
      item => !item.synced && parseTimestamp(item.expiresAt).getTime() > Date.now()
    );
    const delay = briefingSyncDelayMs(failures);
    if (pending.length === 0 || delay === null) {
      return undefined;
    }
    function currentJournal(): BriefingDismissal[] {
      return client.getQueryData<BriefingDismissal[]>(briefingDismissalsQueryKey(userId)) ?? [];
    }

    type BatchOutcome =
      | { readonly kind: 'neutral' }
      | {
          readonly kind: 'retry';
          readonly failureReportIds: readonly string[];
          readonly journalFailureReportIds: readonly string[];
        }
      | {
          readonly kind: 'done';
          readonly failureReportIds: readonly string[];
          readonly settledCount: number;
        };

    function isCurrentAttempt(attempt: SurfaceAttempt<DrainFailure>): boolean {
      return (
        attempt.owns() &&
        isCurrentAuthEpoch(authEpoch) &&
        !isSignOutActive() &&
        lifecycleRef.current.isActive &&
        !lifecycleRef.current.offline
      );
    }

    /**
     * Post one bounded batch of pending dismissals in a single mutation.
     * Successes, denials, and missing reports settle; transient failures and
     * any report the response omits stay pending for the ladder. Settled entries
     * are applied to the latest journal through its owner and persisted once, so
     * a concurrent local dismissal is preserved.
     */
    async function drainOnce(attempt: SurfaceAttempt<DrainFailure>): Promise<BatchOutcome> {
      if (!isCurrentAttempt(attempt)) {
        return { kind: 'neutral' };
      }
      const now = Date.now();
      const batch = currentJournal()
        .filter(entry => !entry.synced && parseTimestamp(entry.expiresAt).getTime() > now)
        .slice(0, DISMISSAL_BATCH_SIZE);
      if (batch.length === 0) {
        return { kind: 'neutral' };
      }
      const uniqueReportIds = [...new Set(batch.map(entry => entry.reportId))];
      let settledReportIds: ReadonlySet<string> = new Set();
      let failureReportIds: string[] = uniqueReportIds;
      try {
        const result = await dismissBatch({ reportIds: uniqueReportIds });
        if (!isCurrentAttempt(attempt)) {
          return { kind: 'neutral' };
        }
        settledReportIds = new Set([
          ...result.dismissedIds,
          ...result.missingIds,
          ...result.forbiddenIds,
        ]);
        failureReportIds = uniqueReportIds.filter(reportId => !settledReportIds.has(reportId));
      } catch {
        if (!isCurrentAttempt(attempt)) {
          return { kind: 'neutral' };
        }
        // Per-report missing and forbidden outcomes travel in the payload.
        // A batch-level RPC error means the batch never settled, so every
        // entry stays pending for the retry ladder.
        settledReportIds = new Set();
        failureReportIds = uniqueReportIds;
      }
      const settledEntries = batch.filter(entry => settledReportIds.has(entry.reportId));
      let settledCount = 0;
      if (settledEntries.length > 0) {
        const settledKeys = new Set(settledEntries.map(entry => briefingDismissalKey(entry)));
        const hasPendingMatch = currentJournal().some(
          entry => !entry.synced && settledKeys.has(briefingDismissalKey(entry))
        );
        if (hasPendingMatch) {
          const matchedKeys = new Set<string>();
          try {
            await saveJournal((current: BriefingDismissal[]) =>
              current.map(entry => {
                if (entry.synced) {
                  return entry;
                }
                const key = briefingDismissalKey(entry);
                if (!settledKeys.has(key)) {
                  return entry;
                }
                matchedKeys.add(key);
                return { ...entry, synced: true };
              })
            );
            settledCount = matchedKeys.size;
          } catch {
            if (!isCurrentAttempt(attempt)) {
              return { kind: 'neutral' };
            }
            return {
              kind: 'retry',
              failureReportIds,
              journalFailureReportIds: settledEntries.map(entry => entry.reportId),
            };
          }
        }
      }
      if (!isCurrentAttempt(attempt)) {
        return { kind: 'neutral' };
      }
      return { kind: 'done', failureReportIds, settledCount };
    }
    const timer = setTimeout(() => {
      const attempt = beginDrain();
      if (attempt === null) {
        return;
      }
      void (async () => {
        const outcome = await drainOnce(attempt);
        if (outcome.kind === 'neutral') {
          attempt.abandon();
          return;
        }
        if (!isCurrentAttempt(attempt)) {
          attempt.abandon();
          return;
        }
        const failureReportIds = outcome.failureReportIds;
        const journalFailureReportIds =
          outcome.kind === 'retry' ? outcome.journalFailureReportIds : [];
        if (outcome.kind === 'retry' || failureReportIds.length > 0) {
          setFailures(count => count + 1);
          attempt.fail({ kind: 'sync-failed' });
          for (const reportId of failureReportIds) {
            if (!announcedDismissFailures.current.has(reportId)) {
              rememberAnnouncedDismissal(announcedDismissFailures.current, reportId);
              toast.error(i18n.t('agentBriefing.dismissFailed'));
            }
          }
          // One journal write covers the whole batch, so its failure is one
          // batch-level announcement rather than one toast per settled report.
          let unannouncedJournalFailure = false;
          for (const reportId of journalFailureReportIds) {
            if (!announcedDismissFailures.current.has(reportId)) {
              unannouncedJournalFailure = true;
            }
            rememberAnnouncedDismissal(announcedDismissFailures.current, reportId);
          }
          if (unannouncedJournalFailure) {
            toast.error(i18n.t('agentBriefing.dismissFailed'));
          }
        } else {
          setFailures(0);
          attempt.succeed();
        }
        if (outcome.kind === 'retry' || outcome.settledCount === 0) {
          return;
        }
        // The settled list already reached the cache through the journal's
        // optimistic write; one refresh covers the whole batch.
        await reconcileFirstPage(client, trpc.agentBriefing.list.pathFilter().queryKey);
      })();
    }, delay);
    return () => {
      clearTimeout(timer);
    };
  }, [
    authEpoch,
    beginDrain,
    client,
    data,
    dismissBatch,
    drainPhase.status,
    failures,
    isActive,
    isSigningOut,
    offline,
    saveJournal,
    savingJournal,
    trpc,
    userId,
  ]);

  useEffect(() => {
    if (!isActive || offline) {
      return;
    }
    // A terminal summary-status error is final until the report itself
    // changes; reconciling that entry would refetch past its disabled query
    // and retry a response the server already settled.
    const terminalSummaryStatusKeys = client
      .getQueryCache()
      .findAll({ queryKey: trpc.agentBriefing.summaryStatus.pathFilter().queryKey })
      .filter(query => briefingSummaryStatusTerminalError(query.state.error))
      .map(query => query.queryKey);
    for (const queryKey of staleBriefingQueryKeys(client, trpc.agentBriefing.pathKey())) {
      if (!terminalSummaryStatusKeys.some(key => partialMatchKey(queryKey, key))) {
        void reconcileFirstPage(client, queryKey, { exact: true });
      }
    }
  }, [client, isActive, offline, trpc]);

  return null;
}
