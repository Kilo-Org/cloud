// Server rejections the app explains with its own localized copy.
//
// Several procedures reuse one tRPC code for unrelated failures (a FORBIDDEN
// can be a lapsed organization plan, a missing model, or a permission loss), so
// a code alone cannot pick the copy. These values are the exact server-authored
// sentences, matched whole; anything unrecognized falls back to the localized
// generic line, and a raw server sentence never reaches a screen.

import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import {
  REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY,
  SELECTED_MODEL_UNAVAILABLE_MESSAGE,
} from '@kilocode/app-shared/code-review';
import {
  SLACK_DISCONNECT_NEEDS_SUPPORT_MESSAGE,
  SLACK_DISCONNECT_UNCONFIRMED_MESSAGE,
} from '@kilocode/app-shared/integrations-errors';
import { ORGANIZATION_INVITE_SEAT_LIMIT_REACHED } from '@kilocode/app-shared/organizations';

import { i18n } from '@/i18n';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { type TrialRefusalBillingStep, trialRefusalCopyKey } from '@/lib/trial-refusal-copy';
import { readTrpcErrorField } from '@/lib/trpc-error';

/** The server's denial message for an organization the caller cannot use. */
const ORGANIZATION_ACCESS_MESSAGE = 'You do not have access to this organization';

/**
 * The organization subscription gate (`requireActiveSubscriptionOrTrial` in
 * `packages/web-shared`): the trial passed its enforcement window and no seat
 * subscription replaced it, so every organization mutation is refused. The
 * sentence is shared with Cloud Agent automation's admission refusal, which
 * refuses a run for the same state.
 */
export { ORGANIZATION_TRIAL_EXPIRED_MESSAGE };

/** `organizations.members.invite`: the address already belongs to a member. */
export const ORGANIZATION_MEMBER_EXISTS_MESSAGE =
  'This user is already a member of this organization';

/** `organizations.members.invite`: the organization row is deleted or never existed. */
const ORGANIZATION_MISSING_MESSAGE = 'This organization is no longer available';

/** `organizations.members.invite`: an invitation for the address is outstanding. */
export const ORGANIZATION_PENDING_INVITATION_MESSAGE =
  'This email already has a pending invitation';

/** `organizations.members.update`: the server refuses a role change on yourself. */
const ORGANIZATION_SELF_ROLE_MESSAGE = 'You cannot change your own role';

/** Owner-only authority (`assertOwnerAuthority`): an admin touched an owner. */
const ORGANIZATION_OWNER_AUTHORITY_MESSAGE = 'Only an organization owner can manage owners';

/** `organizations.members.resendInvite`: the invitation lapsed. */
const ORGANIZATION_INVITE_EXPIRED_MESSAGE = 'This invitation has expired';

/** `organizations.members.resendInvite`: the address already joined. */
const ORGANIZATION_INVITE_ACCEPTED_MESSAGE = 'This invitation has already been accepted';

/** `organizations.members.resendInvite`: the invitation is terminal. */
const ORGANIZATION_INVITE_NOT_RESENDABLE_MESSAGE = 'This invitation can no longer be resent';

/** `organizations.members.*Invite`: the row the action read is gone. */
const ORGANIZATION_INVITE_MISSING_MESSAGE = 'Invitation not found';

/**
 * `organizations.settings.updateNewModelsPolicy`: Organization Auto still routes a tier or
 * fallback to a specific model, which the server refuses once new models are disabled.
 */
const ORGANIZATION_NEW_MODELS_POLICY_AUTO_BLOCK_MESSAGE =
  'Replace any Organization Auto tier used as a route or fallback before disabling new models by default.';

/**
 * `cloudAgentNext.prepareSession` clone rejections that mean the copy was
 * interrupted rather than the form being wrong: the source transcript changed
 * while it was read, or the copy's own staging failed. Both carry the stable
 * code as the message, and both clear on another attempt.
 */
const CLONE_SOURCE_CHANGED_MESSAGE = 'source_digest_changed';
const CLONE_STAGING_FAILED_MESSAGE = 'clone_setup_failed';

/**
 * `cloudAgentNext.createPreview` / `organizations.cloudAgentNext.createPreview`:
 * the browser session cannot mint a preview ticket, so the person has to sign
 * in again before opening a service.
 */
const PREVIEW_SIGN_IN_REQUIRED_MESSAGE = 'Sign in again to open this preview';

/**
 * The i18n key for a server sentence the app explains, or `undefined` when it
 * has none. A `switch` keeps the mapping exhaustive and typo-free without an
 * open string dictionary.
 *
 * `canManageBilling` and `billingStep` reach the one sentence whose explanation
 * depends on the reader: the trial refusal offers the plan step to a role that
 * can take it when the surface pairs one with the copy, names the destination
 * when the surface cannot render the step, and names the owner who can to
 * everyone else.
 */
function copyKeyFor(
  message: string,
  canManageBilling: boolean,
  billingStep: TrialRefusalBillingStep
): string | undefined {
  switch (message) {
    case ORGANIZATION_ACCESS_MESSAGE: {
      return 'agentChat.newSession.checkOrganizationAccess';
    }
    case SELECTED_MODEL_UNAVAILABLE_MESSAGE: {
      return 'agentChat.session.modelUnavailable';
    }
    case ORGANIZATION_TRIAL_EXPIRED_MESSAGE: {
      return trialRefusalCopyKey(canManageBilling, billingStep);
    }
    case ORGANIZATION_MEMBER_EXISTS_MESSAGE: {
      return 'organization.inviteMember.alreadyMember';
    }
    case ORGANIZATION_INVITE_SEAT_LIMIT_REACHED: {
      return 'organization.inviteMember.noSeatsAvailable';
    }
    case ORGANIZATION_PENDING_INVITATION_MESSAGE: {
      return 'organization.inviteMember.pendingInvitation';
    }
    case ORGANIZATION_MISSING_MESSAGE: {
      return 'organization.inviteMember.organizationUnavailable';
    }
    case ORGANIZATION_SELF_ROLE_MESSAGE: {
      return 'organization.members.ownRoleChange';
    }
    case ORGANIZATION_OWNER_AUTHORITY_MESSAGE: {
      return 'organization.members.ownerAuthority';
    }
    case ORGANIZATION_INVITE_EXPIRED_MESSAGE: {
      return 'organization.members.inviteExpired';
    }
    case ORGANIZATION_INVITE_ACCEPTED_MESSAGE: {
      return 'organization.members.inviteAccepted';
    }
    case ORGANIZATION_INVITE_NOT_RESENDABLE_MESSAGE: {
      return 'organization.members.inviteNotResendable';
    }
    case ORGANIZATION_INVITE_MISSING_MESSAGE: {
      return 'queryError.notFoundDescription';
    }
    case ORGANIZATION_NEW_MODELS_POLICY_AUTO_BLOCK_MESSAGE: {
      return 'organizationModelAccess.newModelsPolicyAutoBlockerError';
    }
    case CLONE_SOURCE_CHANGED_MESSAGE:
    case CLONE_STAGING_FAILED_MESSAGE: {
      // The source session is still being written to, or the copy's staging
      // failed: the same clone can be started again once it settles.
      return 'agentChat.session.cloneFailedRetry';
    }
    case PREVIEW_SIGN_IN_REQUIRED_MESSAGE: {
      return 'login.sessionEnded';
    }
    case SLACK_DISCONNECT_UNCONFIRMED_MESSAGE: {
      // Slack did not answer, so the row and its credential are kept: the same
      // Disconnect action can be retried once Slack responds.
      return 'integrations.disconnectRetry';
    }
    case SLACK_DISCONNECT_NEEDS_SUPPORT_MESSAGE: {
      // The connection cannot be read, so the screen names the support step
      // instead of a retry.
      return 'integrations.disconnectNeedsSupport';
    }
    case REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_found: {
      return 'queryError.notFoundDescription';
    }
    case REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.review_memory_disabled: {
      // `assertEnabled` gates save, reject and approve alike, so this line must
      // not describe one action's outcome.
      return 'codeReviewer.reviewMemory.offAction';
    }
    case REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.change_request_in_progress: {
      return 'codeReviewer.reviewMemory.changeRequestInProgress';
    }
    case REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_not_actionable: {
      return 'codeReviewer.reviewMemory.changeRequestNotActionable';
    }
    case REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.no_github_integration: {
      return 'codeReviewer.reviewMemory.changeRequestNoGitHubAccess';
    }
    case REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.missing_github_app_permissions: {
      return 'codeReviewer.reviewMemory.changeRequestMissingPermissions';
    }
    case REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.change_request_failed: {
      return 'codeReviewer.reviewMemory.changeRequestFailed';
    }
    case REVIEW_MEMORY_CHANGE_REQUEST_ERROR_COPY.proposal_conflict: {
      return 'codeReviewer.reviewMemory.proposalConflict';
    }
    default: {
      return undefined;
    }
  }
}

function mobileUtsErrorFrom(error: unknown): MobileUtsError | undefined {
  if (error instanceof MobileUtsError) {
    return error;
  }
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof MobileUtsError ? cause : undefined;
}

/**
 * Whether `error` (or its wrapped `TRPCClientError` cause) is a non-retryable organization
 * token-mint refusal (`access_denied` for missing membership or `interaction_required` for
 * unsatisfied organization SSO).
 */
function isTerminalOrgMintRefusal(error: unknown): boolean {
  const uts = mobileUtsErrorFrom(error);
  return uts?.code === 'access_denied' || uts?.code === 'interaction_required';
}

/**
 * Whether `error` (or its wrapped `TRPCClientError` cause) is a deterministic UTS token-mint
 * refusal that cannot succeed on retry (`access_denied`, `interaction_required`, `invalid_scope`,
 * `invalid_request`, or `invalid_target`).
 */
export function isNonRetryableUtsRefusal(error: unknown): boolean {
  const uts = mobileUtsErrorFrom(error);
  if (uts === undefined) {
    return false;
  }
  return (
    uts.code === 'access_denied' ||
    uts.code === 'interaction_required' ||
    uts.code === 'invalid_scope' ||
    uts.code === 'invalid_request' ||
    uts.code === 'invalid_target'
  );
}

/**
 * The catalog key for a server sentence the app explains, or `null` when it has
 * none. Surfaces that persist a failure (or re-translate it after a language
 * change) keep the key; everything that renders once reads
 * `knownServerErrorMessage`.
 *
 * `canManageBilling` and `billingStep` select the reader's copy for the trial
 * refusal; every other sentence has one explanation and ignores them.
 */
export function knownServerErrorCopyKey(
  error: unknown,
  canManageBilling = false,
  billingStep: TrialRefusalBillingStep = 'offered'
): string | null {
  if (isTerminalOrgMintRefusal(error)) {
    return 'agentChat.newSession.checkOrganizationAccess';
  }
  const message = readTrpcErrorField(error, 'message');
  return message == null ? null : (copyKeyFor(message, canManageBilling, billingStep) ?? null);
}

/**
 * Whether this rejection is the organization subscription gate's trial
 * refusal. A surface that shows the refusal to a reader who can change the plan
 * adds the billing step beside it; every other failure keeps its own recovery.
 */
export function isTrialExpiredRefusal(error: unknown): boolean {
  return readTrpcErrorField(error, 'message') === ORGANIZATION_TRIAL_EXPIRED_MESSAGE;
}

/**
 * The localized copy for a server rejection the app knows how to explain, or
 * `null` when it carries no explanation of its own.
 */
export function knownServerErrorMessage(
  error: unknown,
  canManageBilling = false,
  billingStep: TrialRefusalBillingStep = 'offered'
): string | null {
  const key = knownServerErrorCopyKey(error, canManageBilling, billingStep);
  return key == null ? null : i18n.t(key);
}

/**
 * The localized copy for a rejected organization mutation or query: a known
 * server sentence gets its own explanation, everything else the generic line.
 * Organization surfaces call this instead of reading `error.message`.
 */
export function organizationErrorMessage(
  error: unknown,
  canManageBilling = false,
  billingStep: TrialRefusalBillingStep = 'offered'
): string {
  return (
    knownServerErrorMessage(error, canManageBilling, billingStep) ??
    i18n.t('common.somethingWentWrong')
  );
}
