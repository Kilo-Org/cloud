// Pure selection of the inline / toast copy for a failed cloud `prepareSession`
// (new-session form, Continue clone, and the OS start action's shared core).
// Classification lives in `isCloudPrepareRetryableError` (retry semantics) —
// this helper only picks the localized message, so the raw server string never
// reaches the UI. A rejection whose sentence the app knows maps to its own
// actionable copy; everything else, including an unclassified BAD_REQUEST
// detail, gets the localized generic line.

import { isGitHubRepositoryAuthorizationDenialMessage } from '@kilocode/app-shared/cloud-agent-error';
import { i18n } from '@/i18n';
import { knownServerErrorMessage } from '@/lib/server-error-copy';
import { readTrpcErrorField } from '@/lib/trpc-error';

/**
 * The localized failure copy for a rejected cloud prepare. Only failures the
 * message names precisely, plus the missing-selection code, get actionable
 * copy; every other rejection — an unclassified server detail, an unknown
 * transport failure — gets the generic service line, because the tRPC code
 * alone does not identify the failure. Prepare resolves the requested profile
 * before it registers the session, so its only `NOT_FOUND` is a profile that
 * no longer exists: the reader refreshes the selection instead of retrying.
 *
 * `canManageBilling` selects the sentence of the organization trial refusal and
 * defaults to the reader who cannot change the plan. A caller that reports
 * through a toast with no step leaves the default, so the copy never offers an
 * action the reader cannot reach from where it is painted. A caller whose toast
 * can carry the plan step resolves the role, passes it, and announces the same
 * refusal through `announceTrialRefusal` so copy and step describe one reader.
 */
export function cloudPrepareFailureMessage(error: unknown, canManageBilling = false): string {
  const known = knownServerErrorMessage(error, canManageBilling);
  if (known != null) {
    return known;
  }
  const message = readTrpcErrorField(error, 'message');
  if (message !== undefined && isGitHubRepositoryAuthorizationDenialMessage(message)) {
    // The same guidance the branch row gives for the same refusal: check the
    // provider access, then pick another repository.
    return i18n.t('agentChat.newSession.branchUnavailable');
  }
  const code = readTrpcErrorField(error, 'code');
  if (code === 'NOT_FOUND') {
    return i18n.t('queryError.notFoundDescription');
  }
  if (code === 'PAYMENT_REQUIRED') {
    return i18n.t('agentChat.session.notEnoughCredits');
  }
  return i18n.t('queryError.serverDescription');
}
