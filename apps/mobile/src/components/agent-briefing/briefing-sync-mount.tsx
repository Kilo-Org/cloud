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
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { useAppLifecycle } from '@/lib/hooks/use-app-lifecycle';
import { useSurfaceFeedback } from '@/lib/hooks/use-surface-feedback';
import { useOfflineBannerState } from '@/lib/hooks/use-offline-banner-state';
import { useOrganizationsList } from '@/lib/hooks/use-organizations-list';
import { useCurrentUserId } from '@/lib/hooks/use-current-user-id';
import { type SurfaceAttempt } from '@/lib/surface-feedback';
import { useTRPC } from '@/lib/trpc';
import { parseTimestamp } from '@/lib/utils';

/** The dismissal drain could not finish a step; the ladder owns the retry. */
type DrainFailure = { readonly kind: 'sync-failed' };

/**
 * One report id per already-announced hidden brief; a small window keeps the
 * mount's memory bounded for a session that dismisses many briefs.
 */
const MAX_ANNOUNCED_DISMISSALS = 64;

/** A bounded batch keeps a large offline backlog from holding one timer open. */
const DISMISSAL_BATCH_SIZE = 8;
/** Start enough dismissals together for the transport to batch them. */
const DISMISSAL_BATCH_CONCURRENCY = 4;

function briefingDismissalKey(entry: BriefingDismissal): string {
  return `${entry.reportId}\0${entry.organizationId ?? ''}\0${entry.expiresAt}`;
}

type DismissalOutcome =
  | { readonly kind: 'settled'; readonly entry: BriefingDismissal }
  | { readonly kind: 'failed'; readonly entry: BriefingDismissal }
  | { readonly kind: 'stale' };

type DismissalDrainOptions = {
  readonly concurrency: number;
  readonly canStart: () => boolean;
  readonly dismissEntry: (entry: BriefingDismissal) => Promise<'settled' | 'failed'>;
};

async function settleWithConcurrency(
  entries: readonly BriefingDismissal[],
  options: DismissalDrainOptions
): Promise<DismissalOutcome[]> {
  const outcomes: DismissalOutcome[] = [];
  let nextIndex = 0;
  async function run(): Promise<void> {
    if (nextIndex >= entries.length) {
      return;
    }
    const index = nextIndex;
    nextIndex += 1;
    const entry = entries[index] as BriefingDismissal;
    if (!options.canStart()) {
      outcomes[index] = { kind: 'stale' };
    } else {
      const kind = await options.dismissEntry(entry);
      outcomes[index] = kind === 'settled' ? { kind: 'settled', entry } : { kind: 'failed', entry };
    }
    await run();
  }
  const workerCount = Math.min(options.concurrency, entries.length);
  await Promise.all(Array.from({ length: workerCount }, () => run()));
  return outcomes;
}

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
      return client.getQueryData<BriefingDismissal[]>(['agent-briefing-dismissals', userId]) ?? [];
    }

    type BatchOutcome =
      | { readonly kind: 'neutral' }
      | {
          readonly kind: 'retry';
          readonly failureReportIds: readonly string[];
        }
      | {
          readonly kind: 'done';
          readonly failureReportIds: readonly string[];
          readonly settledCount: number;
        };

    function isCurrentAttempt(attempt: SurfaceAttempt<DrainFailure>): boolean {
      return attempt.owns() && isCurrentAuthEpoch(authEpoch) && !isSignOutActive();
    }

    /**
     * Post one bounded batch of pending dismissals with bounded concurrency.
     * Successes, denials, and missing reports settle; transient failures stay
     * pending for the ladder. Settled entries are applied to the latest journal
     * through its owner and persisted once, so a concurrent local dismissal is
     * preserved.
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
      const outcomes = await settleWithConcurrency(batch, {
        concurrency: DISMISSAL_BATCH_CONCURRENCY,
        canStart: () => isCurrentAttempt(attempt),
        dismissEntry: async entry => {
          try {
            await dismiss({ reportId: entry.reportId });
            return 'settled';
          } catch (error) {
            if (briefingAccessDenied(error) || briefingReportMissing(error)) {
              return 'settled';
            }
            return 'failed';
          }
        },
      });
      if (outcomes.some(outcome => outcome.kind === 'stale') || !isCurrentAttempt(attempt)) {
        return { kind: 'neutral' };
      }
      const settledEntries: BriefingDismissal[] = [];
      const failureReportIds: string[] = [];
      for (const outcome of outcomes) {
        if (outcome.kind === 'settled') {
          settledEntries.push(outcome.entry);
        } else if (outcome.kind === 'failed') {
          failureReportIds.push(outcome.entry.reportId);
        }
      }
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
              failureReportIds: [
                ...settledEntries.map(entry => entry.reportId),
                ...failureReportIds,
              ],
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
        if (outcome.kind === 'retry' || failureReportIds.length > 0) {
          setFailures(count => count + 1);
          attempt.fail({ kind: 'sync-failed' });
          for (const reportId of failureReportIds) {
            if (!announcedDismissFailures.current.has(reportId)) {
              rememberAnnouncedDismissal(announcedDismissFailures.current, reportId);
              toast.error(i18n.t('agentBriefing.dismissFailed'));
            }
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
        await client.invalidateQueries({ queryKey: trpc.agentBriefing.list.pathKey() });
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
