/**
 * Centralized SecureStore key constants.
 *
 * All keys used with expo-secure-store should be defined here so they stay
 * consistent across reads, writes, and sign-out cleanup.
 * Keys must not be empty and contain only alphanumeric characters, ".", "-", and "_".
 */

export const AUTH_TOKEN_KEY = 'auth-token';
/**
 * The one canonical organization-selection key. Holds a plain organization id,
 * the reserved Personal sentinel (`organization-selection-value.ts`), or is
 * absent for "not chosen yet". Account-scoped selection state: deleted with the
 * rest of the account metadata on sign-out and on a direct account switch, so
 * the next account on the device resolves its own default instead of inheriting
 * this choice.
 */
export const ORGANIZATION_STORAGE_KEY = 'selected-organization';
/**
 * Legacy "Personal was chosen" marker from before the tri-state moved into
 * `ORGANIZATION_STORAGE_KEY`. Read only when the canonical key is absent, and
 * removed by the next selection write or clear; kept so existing installations
 * keep their chosen Personal selection across the upgrade.
 */
export const ORGANIZATION_PERSONAL_STORAGE_KEY = 'selected-organization-personal';
/** Filter record for the session history page. */
export const SESSION_FILTERS_KEY = 'agent-session-filters';
/** Filter record for the live sessions page. Separate: the pages filter separate lists. */
export const LIVE_SESSION_FILTERS_KEY = 'live-session-filters';
export const NOTIFICATION_PROMPT_SEEN_KEY = 'notification-prompt-seen';
/** Versioned completion marker for the Android notification channel setup pass. */
export const ANDROID_NOTIFICATION_CHANNELS_MARKER_KEY = 'android-notification-channels-marker';
/** The user chose Not now on the iOS install-attribution pre-prompt; do not ask again. */
export const TRACKING_PROMPT_DISMISSED_KEY = 'tracking-prompt-dismissed';
/** Dismissal of the GitHub identity hint under the New Session repository field. */
export const GITHUB_IDENTITY_HINT_DISMISSED_KEY = 'github-identity-hint-dismissed';
/** Last "Run on" destination on the new-agent screen. Empty means Cloud Agent. */
export const LAST_RUN_ON_DESTINATION_KEY = 'last-run-on-destination';
export const CONSENT_USER_KEY_PREFIX = 'consent-accepted-';
export const AGENT_MODEL_PREFERENCE_KEY = 'agent-model-preference';
/** The last cloud environment chosen per repository and scope, by choice key. */
export const LAST_CLOUD_ENVIRONMENT_KEY = 'last-cloud-environment';
/**
 * The organization ids observed for the active account whose titles may still
 * be in the App Intents session catalog, so a relaunch can still clear the
 * catalog after a membership is lost and the cache has dropped its queries.
 */
export const SYSTEM_SEARCH_KNOWN_ORGANIZATIONS_KEY = 'system-search-known-organizations';
export const REASONING_DEFAULT_EXPANDED_KEY = 'agent-reasoning-default-expanded';
export const HIDE_THINKING_KEY = 'agent-hide-thinking-details';
export const REVIEW_REQUESTED_AT_KEY = 'store-review-requested-at';
/** One-time gate for the neutral post-success feedback prompt. */
export const FEEDBACK_LAST_ASKED_AT_KEY = 'feedback-last-asked-at';
/**
 * Encrypted-KV scope for the stored PR review recents list (item key
 * `'entries'`). Also the legacy SecureStore key migrated once into that scope;
 * the value is never written back to SecureStore.
 */
export const PR_REVIEW_RECENTS_KEY = 'pr-review-recents';
export const PR_REVIEW_VIEWED_KEY = 'pr-review-viewed';
export const THEME_PREFERENCE_KEY = 'theme-preference';
export const LANGUAGE_PREFERENCE_KEY = 'language-preference';
/** One-shot screen to reopen after an RTL language reload. */
export const LANGUAGE_RETURN_TARGET_KEY = 'language-return-target';
/** Language whose forced layout direction the last launch already reloaded for. */
export const LANGUAGE_DIRECTION_ATTEMPT_KEY = 'language-direction-attempt';
/** Login email draft, persisted before an RTL language reload. Read only by the migration that deletes it. */
export const LOGIN_EMAIL_DRAFT_KEY = 'login-email-draft';
/** Login SSO-recovery banner draft, persisted before an RTL language reload. Read only by the migration that deletes it. */
export const LOGIN_SSO_RECOVERY_DRAFT_KEY = 'login-sso-recovery-draft';
/** The one sign-in attempt record: the draft a reload reads, or the tombstone that retires it. */
export const LOGIN_DRAFT_RECORD_KEY = 'login-draft-record';
export const KEEP_SCREEN_ON_KEY = 'keep-session-screen-on';
/** Profile credit balance masked as `*****`. Device preference; survives reboot. */
export const HIDE_BALANCE_KEY = 'hide-balance';
/** The painted stand-in for an amount the hide-balance preference keeps off screen. */
export const HIDDEN_BALANCE = '*****';
export const LIVE_ACTIVITY_KEY = 'live-activity-enabled';
/** Biometric App Lock preference. Device-local; stored values are `enabled`/`disabled`. */
export const APP_UNLOCK_ENABLED_KEY = 'app-unlock-enabled';
/** Return key in the agent composer sends/start instead of inserting a newline. */
export const RETURN_SENDS_MESSAGE_KEY = 'return-sends-message';
/** Master switch for gateway transcription of voice input (off = device speech recognition). */
export const GATEWAY_TRANSCRIPTION_ENABLED_KEY = 'gateway-transcription-enabled';
/** Persisted `{ id, name }` of the chosen gateway transcription model (null = none chosen). */
export const GATEWAY_TRANSCRIPTION_MODEL_KEY = 'gateway-transcription-model';
/** Master switch for translating tool summaries into the app language (off = raw summaries). */
export const TOOL_SUMMARY_TRANSLATION_ENABLED_KEY = 'tool-summary-translation-enabled';
/** Persisted `{ id, name }` of the chosen tool-summary translation model (defaults to Auto Small). */
export const TOOL_SUMMARY_TRANSLATION_MODEL_KEY = 'tool-summary-translation-model';
/** Persisted BCP-47 tag of the chosen voice-input language (empty = auto from the app/device language). */
export const VOICE_INPUT_LANGUAGE_KEY = 'voice-input-language';
/** Revocable per-host list of markdown link hosts that open without an Alert. */
export const TRUSTED_HOSTS_KEY = 'trusted-hosts';
/**
 * Revocable per-host list of markdown image hosts whose images load without a
 * tap. Separate from `TRUSTED_HOSTS_KEY`: opening a link and fetching an image
 * from a host are different consents.
 */
export const TRUSTED_IMAGE_HOSTS_KEY = 'trusted-image-hosts';
export const PR_REVIEW_FOOTER_KEY = 'pr-review-footer-enabled';
/** Group consecutive tool calls on the session page into one condensed row. */
export const CONDENSE_TOOL_CALLS_KEY = 'condense-tool-calls';
/** Point size the SSH terminal renders at, last set by a pinch. */
export const SSH_TERMINAL_FONT_SIZE_KEY = 'ssh-terminal-font-size';
/**
 * Durable owner user id of live native SSH sessions. Written when an
 * authenticated account opens an SSH session and deleted on sign-out, account
 * switch, or when no SSH sessions remain, so a reloaded JS runtime never adopts
 * another account's native SSH sessions.
 */
export const SSH_SESSION_OWNER_KEY = 'ssh-session-owner';
/** Master switch for the agent-callable settings tools (the profile settings a Quick Chat agent may change). */
export const SETTINGS_TOOLS_ENABLED_KEY = 'settings-tools-enabled';
/** Persisted remote MCP servers: a JSON array of `StoredRemoteMcpServer`. */
export const REMOTE_MCP_SERVERS_KEY = 'remote-mcp-servers';
/** OAuth tokens, client registrations and PKCE verifiers of remote MCP servers, by server id. */
export const REMOTE_MCP_OAUTH_KEY = 'remote-mcp-oauth';
/** Account-scoped remote Quick Chat profiles, including provider credentials. */
export const CHAT_BACKENDS_KEY = 'chat-backends';
/** Provider platforms whose new-session "Connect <provider>" CTA the user collapsed. */
export const COLLAPSED_CONNECT_CTAS_KEY = 'collapsed-connect-ctas';
/** SQLCipher database key for the encrypted persistence store (DEC-01). */
export const PERSIST_DB_KEY = 'persist-db-key';
/**
 * Records that the encrypted store was reset, so the app can explain the loss
 * once. It lives in SecureStore, which survives the database deletion: the
 * marker outlives the file whose contents it is about.
 */
export const PERSIST_RESET_NOTICE_KEY = 'persist-reset-notice';
/**
 * Consecutive encrypted-store migration failures across launches, beside
 * `PERSIST_DB_KEY`. Durable outside the database on purpose: the failing
 * database cannot hold its own counter. A successful migration deletes the
 * item; a threshold reached falls back to delete-and-recreate (DEC-01 step 4).
 */
export const PERSIST_MIGRATION_FAILURES_KEY = 'persist-db-migration-failures';
/**
 * Identity hint for the cold-start read-cache restore (DEC-01). Class
 * `account-metadata`: `auth-context.tsx` is its sole writer, recording the
 * authenticated `session.subject.userId` on cold-start restore and sign-in
 * and deleting it on account switch and sign-out via `deleteAccountMetadata`.
 */
export const ACTIVE_USER_ID_KEY = 'active-user-id';
/**
 * Sign-out cleanup tombstone (Phase 2, class `safe-retry`). Records which
 * remote cleanup parts (session revoke / push unregister) failed at logout so
 * the next authenticated opportunity can reconcile them. Deliberately NOT
 * epoch-fenced and NOT deleted on sign-out: it must survive the teardown.
 */
export const LOGOUT_CLEANUP_TOMBSTONE_KEY = 'logout-cleanup-tombstone';
/** iOS App Attest key identifier. The key itself lives in the Secure Enclave. */
export const ATTEST_KEY_ID_KEY = 'auth-attest-key-id';
/**
 * Durable mirror of the pending deep-link destination (P1-E-43b). Written
 * fire-and-forget on `setPendingDeepLink`, restored on cold start, and deleted
 * when the slot is consumed or on sign-out.
 */
export const PENDING_DEEP_LINK_KEY = 'pending-deep-link';
/**
 * Canonical launch record for the Android image picker and app-start composer
 * restore (P1-I-66b). Written once before a camera/library launch with
 * independent `launchPending` and `restorePending` flags; the recovery hook
 * and the restore mount each clear their own flag until both sides retire.
 * Deleted on sign-out: it carries a user id and a session id.
 */
export const PICKER_LAUNCH_CONTEXT_KEY = 'picker-launch-context';
/**
 * Legacy key from builds that stored the composer restore record beside
 * `PICKER_LAUNCH_CONTEXT_KEY`. No longer written; read once during upgrade and
 * deleted as cleanup. Deleted on sign-out for account-scoped privacy cleanup.
 */
export const PICKER_RESTORE_RECORD_KEY = 'picker-restore-record';
/**
 * Per-user network-fallback consent for voice transcription (P1-I-68a). Not
 * deleted on sign-out — a per-user decision must survive sign-out and sign-in
 * of the same account, matching `CONSENT_USER_KEY_PREFIX`.
 */
export const VOICE_NETWORK_CONSENT_KEY_PREFIX = 'voice-network-consent-';
/**
 * Per-user first-sign-in tour decision (finished or skipped). Not deleted on
 * sign-out — a per-account decision must survive sign-out and sign-in of the
 * same account, exactly like `VOICE_NETWORK_CONSENT_KEY_PREFIX`.
 */
export const TOUR_COMPLETED_KEY_PREFIX = 'tour-completed-';
/**
 * Encrypted-KV scope for the durable session-attention ack store (P1-F-48a).
 * Holds one serialized blob of `{ sessionId, raiseId, status, ackedAt,
 * expiresAt }` entries; ids and timestamps only, no secrets.
 */
export const SESSION_ATTENTION_KEY = 'session-attention';
/**
 * Encrypted-KV scope for the offline tool-summary translation cache. Holds one
 * entry per translated summary: the item's persistent id, the language tag,
 * the model id, the source summary, the translated summary, and `storedAt` —
 * ids, tags, and text only, no secrets. The caller owns the expiry rule.
 */
export const TOOL_SUMMARY_TRANSLATION_CACHE_SCOPE = 'tool-summary-translation-cache';
/**
 * Encrypted-KV scope for the durable record of the session titles the user set
 * through the app's rename flow that look like the backend's unnamed-session
 * placeholder. Holds one serialized blob of `{ sessionId, title }` entries —
 * ids and user titles only, no secrets. Survives an app restart so a chosen
 * title is not re-hidden as unnamed after a cold start.
 */
export const USER_SESSION_TITLES_KEY = 'user-session-titles';
/**
 * Durable "Open last session" record behind the launcher shortcut and the
 * quick-settings tile. Holds `{ sessionId, userId, storedAt }`; the account id
 * scopes it so one account is never offered another account's session. Not a
 * secret, but it is mirrored through SecureStore like every other record.
 */
export const LAST_OPENED_SESSION_KEY = 'last-opened-session';

/**
 * Durable "last focused in-app route" record behind the relaunch restore.
 * Holds `{ href, userId, storedAt }`; the account id scopes the record so one
 * account never restores another account's route (see `lib/last-route.ts`).
 */
export const LAST_ROUTE_KEY = 'last-route';

/**
 * The scope names the app last showed behind the Code Reviewer headers. Holds
 * `{ version, userId, entries }`; the account id inside the record scopes it,
 * so one account's names never paint under another account's header (see
 * `lib/code-reviewer-scope-name.ts`).
 */
export const REVIEWER_SCOPE_NAMES_KEY = 'reviewer-scope-names';

/**
 * Lock-accessible registry of preferences whose clear could not delete their
 * keys. It records that the remaining stored values belong to cleared accounts,
 * so the next load removes them instead of exposing them to the next account.
 */
export const PENDING_CLEAR_REGISTRY_KEY = 'pending-clear-registry';

/**
 * Legacy per-key pending-clear marker key, retained so markers written before
 * the shared registry can be detected and cleaned during the upgrade.
 */
export function pendingClearMarkerKey(key: string): string {
  return `pending-clear-${key}`;
}

/**
 * Injective hex-encoding of a per-user storage key: reversible, alphanumeric,
 * no collisions. Shared by the analytics, voice-network consent, and
 * tour-completion records.
 */
export function encodeStorageKey(prefix: string, userId: string): string {
  return `${prefix}${[...new TextEncoder().encode(userId)]
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')}`;
}
