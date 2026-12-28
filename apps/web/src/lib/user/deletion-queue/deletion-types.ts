import {
  UserDeletionRequestStatus,
  UserDeletionStepKey,
  UserDeletionStepStatus,
  type UserDeletionTaskProgress,
} from '@kilocode/db/schema-types';
import { ACTIVE_DELETION_REQUEST_STATUSES } from '@kilocode/web-shared/lib/user/account-status';

export type DeletionHandlerContinue = {
  kind: 'continue';
  progress?: UserDeletionTaskProgress;
};

export type DeletionHandlerRetry = {
  kind: 'retry';
  errorCode: string;
  httpStatusClass?: string;
  progress?: UserDeletionTaskProgress;
};

export type DeletionHandlerRateLimited = {
  kind: 'rate_limited';
  retryAfterMs: number;
  progress?: UserDeletionTaskProgress;
};

export type DeletionHandlerNeedsAttention = {
  kind: 'needs_attention';
  errorCode: string;
  resourceHmac?: string;
  progress?: UserDeletionTaskProgress;
};

export type DeletionHandlerManualAction = {
  kind: 'manual_action_required';
  errorCode: string;
};

export type DeletionHandlerSucceeded = {
  kind: 'succeeded';
  progress?: UserDeletionTaskProgress;
};

export type DeletionHandlerNotApplicable = {
  kind: 'not_applicable';
  errorCode?: string;
};

export type DeletionHandlerOutcome =
  | DeletionHandlerContinue
  | DeletionHandlerRetry
  | DeletionHandlerRateLimited
  | DeletionHandlerNeedsAttention
  | DeletionHandlerManualAction
  | DeletionHandlerSucceeded
  | DeletionHandlerNotApplicable;

export type DeletionHandlerContext = {
  requestId: string;
  stepKey: UserDeletionStepKey;
  claimToken: string;
  deadlineAt: number;
  remainingMs: () => number;
  signal: AbortSignal;
};

export type PersistTaskOutcomeResult =
  | { kind: 'applied'; effectiveOutcome: DeletionHandlerOutcome; anonymizedUserId?: string }
  | { kind: 'already_terminal' }
  | { kind: 'stale_claim' };

export type DeletionPreflightOutcome =
  | { kind: 'promoted'; adoptedUserId: string | null }
  | { kind: 'needs_attention'; errorCode: string }
  | { kind: 'skipped'; reason: 'not_found' | 'not_pending' | 'already_blocked' };

export const DELETION_QUEUE_TAB_VALUES = [
  'open',
  'needs_attention',
  'rate_limited',
  'in_progress',
  'completed',
  'cancelled',
] as const;

export type DeletionQueueTab = (typeof DELETION_QUEUE_TAB_VALUES)[number];

export const SUCCESSFUL_TASK_STATUSES = [
  UserDeletionStepStatus.Succeeded,
  UserDeletionStepStatus.NotApplicable,
  UserDeletionStepStatus.ManuallyVerified,
] as const;

export const ATTENTION_TASK_STATUSES = [
  UserDeletionStepStatus.NeedsAttention,
  UserDeletionStepStatus.ManualActionRequired,
] as const;

export const TERMINAL_REQUEST_STATUSES = [
  UserDeletionRequestStatus.Completed,
  UserDeletionRequestStatus.Cancelled,
] as const;

/**
 * Request statuses that still hold the "one active deletion per identity"
 * invariant enforced by the `UQ_user_deletion_requests_active_*` partial unique
 * indexes (email HMAC, user id, and Pylon ticket) and by the sign-in identity
 * fence. Every query that means "still live" must use this list so those
 * surfaces cannot disagree.
 */
export const ACTIVE_REQUEST_STATUSES = ACTIVE_DELETION_REQUEST_STATUSES;

const USER_DELETION_REQUEST_STATUS_SET: ReadonlySet<string> = new Set(
  Object.values(UserDeletionRequestStatus)
);
const USER_DELETION_STEP_STATUS_SET: ReadonlySet<string> = new Set(
  Object.values(UserDeletionStepStatus)
);
const ACTIVE_REQUEST_STATUS_SET: ReadonlySet<string> = new Set(ACTIVE_REQUEST_STATUSES);
const TERMINAL_REQUEST_STATUS_SET: ReadonlySet<string> = new Set(TERMINAL_REQUEST_STATUSES);
const SUCCESSFUL_TASK_STATUS_SET: ReadonlySet<string> = new Set(SUCCESSFUL_TASK_STATUSES);
const ATTENTION_TASK_STATUS_SET: ReadonlySet<string> = new Set(ATTENTION_TASK_STATUSES);

export function isUserDeletionRequestStatus(value: unknown): value is UserDeletionRequestStatus {
  return typeof value === 'string' && USER_DELETION_REQUEST_STATUS_SET.has(value);
}

export function isUserDeletionStepStatus(value: unknown): value is UserDeletionStepStatus {
  return typeof value === 'string' && USER_DELETION_STEP_STATUS_SET.has(value);
}

export function isActiveRequestStatus(status: string): boolean {
  return ACTIVE_REQUEST_STATUS_SET.has(status);
}

export function isTerminalRequestStatus(status: string): boolean {
  return TERMINAL_REQUEST_STATUS_SET.has(status);
}

export function isSuccessfulTaskStatus(status: string): boolean {
  return SUCCESSFUL_TASK_STATUS_SET.has(status);
}

export function isAttentionTaskStatus(status: string): boolean {
  return ATTENTION_TASK_STATUS_SET.has(status);
}

export const DUPLICATE_OF_ACTIVE_REQUEST_ATTENTION_CODE = 'duplicate_of_active_request';

export type DeletionNotifyChannel = 'pylon' | 'email' | 'none';

const USED_NOTIFY_STATUSES: ReadonlySet<string> = new Set([
  UserDeletionStepStatus.Succeeded,
  UserDeletionStepStatus.ManuallyVerified,
  UserDeletionStepStatus.Running,
  UserDeletionStepStatus.NeedsAttention,
  UserDeletionStepStatus.ManualActionRequired,
  UserDeletionStepStatus.RetryWait,
]);

export function deletionNotifyChannelForTicket(pylonTicket: string | null): DeletionNotifyChannel {
  return pylonTicket ? 'pylon' : 'email';
}

export function deletionNotifyChannel(input: {
  pylonTicket: string | null;
  tasks: readonly { stepKey: string; status: string }[];
}): DeletionNotifyChannel {
  const reply = input.tasks.find(task => task.stepKey === UserDeletionStepKey.PylonReply);
  const email = input.tasks.find(task => task.stepKey === UserDeletionStepKey.CompletionEmail);
  if (!reply && !email) return 'none';
  if (input.pylonTicket) return 'pylon';
  if (email?.status === UserDeletionStepStatus.NotApplicable && reply) return 'pylon';
  if (reply?.status === UserDeletionStepStatus.NotApplicable && email) return 'email';
  if (reply && USED_NOTIFY_STATUSES.has(reply.status)) return 'pylon';
  if (email && USED_NOTIFY_STATUSES.has(email.status)) return 'email';
  return 'email';
}

export function deletionNotifyStepSkipped(
  stepKey: string,
  channel: DeletionNotifyChannel
): boolean {
  if (channel === 'pylon') return stepKey === UserDeletionStepKey.CompletionEmail;
  if (channel === 'none' && stepKey === UserDeletionStepKey.CompletionEmail) return true;
  return (
    stepKey === UserDeletionStepKey.PylonReply || stepKey === UserDeletionStepKey.PylonFinalize
  );
}
