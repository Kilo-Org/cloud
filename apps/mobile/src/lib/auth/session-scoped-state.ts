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
import { clearSessionCatalog } from '@/lib/app-actions/session-catalog';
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

/**
 * Dismiss every delivered OS notification. The call starts at once and never
 * rejects: a failure is reported through telemetry and retried on the next
 * signed-out launch.
 */
async function dismissDeliveredNotificationsBestEffort(): Promise<void> {
  try {
    await Notifications.dismissAllNotificationsAsync();
  } catch (error) {
    captureTelemetry({
      error,
      level: 'warning',
      tags: { 'error.subsystem': 'notifications', 'error.operation': 'dismiss-all' },
    });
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
  void runClears(DURABLE_SESSION_CLEARS);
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
  await trackDeviceClear(clearSessionCatalog());
}

async function clearSessionCatalogBestEffortTracked(): Promise<void> {
  try {
    await clearSessionCatalogTracked();
  } catch {
    // Reported already; the next signed-out launch retries the clear.
  }
}

type ClearStep = () => void | Promise<void>;

type DurableClearSteps = {
  readonly clearSearchIndex: ClearStep;
  readonly clearRecentPrs: ClearStep;
  readonly clearSessionCatalog: ClearStep;
  readonly onDurableError?: (error: unknown) => void;
};

/**
 * The durable and device-wide clears shared by the account boundary and the
 * signed-out-launch re-clear.
 */
function createDurableSessionClears({
  clearSearchIndex,
  clearRecentPrs: clearRecentPrsStep,
  clearSessionCatalog: clearSessionCatalogStep,
  onDurableError,
}: DurableClearSteps): readonly ClearStep[] {
  const durable =
    (step: ClearStep): ClearStep =>
    async () => {
      try {
        await step();
      } catch (error) {
        onDurableError?.(error);
      }
    };
  return [
    // The OS notification shade is device-wide, so delivered notifications from
    // the previous account must be dismissed rather than left actionable.
    dismissDeliveredNotificationsBestEffort,
    // The link allowlist and the separate image-host trust are both SecureStore
    // preferences. An account boundary must drop both, or a host trusted by the
    // previous account keeps auto-loading its images for the next one.
    durable(durableClear(clearTrustedHosts, waitForTrustedHostsClear)),
    durable(durableClear(clearTrustedImageHosts, waitForTrustedImageHostsClear)),
    durable(durableClear(forgetMcpState, waitForMcpStateClears)),
    clearUserSessionTitles,
    // Wiping the mirror is what makes "signed out shows nothing to browse" true;
    // dropping the engine memo keeps a completed run from repopulating it. The
    // wipe alone is invisible to an open Files app, which keeps the listing it
    // last read until the platform provider says the tree changed, so the
    // provider is signalled after the wipe — an empty location, never the
    // previous account's folders.
    clearArtifactMirror,
    notifyArtifactsChanged,
    durable(clearRecentPrsStep),
    // The index collector holds an in-memory snapshot of the parsed recents;
    // dropping it keeps the previous account's list out of the next collection
    // even when the durable delete is behind a locked keychain.
    clearRecentPrsCollectionCache,
    durable(clearViewedFiles),
    // The phone's search index is device-wide, not scoped to the signed-in
    // session, so without this the previous account's session, pull-request and
    // security titles stay searchable in Spotlight and Android app search after a
    // sign-out or an account switch.
    durable(clearSearchIndex),
    durable(clearKnownSystemSearchOrganizations),
    // The App Intents session catalog is device-wide for the same reason, and it
    // is the same titles in another place: without this, Shortcuts and Siri would
    // keep offering the previous account's sessions after a sign-out or an
    // account switch, and the next sync would republish them from the cache that
    // has not been cleared yet.
    durable(clearSessionCatalogStep),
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
    durable(durableClear(clearLastOpenedSession, waitForLastOpenedSessionClear)),
    durable(durableClear(clearLastRoute, waitForLastRouteClear)),
    // The remembered scope names title a header by organization id, and an
    // organization the next account does not belong to must never keep painting
    // the previous account's name, so they go with the other account-bound
    // records.
    durable(durableClear(clearScopeNames, waitForScopeNamesClear)),
    // Live SSH sessions, port forwards, SFTP transfers, in-memory credentials,
    // biometric key unlock state, and native sockets belong to one authenticated
    // account and must never survive sign-out or be adopted by the next user.
    // Native connections can also outlive a JavaScript runtime on Android via the
    // foreground service, so a signed-out launch must disconnect any survivors.
    durable(durableClear(clearSshSessionsBestEffort, waitForSshClear)),
  ];
}

const DURABLE_SESSION_CLEARS: readonly ClearStep[] = createDurableSessionClears({
  clearSearchIndex: clearSearchIndexBestEffortTracked,
  clearRecentPrs: clearRecentPrsBestEffort,
  clearSessionCatalog: clearSessionCatalogBestEffortTracked,
});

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
async function clearRecentPrsAndReport(): Promise<void> {
  try {
    await clearRecentPrs();
  } catch (error) {
    captureTelemetry({
      error,
      level: 'warning',
      tags: { 'error.subsystem': 'recent-prs', 'error.operation': 'clear' },
    });
    throw error;
  }
}

/** Best-effort recents clear for the signed-out-launch re-clear. */
async function clearRecentPrsBestEffort(): Promise<void> {
  try {
    await clearRecentPrsAndReport();
  } catch {
    // Reported already; the next signed-out launch retries the clear.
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
 * SFTP transfers, key unlock state, and SSH session ownership. Durable clears
 * record their failures while the remaining clears still run, and the promise
 * rejects with the first durable failure after everything settles; in-memory
 * and UI-only clears stay best-effort, and a member's throw falls through to
 * the members after it. Every in-memory member is cleared before the call
 * returns, and the promise resolves once the device-wide clears and the durable
 * deletes settle, so a boundary awaits it before the next grant is stored: a
 * process killed around the switch cannot restore the next session over the
 * previous account's state. The signed-out-launch re-clear retries the
 * device-wide and durable members best-effort.
 *
 * Both boundaries call this: the sign-out body and the account switch. A clear
 * that only the sign-out path ran would let a direct switch hand the next
 * account the previous one's choice.
 */
export async function clearSessionScopedState(): Promise<void> {
  const durableErrors: unknown[] = [];
  const clears = createDurableSessionClears({
    clearSearchIndex: clearSearchIndexTracked,
    clearRecentPrs: clearRecentPrsAndReport,
    clearSessionCatalog: clearSessionCatalogTracked,
    onDurableError: error => {
      durableErrors.push(error);
    },
  });
  await runClears([...clears, ...IN_MEMORY_SESSION_CLEARS]);
  if (durableErrors.length > 0) {
    throw durableErrors[0];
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
 * that finish later.
 */
async function runClears(clears: readonly ClearStep[]): Promise<void> {
  await Promise.all(
    clears.map(async clear => {
      try {
        await clear();
      } catch {
        // One failed clear never stops the clears that follow it.
      }
    })
  );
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
