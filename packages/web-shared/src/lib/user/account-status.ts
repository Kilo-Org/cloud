import type { User } from '@kilocode/db/schema';
import { UserDeletionRequestStatus } from '@kilocode/db/schema-types';

/** Account availability: a block recorded in either column makes the account blocked. */
export function isBlockedAccount(user: Pick<User, 'blocked_at' | 'blocked_reason'>): boolean {
  return Boolean(user.blocked_at || user.blocked_reason);
}

/**
 * Request statuses that hold the "one active deletion per identity" invariant enforced by the
 * `UQ_user_deletion_requests_active_*` partial unique indexes and sign-in/mirror deletion fences.
 * Every query that means "still live" must use this list so those surfaces cannot disagree.
 */
export const ACTIVE_DELETION_REQUEST_STATUSES = [
  UserDeletionRequestStatus.Pending,
  UserDeletionRequestStatus.InProgress,
  UserDeletionRequestStatus.Finalizing,
] as const;

// A deletion request stamps `account_deletion_requested_at` on two paths. The emailed-code path
// completes within its one-hour cooldown. The input-less path, still sent by shipped mobile
// builds, emails support, who delete the account one to two business days later. The hold
// covers the support ticket with margin; a deletion that completes sets `blocked_reason`.
export const DELETION_REQUEST_HOLD_MS = 14 * 24 * 60 * 60_000;

/** Whether a deletion the owner requested can still be carried out on that request. */
export function hasPendingDeletionRequest(user: Pick<User, 'account_deletion_requested_at'>) {
  if (!user.account_deletion_requested_at) return false;
  const requestedAt = Date.parse(user.account_deletion_requested_at);
  return !Number.isFinite(requestedAt) || Date.now() - requestedAt < DELETION_REQUEST_HOLD_MS;
}
