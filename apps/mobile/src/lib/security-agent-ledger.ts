// Security operation-ledger markers (P1-A-08e), mirrored from the server's
// `shared-handlers.ts`. The server sends English markers; the mapping here
// replaces them with catalog copy before the error reaches a surface, so the
// dashboard banner, the failure toast, and the dismiss sheet all read the
// reader's language. The raw marker stays on the mapped error's `cause`, and
// the retryability decision is carried on the error itself so a translated
// message still drives the key-rotation and disabled-control contracts. The
// reader's role reaches the mapping as well: the organization trial refusal is
// the one sentence whose copy depends on it, and only a role that can change
// the plan is offered the step that ends it.
//
// The same pattern as `@/lib/pr-review/merge/pr-operation-ledger`, which maps
// the PR surface's share of these markers.

import { i18n } from '@/i18n';
import {
  SECURITY_AMBIGUOUS_MESSAGE,
  SECURITY_ANALYSIS_REJECTED_MESSAGE,
  SECURITY_CONFIG_CONFLICT_CODE,
  SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  SECURITY_LEDGER_SETTLE_FAILED_MESSAGE,
  SECURITY_OPERATION_REPLAY_FAILED_MESSAGE,
  SECURITY_REMEDIATION_REJECTED_MESSAGE,
  SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE,
  SECURITY_SERVICE_UNAVAILABLE_MESSAGE,
  SECURITY_SYNC_PRECONDITION_CODES,
  type SecuritySyncPrecondition,
  securitySyncPreconditionForCode,
} from '@kilocode/app-shared/security-agent';
import {
  isOperationInProgress,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
} from '@/lib/operation-markers';
import { classifyPrReviewMutationError } from '@/lib/pr-review/classify-pr-review-query-state';
import { isTrialExpiredRefusal, knownServerErrorCopyKey } from '@/lib/server-error-copy';
import { trialRefusalCopyKey } from '@/lib/trial-refusal-copy';
import { readTrpcErrorField } from '@/lib/trpc-error';

// Shared ledger outcome markers and sentences re-exported so existing imports
// keep resolving while the wire contract has one source.
export {
  SECURITY_AMBIGUOUS_MESSAGE,
  SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  SECURITY_LEDGER_SETTLE_FAILED_MESSAGE,
  SECURITY_OPERATION_REPLAY_FAILED_MESSAGE,
  SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE,
  SECURITY_SERVICE_UNAVAILABLE_MESSAGE,
};

// The catalog keys for the ledger markers and terminal refusals, shared so the
// mapper and the retryability rules read one source instead of repeating copy
// keys or matching translated sentences.
export const SECURITY_LEDGER_PERSISTENCE_FAILED_COPY_KEY = 'common.actionNotRecorded';
export const SECURITY_OPERATION_REPLAY_FAILED_COPY_KEY = 'securityAgent.mutations.replayFailed';
export const SECURITY_SERVICE_NOT_CONFIGURED_COPY_KEY =
  'securityAgent.mutations.serviceNotConfiguredResubmit';
export const SECURITY_ACTION_BLOCKED_COPY_KEY = 'securityAgent.mutations.actionBlocked';

/** Which security surface renders a mapped error; the in-progress copy differs. */
type SecurityErrorSurface = 'sync' | 'dismiss';

/**
 * A ledger error re-wrapped for display. The retryability and key-retention
 * decisions travel on the error, not in its text, so the surfaces can still
 * decide whether the operation key survives after the message is translated.
 * `copyKey` names the catalog key the message was translated from (null for an
 * unrecognised message), so a surface that persists the failure — the durable
 * dismiss draft — can store the key and re-translate at render instead of
 * freezing one language's sentence.
 */
type SecurityMutationErrorOptions = {
  /** The copy's catalog key, or null when the message is not catalog copy. */
  copyKey: string | null;
  /** The retryability decision taken from the raw error before mapping. */
  retryable: boolean;
  /** The key-retention decision taken from the raw error before mapping. */
  retainsOperationKey: boolean;
  /** The raw server error, kept for the app-error reporter's skip rule. */
  cause: unknown;
};

class SecurityMutationError extends Error {
  readonly retryable: boolean;
  readonly copyKey: string | null;
  readonly retainsOperationKey: boolean;

  constructor(message: string, options: SecurityMutationErrorOptions) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable;
    this.copyKey = options.copyKey;
    this.retainsOperationKey = options.retainsOperationKey;
  }
}

/**
 * Card copy for a reconcile-first sync row: a crash mid-sync left the outcome
 * uncertain, so the card offers a same-key reconcile retry instead of a blind
 * re-POST.
 */
export function securitySyncReconcileCopy(): string {
  return i18n.t('securityAgent.mutations.syncMayNotHaveCompleted');
}

/**
 * True when a retry of the action can succeed, which is what the surfaces use
 * to keep their retry affordance. Also used for finding dismissal, which shares
 * the ledger markers.
 *
 * This is the "may I try again" question, not the "may I reuse the key" one:
 * see `securityRetainsOperationKey` for the latter.
 */
export function isSecuritySyncRetryable(error: unknown): boolean {
  if (error instanceof SecurityMutationError) {
    return error.retryable;
  }
  if (error instanceof Error) {
    if (error.message === SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE) {
      return false;
    }
    if (error.message === OPERATION_KEY_REUSE_MISMATCH_MESSAGE) {
      return false;
    }
    if (error.message === SECURITY_OPERATION_REPLAY_FAILED_MESSAGE) {
      return false;
    }
    if (error.message === SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE) {
      return false;
    }
    if (
      error.message === SECURITY_AMBIGUOUS_MESSAGE ||
      error.message === SECURITY_LEDGER_SETTLE_FAILED_MESSAGE ||
      error.message === SECURITY_SERVICE_UNAVAILABLE_MESSAGE
    ) {
      return true;
    }
  }
  return classifyPrReviewMutationError(error).kind === 'retryable';
}

/**
 * True when the failure is the ledger refusing a duplicate of an action that is
 * still in flight: the same operation key is admitted and has not settled yet.
 * For a sync that is not a failure at all — the first submit is still running —
 * so the dashboard presents it as a running sync instead of copy with a retry
 * that would collide again.
 */
export function isSecuritySyncInProgress(error: unknown): boolean {
  if (error instanceof SecurityMutationError) {
    return error.copyKey === IN_PROGRESS_KEY_BY_SURFACE.sync;
  }
  return isOperationInProgress(error);
}

/**
 * Whether a retry reuses the operation key. Two different questions a failure
 * answers: can a retry succeed (`isSecuritySyncRetryable`), and is the key
 * still the intent's. A definitive pre-acceptance rejection settles the ledger
 * row, so its key can never be replayed — even when the retry itself is
 * expected to succeed, as with an unreachable Worker it is a fresh intent.
 */
export function securityRetainsOperationKey(error: unknown): boolean {
  if (error instanceof SecurityMutationError) {
    return error.retainsOperationKey;
  }
  return (
    isSecuritySyncRetryable(error) &&
    !(error instanceof Error && error.message === SECURITY_SERVICE_UNAVAILABLE_MESSAGE)
  );
}

/**
 * The copy key for each sync precondition the server can reject a manual sync
 * with. The server attaches the stable code as `data.upstreamCode` (see
 * `SECURITY_SYNC_PRECONDITION_CODES`); the sentence it sends for web is not
 * matched on here, because the device cannot translate it.
 */
const SECURITY_SYNC_PRECONDITION_COPY_KEYS = {
  noRepositories: 'securityAgent.mutations.syncNoRepositories',
  integrationInactive: 'securityAgent.mutations.syncIntegrationInactive',
  missingPermission: 'securityAgent.mutations.syncMissingPermission',
  // A repository outside the GitHub integration reuses the existing
  // repository-access sentence instead of adding a key that every catalog
  // would have to translate for one code.
  repositoryNotFound: 'securityAgent.commandFailure.repositoryUnavailable',
} as const satisfies Record<SecuritySyncPrecondition, string>;

/** Stored copy keys whose failure is terminal and never invites a retry. */
export const SECURITY_DISMISS_TERMINAL_COPY_KEYS: ReadonlySet<string> = new Set([
  SECURITY_SERVICE_NOT_CONFIGURED_COPY_KEY,
  SECURITY_ACTION_BLOCKED_COPY_KEY,
  'agentChat.newSession.checkOrganizationAccess',
  ...Object.values(SECURITY_SYNC_PRECONDITION_COPY_KEYS),
]);

/**
 * The sync precondition a failure was rejected for, or null when the failure is
 * not one. A precondition is not a transient fault: the copy that names it also
 * names the fix, and the surface offers the action that applies it.
 */
export function securitySyncPreconditionFor(error: unknown): SecuritySyncPrecondition | null {
  // The hook hands the surface a mapped error, whose raw failure (and with it
  // the upstream code) is on `cause`.
  const source = error instanceof SecurityMutationError ? error.cause : error;
  return securitySyncPreconditionForCode(readTrpcErrorField(source, 'upstreamCode'));
}

/**
 * The catalog key each known server marker's copy comes from, or null.
 *
 * `canManageBilling` reaches the trial refusal, whose explanation depends on
 * the reader: a role that can change the plan reads the step, everyone else
 * reads who can take it.
 */
function markerKeyFor(error: Error, canManageBilling: boolean): string | null {
  const precondition = securitySyncPreconditionFor(error);
  if (precondition !== null) {
    return SECURITY_SYNC_PRECONDITION_COPY_KEYS[precondition];
  }
  switch (error.message) {
    case SECURITY_AMBIGUOUS_MESSAGE: {
      return 'securityAgent.mutations.ambiguous';
    }
    case SECURITY_LEDGER_SETTLE_FAILED_MESSAGE: {
      return 'securityAgent.mutations.settleFailed';
    }
    case SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE: {
      return SECURITY_LEDGER_PERSISTENCE_FAILED_COPY_KEY;
    }
    case SECURITY_OPERATION_REPLAY_FAILED_MESSAGE: {
      return SECURITY_OPERATION_REPLAY_FAILED_COPY_KEY;
    }
    case SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE: {
      return SECURITY_SERVICE_NOT_CONFIGURED_COPY_KEY;
    }
    case SECURITY_SERVICE_UNAVAILABLE_MESSAGE: {
      return 'securityAgent.mutations.serviceUnavailable';
    }
    // The remediation client's definitive non-5xx rejection: a stable server
    // sentence, mapped so a non-English device does not render it verbatim.
    case SECURITY_REMEDIATION_REJECTED_MESSAGE: {
      return SECURITY_ACTION_BLOCKED_COPY_KEY;
    }
    // The analysis client's definitive non-auth rejection: same stable sentence
    // contract, so a non-English device does not render it verbatim either.
    case SECURITY_ANALYSIS_REJECTED_MESSAGE: {
      return SECURITY_ACTION_BLOCKED_COPY_KEY;
    }
    default: {
      // The subscription gate and the organization procedures refuse a write
      // with their own sentence and no ledger marker: a lapsed trial is the
      // reason the reader needs, not the generic "could not complete" line.
      return knownServerErrorCopyKey(error, canManageBilling);
    }
  }
}

/**
 * Maps any failure onto the copy its surface shows. A known marker keeps its
 * exact catalog sentence; the in-progress duplicate keeps the surface's copy;
 * everything else reads one localized fallback sentence, because the server's
 * own English explanation cannot be translated on the device. The fallback
 * follows the retry class a terminal rejection gets: its controls stay down,
 * so the copy must not tell the reader to try again. Retryability is decided
 * from the raw error before its message is replaced.
 */
const IN_PROGRESS_KEY_BY_SURFACE = {
  sync: 'securityAgent.mutations.syncInProgress',
  dismiss: 'securityAgent.mutations.dismissalInProgress',
} as const satisfies Record<SecurityErrorSurface, string>;

/**
 * The fallback key for a failure the mapper does not recognise. The terminal
 * class gets its own sentence: its controls stay down, so the copy must not
 * tell the reader to try again.
 */
function fallbackKeyFor(retryable: boolean): string {
  return retryable ? 'securityAgent.mutations.actionFailed' : SECURITY_ACTION_BLOCKED_COPY_KEY;
}

function mapSecurityOperationError(
  error: unknown,
  surface: SecurityErrorSurface,
  canManageBilling: boolean
): Error {
  const retryable = isSecuritySyncRetryable(error);
  const retainsOperationKey = securityRetainsOperationKey(error);
  const markerKey = error instanceof Error ? markerKeyFor(error, canManageBilling) : null;
  const fallbackKey = isOperationInProgress(error)
    ? IN_PROGRESS_KEY_BY_SURFACE[surface]
    : fallbackKeyFor(retryable);
  const copyKey = markerKey ?? fallbackKey;
  return new SecurityMutationError(i18n.t(copyKey), {
    copyKey,
    retryable,
    retainsOperationKey,
    cause: error,
  });
}

/**
 * The catalog key a security failure's surface copy comes from: the mapped
 * error's own key, or the same classification a fresh mapping would apply. A
 * surface that persists the failure (the durable dismiss draft) stores this key
 * and re-translates at render, so the stored failure never freezes one
 * language's sentence. Returns null for a message the mapper does not
 * recognise: the stored English sentence renders verbatim there.
 */
export function securityMutationCopyKey(error: unknown, canManageBilling = false): string | null {
  if (error instanceof SecurityMutationError) {
    return error.copyKey;
  }
  if (error instanceof Error) {
    const markerKey = markerKeyFor(error, canManageBilling);
    if (markerKey !== null) {
      return markerKey;
    }
  }
  if (isOperationInProgress(error)) {
    return IN_PROGRESS_KEY_BY_SURFACE.dismiss;
  }
  return fallbackKeyFor(isSecuritySyncRetryable(error));
}

/**
 * The localized copy for a known server marker, for the surfaces that show the
 * server's own sentence otherwise (the analysis and remediation toasts). Null
 * for an unrecognised message, so the caller keeps the server's text.
 */
export function localizedSecurityMarkerMessage(
  error: unknown,
  canManageBilling = false
): string | null {
  const markerKey = error instanceof Error ? markerKeyFor(error, canManageBilling) : null;
  return markerKey === null ? null : i18n.t(markerKey);
}

/**
 * The catalog key a config-write refusal's copy comes from, or null when the
 * server did not mark it. Enabling is refused for the same missing permission a
 * manual sync is, so it reuses the scope screen's reauthorize sentence instead
 * of the sync wording that ends "then sync again". Its empty-scope refusal
 * reuses the sync no-repositories code, but reads the sentence the repository
 * picker itself shows rather than the one that ends "then sync again".
 */
function configMutationCopyKeyFor(error: unknown): string | null {
  const code = readTrpcErrorField(error, 'upstreamCode');
  if (code === SECURITY_SYNC_PRECONDITION_CODES.missingPermission) {
    return 'securityAgent.scopeEntry.reauthorizeDescription';
  }
  if (code === SECURITY_SYNC_PRECONDITION_CODES.noRepositories) {
    return 'securityAgent.repositories.selectAtLeastOne';
  }
  if (code === SECURITY_CONFIG_CONFLICT_CODE) {
    return 'securityAgent.mutations.configConflict';
  }
  return null;
}

/**
 * The message a Security Agent config write shows when the server refuses it
 * (the enable toggle and the settings save). A refusal the server marked with a
 * stable code reads the catalog copy that names it; a rejection carrying one of
 * the organization sentences the app already explains keeps that reason (the
 * lapsed-trial gate is the one a settings save hits, and its copy follows the
 * reader's role). Anything else reads the localized generic sentence, because
 * the server's own English explanation cannot be translated on the device. The
 * fallback follows the retry class, as the ledger mapper's does.
 */
export function securityConfigMutationMessage(error: unknown, canManageBilling = false): string {
  const copyKey =
    configMutationCopyKeyFor(error) ?? knownServerErrorCopyKey(error, canManageBilling);
  return i18n.t(copyKey ?? fallbackKeyFor(isSecuritySyncRetryable(error)));
}

/**
 * Whether a security failure is the organization trial refusal, which is the
 * one refusal whose copy and step depend on the reader's role.
 *
 * The mappers re-wrap the raw rejection on the mapped error's `cause`, and the
 * surfaces hold the mapped error, so the refusal has to be read through it;
 * `isTrialExpiredRefusal` reads the message the server sent, which only the raw
 * error carries.
 */
export function isSecurityTrialRefusal(error: unknown): boolean {
  return isTrialExpiredRefusal(error instanceof SecurityMutationError ? error.cause : error);
}

/**
 * Whether a stored failure's catalog key is the trial refusal. A durable card
 * stores `securityMutationCopyKey` and re-translates it at render, so the key —
 * not the sentence, which the reader's language may have changed since — is
 * what tells the card it is holding a refusal that offers a step.
 */
export function isSecurityTrialRefusalCopyKey(key: string | null | undefined): boolean {
  return key === trialRefusalCopyKey(true) || key === trialRefusalCopyKey(false);
}

/**
 * Whether a stored failure's catalog key is one of the ledger markers whose
 * copy invites the reader to try again.
 */
export function isSecurityRetryInvitingCopyKey(key: string | null | undefined): boolean {
  return (
    key === SECURITY_LEDGER_PERSISTENCE_FAILED_COPY_KEY ||
    key === SECURITY_OPERATION_REPLAY_FAILED_COPY_KEY
  );
}

/**
 * Whether a stored dismiss failure's catalog key is retryable, or null when
 * there is no key to classify (a legacy draft written before keys existed).
 */
export function securityDismissRetryableForCopyKey(key: string | null | undefined): boolean | null {
  if (key == null) {
    return null;
  }
  if (isSecurityRetryInvitingCopyKey(key)) {
    return true;
  }
  if (isSecurityTrialRefusalCopyKey(key) || SECURITY_DISMISS_TERMINAL_COPY_KEYS.has(key)) {
    return false;
  }
  return true;
}

/** Maps a sync failure onto retryable or terminal security copy. */
export function mapSecuritySyncOperationError(error: unknown, canManageBilling = false): Error {
  return mapSecurityOperationError(error, 'sync', canManageBilling);
}

/** Same markers, dismissal copy: the dismiss sheet must not talk about a sync. */
export function mapSecurityDismissOperationError(error: unknown, canManageBilling = false): Error {
  return mapSecurityOperationError(error, 'dismiss', canManageBilling);
}

/** Intent fingerprint for a manual sync: a changed scope or repo is a new intent. */
export function securitySyncIntentFingerprint(scope: string, repoFullName?: string): string {
  return JSON.stringify({ resource: [scope], repoFullName });
}
