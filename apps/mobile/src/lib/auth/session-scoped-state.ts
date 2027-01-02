/* eslint-disable max-lines -- canonical list of session-scoped clears plus their notification retry coordination */
import * as Notifications from 'expo-notifications';

import { clearFilePartCache } from '@/components/agents/file-part-cache';
import { clearLiveSessionFilterCache } from '@/components/agents/live-session-filters';
import { clearMarkdownImageConfirmMemory } from '@/components/agents/markdown-image-confirm';
import { resetSelectedBranchOverrides } from '@/components/agents/new-session-repository-state';
import { clearSessionAutoApprove } from '@/components/agents/session-auto-approve';
import { clearUserSessionTitles } from '@/components/agents/session-detail-rename-state';
import { clearSessionGoalCollapseState } from '@/components/agents/session-goal-collapse';
import { clearProjectOptionCache } from '@/components/agents/session-list-helpers';
import { clearSessionPreviewStore } from '@/components/agents/session-preview-state';
import { clearCondenseTranscriptCache } from '@/components/agents/session-transcript';
import { clearToolCardImageCache } from '@/components/agents/tool-card-image-cache';
import { clearClipboardImages } from '@/lib/agent-attachments/clipboard-image';
import { clearSessionCatalogBestEffort } from '@/lib/app-actions/session-catalog';
import { rotateKey as rotateStartAgentOperationKey } from '@/lib/app-actions/start-agent-operation-key';
import { clearArtifactMirror } from '@/lib/artifacts/artifact-mirror';
import { resetArtifactMirrorSyncState } from '@/lib/artifacts/artifact-mirror-sync';
import { notifyArtifactsChanged } from '@/lib/artifacts/artifact-provider-native';
import { trackDeviceClear } from '@/lib/auth/device-clear-gate';
import { forgetMcpState, waitForMcpStateClears } from '@/lib/chat/sign-out';
import { clearScopeNames, waitForScopeNamesClear } from '@/lib/code-reviewer-scope-name';
import { clearDocumentPreviewCache } from '@/lib/document-preview';
import { clearFormDrafts } from '@/lib/form-draft';
import { clearReviewConfigSaveSenders } from '@/lib/hooks/review-config-save-senders';
import { clearCodeReviewerAnalyticsFilters } from '@/lib/hooks/use-code-reviewer-analytics-filters';
import {
  clearTrustedImageHosts,
  waitForTrustedImageHostsClear,
} from '@/lib/hooks/use-trusted-image-hosts';
import { clearTrustedHosts, waitForTrustedHostsClear } from '@/lib/hooks/use-trusted-hosts';
import {
  addPendingClearKey,
  readPendingClearRegistry,
  removePendingClearKey,
} from '@/lib/hooks/pending-clear-registry';
import { clearLastOpenedSession, waitForLastOpenedSessionClear } from '@/lib/last-opened-session';
import { clearLastRoute, waitForLastRouteClear } from '@/lib/last-route';
import { noteLauncherSurfacesCleared } from '@/lib/launcher-surfaces-publish';
import { clearLauncherSurfaces } from '@/lib/native-launcher-surfaces';
import { clearSystemSearchIndex } from '@/lib/native-system-search';
import { clearNeedsInputPresentationState } from '@/lib/needs-input-presentation';
import { clearAllNeedsInputReplyDrafts } from '@/lib/needs-input-reply-draft';
import { clearReplyDraftCache } from '@/lib/persist/reply-draft-cache';
import { clearConversationRetention } from '@/lib/pr-review/discussion/conversation-retention';
import { clearHighlightCache } from '@/lib/pr-review/diff/highlight';
import { clearDiffFileSliceCache } from '@/lib/pr-review/diff/pr-diff-file-slice-cache';
import { clearSideBySideRowCache } from '@/lib/pr-review/diff/side-by-side';
import { clearAllMergePartialSuccess } from '@/lib/pr-review/merge/merge-result-banner-store';
import { clearMergeOperationKeys } from '@/lib/pr-review/merge/pr-merge-operation-key';
import { clearPrLinkDraft } from '@/lib/pr-review/pr-link-draft';
import { clearRecentPrs } from '@/lib/pr-review/recent-prs';
import { clearUgcTermsAcceptanceCache } from '@/lib/pr-review/ugc-terms-cache';
import { clearViewedFiles } from '@/lib/pr-review/viewed-files';
import { clearAllRouteSlots } from '@/lib/route-registry';
import { clearAccountStagedShareNavigation } from '@/lib/share-navigation';
import { clearAccountStagedSharePayloads } from '@/lib/share-payload';
import { waitForSshClear } from '@/lib/ssh/session/native-teardown';
import { clearSshSessionsBestEffort } from '@/lib/ssh/session/teardown';
import { clearRecentPrsCollectionCache } from '@/lib/system-search-collect';
import { clearKnownSystemSearchOrganizations } from '@/lib/system-search-known-organizations';
import { reportSystemSearchFailure } from '@/lib/system-search-telemetry';
import { captureTelemetry } from '@/lib/telemetry/error-sink';
import { reapTempFiles } from '@/lib/temp-file-registry';
import { clearTodoStarts } from '@/lib/todos/todo-start-store';

const PENDING_NOTIFICATION_DISMISSAL_KEY = 'delivered-notifications';

let notificationDismissalPending = false;
let notificationDismissalGeneration = 0;
let notificationMarkerQueue: Promise<void> = Promise.resolve();

class NotificationDismissalFailure extends Error {
  readonly error: Error;

  constructor(error: Error) {
    super(error.message);
    this.name = 'NotificationDismissalFailure';
    this.error = error;
  }
}

const notificationDismissalFailures = new WeakSet<Error>();

/**
 * Whether a rejection came from a failed notification dismissal rather than a
 * failed device-wide clear. Used by the sign-in guard to allow a reauthorization
 * whose notification failure was already superseded by a newer dismissal.
 */
export function isNotificationDismissalFailure(error: unknown): boolean {
  return error instanceof Error && notificationDismissalFailures.has(error);
}

/** Test-only reset for the in-memory pending-dismissal flag. */
export function _resetNotificationDismissalStateForTests(): void {
  notificationDismissalGeneration += 1;
  notificationDismissalPending = false;
  notificationMarkerQueue = Promise.resolve();
}

/**
 * Serializes pending-marker writes so an older failed dismissal cannot persist
 * its marker after a newer successful dismissal removed it.
 */
async function enqueueNotificationMarkerOperation(operation: () => Promise<void>): Promise<void> {
  const previous = notificationMarkerQueue;
  const run = (async () => {
    await previous;
    try {
      await operation();
    } catch {
      // The operation reports its own failure.
    }
  })();
  notificationMarkerQueue = run;
  await run;
}

/**
 * Removes the durable pending marker for the given dismissal attempt and
 * reports any refusal to remove it. Resolves whether no marker remains.
 */
async function clearPendingNotificationMarker(generation: number): Promise<boolean> {
  let cleared = true;
  await enqueueNotificationMarkerOperation(async () => {
    if (generation !== notificationDismissalGeneration) {
      return;
    }
    try {
      const registry = await readPendingClearRegistry();
      if (generation !== notificationDismissalGeneration) {
        return;
      }
      if (registry.status !== 'value') {
        cleared = false;
        captureTelemetry({
          error: new Error('The pending notification dismissal marker could not be read.'),
          level: 'warning',
          tags: { 'error.subsystem': 'notifications', 'error.operation': 'clear-pending' },
        });
        return;
      }
      if (registry.keys.has(PENDING_NOTIFICATION_DISMISSAL_KEY)) {
        const removed = await removePendingClearKey(PENDING_NOTIFICATION_DISMISSAL_KEY);
        if (!removed) {
          cleared = false;
          captureTelemetry({
            error: new Error('The pending notification dismissal marker was not removed.'),
            level: 'warning',
            tags: { 'error.subsystem': 'notifications', 'error.operation': 'clear-pending' },
          });
        }
      }
    } catch (cleanupError) {
      cleared = false;
      captureTelemetry({
        error: cleanupError,
        level: 'warning',
        tags: { 'error.subsystem': 'notifications', 'error.operation': 'clear-pending' },
      });
    }
  });
  return cleared;
}

/**
 * Completes a dismissal that cleared the notification tray: drops the
 * in-memory pending flag and removes the durable marker. A marker that cannot
 * be removed keeps the pending state recorded so the next retry tries again.
 */
async function finishNotificationDismissal(generation: number): Promise<void> {
  if (generation !== notificationDismissalGeneration) {
    return;
  }
  notificationDismissalPending = false;
  const cleared = await clearPendingNotificationMarker(generation);
  if (!cleared && generation === notificationDismissalGeneration) {
    notificationDismissalPending = true;
  }
}

/**
 * Dismiss every delivered OS notification. The call starts at once, before any
 * await, so a synchronous account boundary begins the clear in order. On
 * failure the delivered notifications are dismissed one by one and a durable
 * pending marker is written for a later retry. When that fallback dismisses
 * every presented notification the tray is empty, so the dismissal completes
 * and clears the marker; otherwise the original failure is rethrown so the
 * account boundary can decide whether to proceed.
 */
async function dismissDeliveredNotifications(): Promise<void> {
  const generation = (notificationDismissalGeneration += 1);
  try {
    await Notifications.dismissAllNotificationsAsync();
  } catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error));
    const isCurrentAttempt = generation === notificationDismissalGeneration;
    if (isCurrentAttempt) {
      notificationDismissalPending = true;
    }
    captureTelemetry({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'dismiss-all' },
    });
    const markerWrite = isCurrentAttempt
      ? enqueueNotificationMarkerOperation(async () => {
          try {
            const recorded = await addPendingClearKey(PENDING_NOTIFICATION_DISMISSAL_KEY);
            if (!recorded) {
              captureTelemetry({
                error: new Error('The pending notification dismissal marker was not recorded.'),
                level: 'warning',
                tags: {
                  'error.subsystem': 'notifications',
                  'error.operation': 'persist-pending',
                },
              });
            }
          } catch (markerError) {
            captureTelemetry({
              error: markerError,
              level: 'warning',
              tags: { 'error.subsystem': 'notifications', 'error.operation': 'persist-pending' },
            });
          }
        })
      : Promise.resolve();
    let fallbackCleared = false;
    try {
      const presented = await Notifications.getPresentedNotificationsAsync();
      let fallbackFailed = false;
      await Promise.all(
        presented.map(async notification => {
          try {
            await Notifications.dismissNotificationAsync(notification.request.identifier);
          } catch (fallbackError) {
            fallbackFailed = true;
            captureTelemetry({
              error: fallbackError,
              level: 'warning',
              tags: { 'error.subsystem': 'notifications', 'error.operation': 'dismiss-fallback' },
            });
          }
        })
      );
      fallbackCleared = !fallbackFailed;
    } catch (fallbackError) {
      captureTelemetry({
        error: fallbackError,
        level: 'warning',
        tags: { 'error.subsystem': 'notifications', 'error.operation': 'get-presented' },
      });
    } finally {
      await markerWrite;
    }
    if (fallbackCleared) {
      await finishNotificationDismissal(generation);
      return;
    }
    throw new NotificationDismissalFailure(failure);
  }
  await finishNotificationDismissal(generation);
}

/** Whether a previous notification-dismissal failure is still awaiting retry. */
export async function hasPendingNotificationDismissal(): Promise<boolean> {
  if (notificationDismissalPending) {
    return true;
  }
  const state = { pending: false };
  await enqueueNotificationMarkerOperation(async () => {
    if (notificationDismissalPending) {
      state.pending = true;
      return;
    }
    const generation = notificationDismissalGeneration;
    try {
      const registry = await readPendingClearRegistry();
      if (
        generation === notificationDismissalGeneration &&
        registry.status === 'value' &&
        registry.keys.has(PENDING_NOTIFICATION_DISMISSAL_KEY)
      ) {
        state.pending = true;
      }
    } catch {
      // An unreadable marker is treated as no pending dismissal.
    }
  });
  return state.pending || notificationDismissalPending;
}

/**
 * Retries a pending notification dismissal, if one was recorded by an earlier
 * failed sign-out or account switch. Never rejects: a repeated failure is
 * reported and leaves the marker for the next retry.
 */
export async function retryPendingNotificationDismissal(): Promise<void> {
  try {
    if (!(await hasPendingNotificationDismissal())) {
      return;
    }
    await dismissDeliveredNotifications();
  } catch {
    // Already reported; the pending marker remains for the next retry.
  }
}

/**
 * Clear the OS search index. A rejection is reported and rethrown so an account
 * boundary cannot treat a failed wipe as successful. A timeout is not reported:
 * the next signed-out launch repeats the clear. The clear is idempotent: it
 * wipes the app's whole search domain and the fingerprint ledger the indexer
 * diffs against, so the next sync re-indexes whatever the active account can
 * see.
 */
async function clearSearchIndexAndReport(): Promise<void> {
  try {
    await clearSystemSearchIndex();
  } catch (error) {
    reportSystemSearchFailure('clear', error);
    throw error;
  }
}

/**
 * Re-runs the durable and device-wide clears for a launch with no stored
 * session, so the surfaces that outlive a session start empty.
 *
 * The members come from the same canonical list the account boundary uses: the
 * OS search index, the App Intents catalog, the on-disk artifact mirror, the
 * device-global PR recents and viewed files, the OS launcher surfaces,
 * delivered OS notifications, and the durable SecureStore preferences and
 * records. The boundary's clear of any of them can be lost to a process killed
 * during sign-out's awaited teardown, or to an OS or keychain call the platform
 * refused, so a launch that positively restored no session repeats them. The
 * rest of the boundary's in-process members start empty in a fresh process.
 */
export function clearSystemSearchIndexOnSignedOutLaunch(): void {
  void (async () => {
    try {
      await runClears(DURABLE_SESSION_CLEARS);
    } catch {
      // The failure is already reported; a launch must not see an unhandled rejection.
    }
  })();
}

function clearPublishedLauncherSurfaces(): void {
  clearLauncherSurfaces();
  noteLauncherSurfacesCleared();
}

// The writers of these two device-wide stores wait for the clear, so a late one
// cannot wipe what the next account published.
async function clearSearchIndexTracked(): Promise<void> {
  await trackDeviceClear(clearSearchIndexAndReport());
}

async function clearSearchIndexBestEffortTracked(): Promise<void> {
  try {
    await clearSearchIndexTracked();
  } catch {
    // Reported already; the next signed-out launch retries the clear.
  }
}

async function clearSessionCatalogTracked(): Promise<void> {
  await trackDeviceClear(clearSessionCatalogBestEffort());
}

type ClearStep = () => void | Promise<void>;

/**
 * The durable and device-wide clears shared by the account boundary and the
 * signed-out-launch re-clear.
 */
function createDurableSessionClears(clearSearchIndexStep: ClearStep): readonly ClearStep[] {
  return [
    // The OS notification shade is device-wide, so delivered notifications from
    // the previous account must be dismissed rather than left actionable.
    dismissDeliveredNotifications,
    // The link allowlist and the separate image-host trust are both SecureStore
    // preferences. An account boundary must drop both, or a host trusted by the
    // previous account keeps auto-loading its images for the next one.
    durableClear(clearTrustedHosts, waitForTrustedHostsClear),
    durableClear(clearTrustedImageHosts, waitForTrustedImageHostsClear),
    durableClear(forgetMcpState, waitForMcpStateClears),
    clearUserSessionTitles,
    // Wiping the mirror is what makes "signed out shows nothing to browse" true;
    // dropping the engine memo keeps a completed run from repopulating it. The
    // wipe alone is invisible to an open Files app, which keeps the listing it
    // last read until the platform provider says the tree changed, so the
    // provider is signalled after the wipe — an empty location, never the
    // previous account's folders.
    clearArtifactMirror,
    notifyArtifactsChanged,
    clearRecentPrsBestEffort,
    // The index collector holds an in-memory snapshot of the parsed recents;
    // dropping it keeps the previous account's list out of the next collection
    // even when the durable delete is behind a locked keychain.
    clearRecentPrsCollectionCache,
    clearViewedFiles,
    // The phone's search index is device-wide, not scoped to the signed-in
    // session, so without this the previous account's session, pull-request and
    // security titles stay searchable in Spotlight and Android app search after a
    // sign-out or an account switch.
    clearSearchIndexStep,
    clearKnownSystemSearchOrganizations,
    // The App Intents session catalog is device-wide for the same reason, and it
    // is the same titles in another place: without this, Shortcuts and Siri would
    // keep offering the previous account's sessions after a sign-out or an
    // account switch, and the next sync would republish them from the cache that
    // has not been cleared yet.
    clearSessionCatalogTracked,
    // The launcher shortcuts, quick-settings tile and Quick Actions are
    // device-wide and their labels come from the signed-in account's sessions, so
    // a launch with no stored session must not keep offering the previous
    // account's session. Recording the clear in the surface revision makes a
    // publisher that mounts later write its own derivation instead of trusting
    // the surface it wrote before.
    clearPublishedLauncherSurfaces,
    // The durable last-opened session record and the last-route record are read
    // through the active account's user id, and they are also the inputs the
    // launcher surfaces and the relaunch restore derive from. The account
    // boundary deletes both with the other account-bound records, so both belong
    // to the account that is signed in.
    durableClear(clearLastOpenedSession, waitForLastOpenedSessionClear),
    durableClear(clearLastRoute, waitForLastRouteClear),
    // The remembered scope names title a header by organization id, and an
    // organization the next account does not belong to must never keep painting
    // the previous account's name, so they go with the other account-bound
    // records.
    durableClear(clearScopeNames, waitForScopeNamesClear),
    // Live SSH sessions, port forwards, SFTP transfers, in-memory credentials,
    // biometric key unlock state, and native sockets belong to one authenticated
    // account and must never survive sign-out or be adopted by the next user.
    // Native connections can also outlive a JavaScript runtime on Android via the
    // foreground service, so a signed-out launch must disconnect any survivors.
    durableClear(clearSshSessionsBestEffort, waitForSshClear),
  ];
}

const DURABLE_SESSION_CLEARS: readonly ClearStep[] = createDurableSessionClears(
  clearSearchIndexBestEffortTracked
);

/**
 * Drop the stored PR recents at an account boundary.
 *
 * The recents key is device-global with no account namespace, and the index
 * collector folds `getRecentPrs()` into the OS search documents, so a direct
 * account switch that only wiped the OS index would immediately re-index the
 * previous account's pull requests from these recents. The delete is
 * FIFO-chained per key and unfenced, so it lands after any in-flight recents
 * write and a later write for the new account chains behind it.
 */
async function clearRecentPrsBestEffort(): Promise<void> {
  try {
    await clearRecentPrs();
  } catch (error) {
    captureTelemetry({
      error,
      level: 'warning',
      tags: { 'error.subsystem': 'recent-prs', 'error.operation': 'clear' },
    });
  }
}

/**
 * Clear the session-scoped local state that must not leak across an account
 * boundary: delivered OS notifications and in-memory needs-input presentation
 * tracking, cached condensed transcript prefixes, trusted hosts, trusted image
 * hosts, confirmed markdown images, media caches, typed profile form drafts,
 * the headless StartAgent intent key, per-session auto-approve and
 * goal-disclosure flags, the remote MCP connection and the stored servers
 * behind it, the app-settings-tools group
 * switch, the debounced repository-selection send state, the browsable
 * artifact mirror, app-owned temp copies, the stored PR recents and viewed files,
 * the retained PR discussion conversation, highlighted private PR diff text, the
 * typed PR link, the merge-result banners, inline needs-input reply drafts, the
 * open session preview, new-session repo/branch metadata and route picker slots,
 * the staged share deliveries, the derived live-session search cache and
 * repository option cache, the phone's own search index, the OS launcher
 * shortcuts and tile, the per-organization code reviewer analytics platform and
 * period selection, the durable last-opened-session and last-route records, the
 * remembered Code Reviewer scope names, and live SSH sessions, port forwards,
 * SFTP transfers, key unlock state, and SSH session ownership. Every member is
 * cleared even when an earlier one throws; every in-memory member is cleared
 * before the call returns, and the promise settles once the device-wide clears
 * and the durable deletes settle, so a boundary awaits it before the next grant
 * is stored: a process killed around the switch cannot restore the next
 * session over the previous account's state. A notification-dismissal failure
 * is reported through telemetry, recorded for retry, and rethrown after the
 * remaining clears settle; a rejected search-index clear is reported through
 * telemetry, the remaining clears still run and settle, and the promise then
 * rejects so an account switch cannot treat the failed wipe as successful.
 * Other member failures are ignored after the remaining clears settle, and the
 * signed-out-launch re-clear retries the device-wide and durable members.
 *
 * Both boundaries call this: the sign-out body and the account switch. A clear
 * that only the sign-out path ran would let a direct switch hand the next
 * account the previous one's choice.
 */
export async function clearSessionScopedState(): Promise<void> {
  const searchIndexErrors: unknown[] = [];
  const clears = createDurableSessionClears(async () => {
    try {
      await clearSearchIndexTracked();
    } catch (error) {
      searchIndexErrors.push(error);
    }
  });
  let notificationFailure: Error | undefined = undefined;
  try {
    await runClears([...clears, ...IN_MEMORY_SESSION_CLEARS]);
  } catch (error) {
    notificationFailure = error instanceof Error ? error : new Error(String(error));
  }
  if (searchIndexErrors.length > 0) {
    throw searchIndexErrors[0];
  }
  if (notificationFailure !== undefined) {
    throw notificationFailure;
  }
}

const IN_MEMORY_SESSION_CLEARS: readonly ClearStep[] = [
  // In-memory presentation tracking would otherwise suppress the next account's
  // raises or retire a notification that belongs to the previous account.
  clearNeedsInputPresentationState,
  clearMarkdownImageConfirmMemory,
  // Derived per-session search haystacks and repository keys are keyed by
  // session identity and active language, so they are dropped with the other
  // account-scoped session state.
  clearLiveSessionFilterCache,
  // The repository option cache holds account-scoped repository URLs and
  // labels, so it is dropped at the same boundary as the search cache.
  clearProjectOptionCache,
  clearToolCardImageCache,
  clearFilePartCache,
  clearDocumentPreviewCache,
  // The condensed transcript prefix cache strongly retains the previous
  // account's message and part graphs until dropped, so the boundary clears
  // it with the other in-memory read caches.
  clearCondenseTranscriptCache,
  clearClipboardImages,
  // Profile form drafts hold what someone typed, including a secret value, in
  // this process's memory, so the account boundary drops them with the other
  // stores: a form left open under the previous account must not reopen under
  // the next one.
  clearFormDrafts,
  // A retained merge intent is an operation key the server's ledger still holds
  // for 30 days, and it names this account's pull request. Replaying it under
  // the next account must be impossible, so the boundary drops the merge
  // domain's retained keys with the other account-scoped members.
  clearMergeOperationKeys,
  // A headless StartAgent intent's operation key is minted for the account
  // that started it; rotating it here keeps the next account from reusing the
  // previous account's key for the same fingerprint.
  rotateStartAgentOperationKey,
  // The merge-result banners and the link field are keyed by pull request or
  // by nothing at all, so the next account would read the previous one's.
  clearAllMergePartialSuccess,
  clearPrLinkDraft,
  // Highlighted private diff lines, typed replies, and the repository, branch
  // and picker values a route holds are account-scoped memory. Cached diff
  // list slices and built side-by-side rows also hold private patch text and
  // must not cross the boundary.
  clearHighlightCache,
  clearDiffFileSliceCache,
  clearSideBySideRowCache,
  clearAllNeedsInputReplyDrafts,
  // Reply drafts are cached decrypted in memory, so the account boundary drops
  // the cache and invalidates active readers rather than waiting for a later
  // load to notice the auth-epoch change.
  clearReplyDraftCache,
  resetSelectedBranchOverrides,
  clearAllRouteSlots,
  clearSessionAutoApprove,
  clearSessionPreviewStore,
  // The debounced reviewer config saves (general config, repository
  // selection, and council) share one registry keyed by scope+platform, so
  // this drops every pending patch, intent, timer, and server baseline.
  clearReviewConfigSaveSenders,
  clearSessionGoalCollapseState,
  // The analytics platform and period are a per-organization choice held in
  // memory, so the account boundary drops it with the other session-scoped
  // members: the next account must not open an organization on the previous
  // account's analytics choice.
  clearCodeReviewerAnalyticsFilters,
  resetArtifactMirrorSyncState,
  () => {
    reapTempFiles({ all: true });
  },
  // An in-flight to-do start must not keep its admission or publish a stale
  // toast, haptic, or navigation to the next account or a signing-out user.
  clearTodoStarts,
  // Cross-account separation for the retained PR discussion conversation: the
  // sign-in account switch and the sign-out clear it with the other
  // account-scoped members. Within one account, the organization component of
  // `conversationRetentionKey` separates organizations' reads of the same PR.
  clearConversationRetention,
  // The accepted UGC Terms status is account-scoped; the next account must
  // not inherit it, and fencing prevents an in-flight status read from
  // repopulating it after the boundary.
  clearUgcTermsAcceptanceCache,
  // Staged share deliveries are account-scoped: the boundary drops the payloads
  // and queued destinations stamped with a signed-in account, together with
  // their cache copies. A delivery staged before an account resolves stays in
  // memory, so a same-process sign-in can still open the gate for it (DEC-01).
  // The durable drafts are left alone on purpose: each one lives under its own
  // account's `draft:<userId>` scope and resumes at that account's next
  // sign-in, so staged share work stays with the account that staged it.
  clearAccountStagedSharePayloads,
  clearAccountStagedShareNavigation,
];

/**
 * Starts every clear in order before the first await, then waits for the ones
 * that finish later. One failed clear never stops the clears that follow it;
 * after all settle, a notification-dismissal failure is rethrown with its
 * original error and any other failure is ignored.
 */
async function runClears(clears: readonly ClearStep[]): Promise<void> {
  const results = await Promise.all(
    clears.map(async clear => {
      try {
        await clear();
        return undefined;
      } catch (error: unknown) {
        return { error };
      }
    })
  );
  const failure = results.find(
    result => result !== undefined && result.error instanceof NotificationDismissalFailure
  );
  if (failure !== undefined) {
    const original = (failure.error as NotificationDismissalFailure).error;
    notificationDismissalFailures.add(original);
    throw original;
  }
}

/** A clear that schedules its own durable delete, settling when that delete has. */
function durableClear(clear: () => void, whenCleared: () => Promise<void>): () => Promise<void> {
  return async () => {
    try {
      clear();
    } finally {
      await whenCleared();
    }
  };
}
