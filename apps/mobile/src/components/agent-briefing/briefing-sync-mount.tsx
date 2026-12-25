import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import {
  useBriefingDismissals,
  useBriefingInvalidation,
  useBriefingPreferences,
} from '@/lib/agent-briefing';
import {
  briefingAccessDenied,
  briefingReportMissing,
  briefingSyncDelayMs,
  readableBriefingOrganizationIds,
} from '@/lib/agent-briefing-state';
import { purgeInaccessibleBriefingCache } from '@/lib/agent-briefing-cache';
import { type BriefingDismissal } from '@/lib/agent-briefing-dismissals';
import { useAuth } from '@/lib/auth/auth-context';
import { isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useOfflineBannerState } from '@/lib/hooks/use-offline-banner-state';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { type SurfaceAttempt } from '@/lib/surface-feedback';
import { useTRPC } from '@/lib/trpc';

/** The dismissal drain could not finish a step; the ladder owns the retry. */
type DrainFailure = { readonly kind: 'sync-failed' };

/**
 * One report id per already-announced hidden brief; a small window keeps the
 * mount's memory bounded for a session that dismisses many briefs.
 */
const MAX_ANNOUNCED_DISMISSALS = 64;

/** How many offline dismissals post at once before a failure stops the batch. */
const MAX_CONCURRENT_DISMISSALS = 4;

function rememberAnnouncedDismissal(announced: Set<string>, reportId: string): void {
  announced.add(reportId);
  if (announced.size <= MAX_ANNOUNCED_DISMISSALS) {
    return;
  }
  const oldest = announced.values().next().value;
  if (oldest !== undefined) {
    announced.delete(oldest);
  }
}

export function BriefingSyncMount() {
  const trpc = useTRPC();
  const client = useQueryClient();
  const { authEpoch, isSigningOut } = useAuth();
  const { userId } = useCurrentUserId();
  const { isActive } = useAppLifecycle();
  const offline = useOfflineBannerState();
  const preferences = useBriefingPreferences();
  useBriefingInvalidation(preferences.error);
  const { data, save } = useBriefingDismissals();
  const { mutateAsync: saveJournal, isPending: savingJournal } = save;
  const memberships = useOrganizationsList();
  const { feedback: drainPhase, begin: beginDrain } = useSurfaceFeedback<DrainFailure>();
  const [failures, setFailures] = useState(0);
  // Hidden briefs whose failed dismissal the user already heard about. The
  // background retry ladder owns the recovery, so each report gets one
  // announcement, not one per attempt. The window is bounded and cleared per
  // account for the same reason `useSessionAutoApprove` bounds its ids.
  const announcedDismissFailures = useRef<Set<string>>(new Set());
  useEffect(() => {
    announcedDismissFailures.current.clear();
  }, [userId, authEpoch]);
  const { mutateAsync: dismiss } = useMutation(trpc.agentBriefing.dismiss.mutationOptions({}));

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
      !data
    ) {
      return undefined;
    }
    const pending = data.filter(item => !item.synced && Date.parse(item.expiresAt) > Date.now());
    const delay = briefingSyncDelayMs(failures);
    if (pending.length === 0 || delay === null) {
      return undefined;
    }
    type DrainBatchResult =
      | { readonly kind: 'neutral' }
      | {
          readonly kind: 'done';
          readonly persisted: number;
          readonly failedReportIds: readonly string[];
        };

    /**
     * Drain every pending dismissal through a bounded-concurrency worker pool,
     * then merge the settled entries against the latest cached journal —
     * preserving any entry added while the batch was in flight — in one write.
     * A denial or a report that is gone settles too, as it always did; a
     * rejected dismissal or a failed journal write leaves report ids to retry
     * and announce once each.
     */
    async function drainOnce(attempt: SurfaceAttempt<DrainFailure>): Promise<DrainBatchResult> {
      const canPublish = () => isCurrentAuthEpoch(authEpoch) && attempt.owns();
      if (!canPublish()) {
        return { kind: 'neutral' };
      }
      const pendingDismissals = (
        client.getQueryData<BriefingDismissal[]>(['agent-briefing-dismissals', userId]) ?? []
      ).filter(entry => !entry.synced && Date.parse(entry.expiresAt) > Date.now());
      if (pendingDismissals.length === 0) {
        return { kind: 'neutral' };
      }
      const settledReportIds = new Set<string>();
      const failedReportIds = new Set<string>();
      const initialWindowSize = Math.min(pendingDismissals.length, MAX_CONCURRENT_DISMISSALS);
      let nextIndex = 0;
      let initialCompleted = 0;
      let initialSettled = 0;
      const drainState = { aborted: false, gateOpen: false };
      let openGate: () => void = () => undefined;
      const initialGate = new Promise<void>(resolve => {
        openGate = () => {
          if (drainState.gateOpen) {
            return;
          }
          drainState.gateOpen = true;
          resolve();
        };
      });
      const stopClaiming = () => {
        drainState.aborted = true;
        openGate();
      };
      const isAborted = (): boolean => drainState.aborted;
      const worker = async (): Promise<void> => {
        if (isAborted()) {
          return;
        }
        if (!canPublish()) {
          stopClaiming();
          return;
        }
        const index = nextIndex;
        if (index >= pendingDismissals.length) {
          return;
        }
        if (index >= initialWindowSize && !drainState.gateOpen) {
          await initialGate;
          if (isAborted()) {
            return;
          }
          return worker();
        }
        nextIndex += 1;
        const item = pendingDismissals[index];
        if (!item) {
          return;
        }
        const isInitial = index < initialWindowSize;
        let settled = false;
        try {
          await dismiss({ reportId: item.reportId });
          settled = true;
        } catch (error) {
          if (briefingAccessDenied(error) || briefingReportMissing(error)) {
            settled = true;
          }
        }
        if (!canPublish()) {
          stopClaiming();
          return;
        }
        if (settled) {
          settledReportIds.add(item.reportId);
          if (isInitial) {
            initialSettled += 1;
            openGate();
          }
        } else {
          failedReportIds.add(item.reportId);
        }
        if (isInitial) {
          initialCompleted += 1;
          if (initialCompleted === initialWindowSize) {
            // An outage fails the whole first window: stop claiming the rest
            // until the retry ladder brings the app back.
            if (initialSettled === 0) {
              drainState.aborted = true;
            }
            openGate();
          }
        }
        return worker();
      };
      await Promise.all(Array.from({ length: initialWindowSize }, () => worker()));
      if (!canPublish()) {
        return { kind: 'neutral' };
      }
      let persisted = 0;
      if (settledReportIds.size > 0) {
        const latest =
          client.getQueryData<BriefingDismissal[]>(['agent-briefing-dismissals', userId]) ?? [];
        const persistedReportIds: string[] = [];
        const merged = latest.map(entry => {
          if (!settledReportIds.has(entry.reportId) || entry.synced) {
            return entry;
          }
          persistedReportIds.push(entry.reportId);
          return {
            reportId: entry.reportId,
            organizationId: entry.organizationId,
            expiresAt: entry.expiresAt,
            synced: true,
          };
        });
        persisted = persistedReportIds.length;
        if (persisted > 0) {
          try {
            await saveJournal(merged);
          } catch {
            // Nothing reached the journal: retry these reports with the batch.
            for (const reportId of persistedReportIds) {
              failedReportIds.add(reportId);
            }
            persisted = 0;
          }
        }
      }
      if (!canPublish()) {
        return { kind: 'neutral' };
      }
      return { kind: 'done', persisted, failedReportIds: [...failedReportIds] };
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
        if (!isCurrentAuthEpoch(authEpoch) || !attempt.owns()) {
          return;
        }
        if (outcome.failedReportIds.length > 0) {
          setFailures(count => count + 1);
          let announcedNew = false;
          for (const reportId of outcome.failedReportIds) {
            if (!announcedDismissFailures.current.has(reportId)) {
              rememberAnnouncedDismissal(announcedDismissFailures.current, reportId);
              announcedNew = true;
            }
          }
          if (announcedNew) {
            toast.error(i18n.t('agentBriefing.dismissFailed'));
          }
          attempt.fail({ kind: 'sync-failed' });
        } else {
          setFailures(0);
          attempt.succeed();
        }
        // The settled list already reached the cache through the journal's
        // optimistic write; this only refreshes the server's view of it once.
        if (outcome.persisted > 0) {
          await client.invalidateQueries({ queryKey: trpc.agentBriefing.list.pathKey() });
        }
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
    dismiss,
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
    if (isActive && !offline) {
      void client.invalidateQueries({ queryKey: trpc.agentBriefing.pathKey() });
    }
  }, [client, isActive, offline, trpc]);

  return null;
}
