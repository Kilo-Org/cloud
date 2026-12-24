import { clearFilePartCache } from '@/components/agents/file-part-cache';
import { clearMarkdownImageConfirmMemory } from '@/components/agents/markdown-image-confirm';
import { clearSessionAutoApprove } from '@/components/agents/session-auto-approve';
import { clearUserSessionTitles } from '@/components/agents/session-detail-rename-state';
import { clearSessionGoalCollapseState } from '@/components/agents/session-goal-collapse';
import { clearToolCardImageCache } from '@/components/agents/tool-card-image-cache';
import { clearClipboardImages } from '@/lib/agent-attachments/clipboard-image';
import { clearSessionCatalogBestEffort } from '@/lib/app-actions/session-catalog';
import { clearArtifactMirror } from '@/lib/artifacts/artifact-mirror';
import { resetArtifactMirrorSyncState } from '@/lib/artifacts/artifact-mirror-sync';
import { notifyArtifactsChanged } from '@/lib/artifacts/artifact-provider-native';
import { clearChatBackends } from '@/lib/chat/backend-store';
import { forgetRemoteMcp } from '@/lib/chat/remote-mcp';
import { clearRemoteMcpServers } from '@/lib/chat/remote-mcp-store';
import { clearSettingsToolsEnabled } from '@/lib/chat/settings-tools-switch';
import { clearScopeNames } from '@/lib/code-reviewer-scope-name';
import { clearFormDrafts } from '@/lib/form-draft';
import { clearRepoSelectionSenders } from '@/lib/hooks/repo-selection-senders';
import { clearCodeReviewerAnalyticsFilters } from '@/lib/hooks/use-code-reviewer-analytics-filters';
import { clearTrustedImageHosts } from '@/lib/hooks/use-trusted-image-hosts';
import { clearTrustedHosts } from '@/lib/hooks/use-trusted-hosts';
import { clearLastOpenedSession } from '@/lib/last-opened-session';
import { clearLastRoute } from '@/lib/last-route';
import { noteLauncherSurfacesCleared } from '@/lib/launcher-surfaces-publish';
import { clearLauncherSurfaces } from '@/lib/native-launcher-surfaces';
import { clearSystemSearchIndex } from '@/lib/native-system-search';
import { clearConversationRetention } from '@/lib/pr-review/discussion/conversation-retention';
import { clearMergeOperationKeys } from '@/lib/pr-review/merge/pr-merge-operation-key';
import { clearRecentPrs } from '@/lib/pr-review/recent-prs';
import { clearAccountStagedShareNavigation } from '@/lib/share-navigation';
import { clearAccountStagedSharePayloads } from '@/lib/share-payload';
import { clearSshSessionsBestEffort } from '@/lib/ssh/session/teardown';
import { reportSystemSearchFailure } from '@/lib/system-search-telemetry';
import { captureTelemetry } from '@/lib/telemetry/error-sink';
import { reapTempFiles } from '@/lib/temp-file-registry';
import { clearToolSummaryTranslationPreference } from '@/lib/tool-summary-translation/tool-summary-translation-preference';
import { clearGatewayTranscriptionPreference } from '@/lib/voice-input/gateway/gateway-transcription-preference';

/**
 * Fire the OS search clear without awaiting, so the caller stays synchronous
 * and never throws, and report a rejection instead of swallowing it. A timeout
 * is not reported: the next signed-out launch repeats the clear. The clear
 * is idempotent: it wipes the app's whole search domain and the fingerprint
 * ledger the indexer diffs against, so the next sync re-indexes whatever the
 * active account can see.
 */
function clearSearchIndexBestEffort(): void {
  // The inner handler owns the rejection, so it can never surface as an
  // unhandled rejection and the caller never observes the await.
  void (async () => {
    try {
      await clearSystemSearchIndex();
    } catch (error) {
      reportSystemSearchFailure('clear', error);
    }
  })();
}

/**
 * Re-runs the clears for a launch with no stored session, so the surfaces that
 * outlive a session start empty.
 *
 * The members here are the ones the account boundary clears that a signed-out
 * launch can still observe: the OS search index, the App Intents catalog, the
 * on-disk artifact mirror, the device-global PR recents and the OS launcher
 * surfaces. The boundary's clear of any of them can be lost to a process killed
 * during sign-out's awaited teardown, or to an OS call the platform refused, so
 * a launch that positively restored no session repeats them. The rest of the
 * boundary's in-process members start empty in a fresh process, and the durable
 * preferences it clears are not re-run here.
 */
export function clearSystemSearchIndexOnSignedOutLaunch(): void {
  clearSearchIndexBestEffort();
  clearSessionCatalogBestEffort();
  runClear(clearArtifactMirror);
  runClear(notifyArtifactsChanged);
  // The launcher shortcuts, quick-settings tile and Quick Actions are
  // device-wide and their labels come from the signed-in account's sessions, so
  // a launch with no stored session must not keep offering the previous
  // account's session. Recording the clear in the surface revision makes a
  // publisher that mounts later write its own derivation instead of trusting
  // the surface it wrote before.
  runClear(() => {
    clearLauncherSurfaces();
    noteLauncherSurfacesCleared();
  });
  runClear(clearRecentPrsBestEffort);
  // Native SSH connections can outlive a JavaScript runtime on Android via the
  // foreground service; a signed-out launch must disconnect any survivors.
  runClear(clearSshSessionsBestEffort);
}

/**
 * Drop the stored PR recents at an account boundary, without awaiting.
 *
 * The recents key is device-global with no account namespace, and the index
 * collector folds `getRecentPrs()` into the OS search documents, so a direct
 * account switch that only wiped the OS index would immediately re-index the
 * previous account's pull requests from these recents. Sign-out already awaits
 * its own `clearRecentPrs()`; firing the same idempotent delete here covers the
 * account switch, where a full sign-out's clear never runs. The delete is
 * FIFO-chained per key and unfenced, so it lands after any in-flight recents
 * write and a later write for the new account chains behind it.
 */
function clearRecentPrsBestEffort(): void {
  void (async () => {
    try {
      await clearRecentPrs();
    } catch (error) {
      captureTelemetry({
        error,
        level: 'warning',
        tags: { 'error.subsystem': 'recent-prs', 'error.operation': 'clear' },
      });
    }
  })();
}

/**
 * Clear the session-scoped local state that must not leak across an account
 * boundary: trusted hosts, trusted image hosts, confirmed markdown images, media
 * caches, typed profile form drafts, per-session auto-approve and goal-disclosure
 * flags, the remote MCP
 * connection and the stored servers behind it, the app-settings-tools group
 * switch, the debounced repository-selection send state, the browsable
 * artifact mirror, app-owned temp copies, the stored PR recents, the retained
 * PR discussion conversation, the staged share deliveries, the phone's own
 * search index, the OS launcher shortcuts and tile, the per-organization code
 * reviewer analytics platform and period selection, the durable
 * last-opened-session and last-route records, and the remembered Code Reviewer
 * scope names, and live SSH sessions, port forwards, SFTP transfers, key
 * unlock state, and SSH session ownership. Every member is
 * best-effort; one member's throw falls through to the members after it, and to
 * the caller's own sign-in/sign-out state reset. The recents delete and OS
 * search clear are fired without awaiting, so the function stays synchronous;
 * a rejection is reported through telemetry, and the signed-out-launch re-clear
 * retries the device-wide members.
 *
 * Both boundaries call this: the sign-out body and the account switch. A clear
 * that only the sign-out path ran would let a direct switch hand the next
 * account the previous one's choice.
 */
export function clearSessionScopedState(): void {
  // The link allowlist and the separate image-host trust are both SecureStore
  // preferences. An account boundary must drop both, or a host trusted by the
  // previous account keeps auto-loading its images for the next one.
  runClear(clearTrustedHosts);
  runClear(clearTrustedImageHosts);
  runClear(clearMarkdownImageConfirmMemory);
  runClear(clearToolCardImageCache);
  runClear(clearFilePartCache);
  runClear(clearClipboardImages);
  // Profile form drafts hold what someone typed, including a secret value, in
  // this process's memory, so the account boundary drops them with the other
  // stores: a form left open under the previous account must not reopen under
  // the next one.
  runClear(clearFormDrafts);
  // A retained merge intent is an operation key the server's ledger still holds
  // for 30 days, and it names this account's pull request. Replaying it under
  // the next account must be impossible, so the boundary drops the merge
  // domain's retained keys with the other account-scoped members.
  runClear(clearMergeOperationKeys);
  runClear(clearSessionAutoApprove);
  runClear(forgetRemoteMcp);
  runClear(clearRemoteMcpServers);
  runClear(clearChatBackends);
  runClear(clearSettingsToolsEnabled);
  // The debounced repository selection keeps a pending toggle, its timer, and
  // the server baseline it diffs against, so the account boundary drops them
  // with the other account-scoped members.
  runClear(clearRepoSelectionSenders);
  runClear(clearUserSessionTitles);
  runClear(clearSessionGoalCollapseState);
  // The analytics platform and period are a per-organization choice held in
  // memory, so the account boundary drops it with the other session-scoped
  // members: the next account must not open an organization on the previous
  // account's analytics choice.
  runClear(clearCodeReviewerAnalyticsFilters);
  // Wiping the mirror is what makes "signed out shows nothing to browse" true;
  // dropping the engine memo keeps a completed run from repopulating it. The
  // wipe alone is invisible to an open Files app, which keeps the listing it
  // last read until the platform provider says the tree changed, so the
  // provider is signalled after the wipe — an empty location, never the
  // previous account's folders.
  runClear(clearArtifactMirror);
  runClear(notifyArtifactsChanged);
  runClear(resetArtifactMirrorSyncState);
  runClear(() => {
    reapTempFiles({ all: true });
  });
  runClear(clearRecentPrsBestEffort);
  // Cross-account separation for the retained PR discussion conversation: the
  // sign-in account switch and the sign-out clear it with the other
  // account-scoped members. Within one account, the organization component of
  // `conversationRetentionKey` separates organizations' reads of the same PR.
  runClear(clearConversationRetention);
  // Staged share deliveries are account-scoped: the boundary drops the payloads
  // and queued destinations stamped with a signed-in account, together with
  // their cache copies. A delivery staged before an account resolves stays in
  // memory, so a same-process sign-in can still open the gate for it (DEC-01).
  // The durable drafts are left alone on purpose: each one lives under its own
  // account's `draft:<userId>` scope and resumes at that account's next
  // sign-in, so staged share work stays with the account that staged it.
  runClear(clearAccountStagedSharePayloads);
  runClear(clearAccountStagedShareNavigation);
  // The phone's search index is device-wide, not scoped to the signed-in
  // session, so without this the previous account's session, pull-request and
  // security titles stay searchable in Spotlight and Android app search after a
  // sign-out or an account switch.
  runClear(clearSearchIndexBestEffort);
  // The App Intents session catalog is device-wide for the same reason, and it
  // is the same titles in another place: without this, Shortcuts and Siri would
  // keep offering the previous account's sessions after a sign-out or an
  // account switch, and the next sync would republish them from the cache that
  // has not been cleared yet.
  runClear(clearSessionCatalogBestEffort);
  // The OS launcher surfaces are device-wide too, and their labels come from the
  // signed-in account's sessions: the Android dynamic shortcuts and
  // quick-settings tile, and the home-screen quick actions. The account
  // boundary drops them with the other account-scoped members, and records the
  // clear in the surface revision, so a mounted publisher writes the derived
  // list again on the derivation that follows.
  runClear(() => {
    clearLauncherSurfaces();
    noteLauncherSurfacesCleared();
  });
  // The durable last-opened session record and the last-route record are read
  // through the active account's user id, and they are also the inputs the
  // launcher surfaces and the relaunch restore derive from. The account
  // boundary deletes both with the other account-bound records, so both belong
  // to the account that is signed in.
  runClear(clearLastOpenedSession);
  runClear(clearLastRoute);
  // The remembered scope names title a header by organization id, and an
  // organization the next account does not belong to must never keep painting
  // the previous account's name, so they go with the other account-bound
  // records.
  runClear(clearScopeNames);
  // Live SSH sessions, port forwards, SFTP transfers, in-memory credentials,
  // biometric key unlock state, and native sockets belong to one authenticated
  // account and must never survive sign-out or be adopted by the next user.
  runClear(clearSshSessionsBestEffort);
  // Gateway transcription and tool-summary translation are paid opt-ins that
  // send private audio and tool summaries to the gateway. They must not carry
  // across an account boundary, or the next account would transmit without
  // having consented.
  runClear(clearGatewayTranscriptionPreference);
  runClear(clearToolSummaryTranslationPreference);
}

/** One best-effort clear: a throw never stops the clears that follow it. */
function runClear(clear: () => void): void {
  try {
    clear();
  } catch {
    // Session-scoped teardown continues with the remaining members.
  }
}
