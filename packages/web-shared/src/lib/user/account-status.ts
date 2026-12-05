import type { User } from '@kilocode/db/schema';

/** Account availability: a block recorded in either column makes the account blocked. */
export function isBlockedAccount(user: Pick<User, 'blocked_at' | 'blocked_reason'>): boolean {
  return Boolean(user.blocked_at || user.blocked_reason);
}

// A self-service deletion stamps the request time. Its confirmation code and the resend window
// both end within this hold, so an older stamp cannot complete a deletion without a new request.
const DELETION_REQUEST_HOLD_MS = 60 * 60_000;

/** Whether a deletion the owner requested can still complete without a new request. */
export function hasPendingDeletionRequest(user: Pick<User, 'account_deletion_requested_at'>) {
  if (!user.account_deletion_requested_at) return false;
  const requestedAt = Date.parse(user.account_deletion_requested_at);
  return !Number.isFinite(requestedAt) || Date.now() - requestedAt < DELETION_REQUEST_HOLD_MS;
}
