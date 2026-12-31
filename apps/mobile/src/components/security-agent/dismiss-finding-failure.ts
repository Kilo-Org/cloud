import { i18n } from '@/i18n';
import {
  type SecurityDismissDraft,
  securityDismissFailureCopy,
} from '@/lib/hooks/use-security-dismiss-draft';
import {
  isSecurityDismissCopyKeyRetryable,
  isSecurityTrialRefusal,
  SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  SECURITY_OPERATION_REPLAY_FAILED_MESSAGE,
  securityMutationCopyKey,
} from '@/lib/security-agent-ledger';
import { trialRefusalCopyKey } from '@/lib/trial-refusal-copy';

/** Why the dismissal did not go through, and whether the same intent may be retried. */
export type DismissFailure =
  | { readonly kind: 'retryable'; readonly message: string }
  | { readonly kind: 'terminal'; readonly message: string };

/**
 * The one failure a dismissal form shows. Two owners hold it — the live mutation
 * and the durable draft that survives the screen — and they describe the same
 * episode: a rejection recorded before a command id exists is only in the draft,
 * so a reopened sheet must read it to keep a terminal CTA down.
 */
/**
 * Legacy drafts recorded before `lastErrorKey` stored the raw server marker in
 * their message. Both markers rotate the operation key on failure, so a fresh
 * submit is a new intent and the terminal kind must not disable it.
 */
function legacyMarkerInvitesRetry(message: string): boolean {
  return (
    message === SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE ||
    message === SECURITY_OPERATION_REPLAY_FAILED_MESSAGE
  );
}

/**
 * Whether a persisted dismiss draft's recorded failure can still be retried.
 * A draft that stored its copy key decides from the key alone, so a stale
 * `retryable` flag cannot disagree with the failure's identity. Drafts written
 * before the key existed keep the legacy flag with the two retry-inviting raw
 * marker strings as the exception.
 */
export function isDismissDraftRetryable(
  draft: Pick<SecurityDismissDraft, 'lastError' | 'lastErrorKey' | 'retryable'>
): boolean {
  if (draft.lastErrorKey != null) {
    return isSecurityDismissCopyKeyRetryable(draft.lastErrorKey);
  }
  if (draft.retryable === false) {
    return draft.lastError != null && legacyMarkerInvitesRetry(draft.lastError);
  }
  return true;
}

/**
 * The failure the sheet shows, from the live mutation error or the draft that
 * outlives it. Both re-translate a trial refusal for the reader rendering it,
 * so `canManageBilling` must be the caller's own role answer — the same value
 * that decides whether the trial refusal's step is offered under the sentence.
 */
export function resolveDismissFailure(
  mutationError: Error | null,
  draft: SecurityDismissDraft | null,
  canManageBilling: boolean
): DismissFailure | null {
  if (mutationError !== null) {
    return {
      kind: isSecurityDismissCopyKeyRetryable(
        securityMutationCopyKey(mutationError, canManageBilling)
      )
        ? 'retryable'
        : 'terminal',
      // A refusal mapped before the membership list settled carries the
      // rejection-time sentence; re-translate it for this reader, as the draft
      // branch does, so the sentence and the step under it describe one role.
      message: isSecurityTrialRefusal(mutationError)
        ? i18n.t(trialRefusalCopyKey(canManageBilling))
        : mutationError.message,
    };
  }
  if (draft?.lastError == null) {
    return null;
  }
  return {
    kind: isDismissDraftRetryable(draft) ? 'retryable' : 'terminal',
    // The draft names the refusal, so the sentence is painted for this reader
    // from the same role answer that decides the step below it.
    message: securityDismissFailureCopy(draft, canManageBilling),
  };
}
