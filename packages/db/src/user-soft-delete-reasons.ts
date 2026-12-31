/**
 * Blocked-reason vocabulary for soft-deleted and deletion-in-progress users.
 *
 * Kept free of `drizzle-orm` so browser bundles can import it; the SQL
 * predicate lives in `./user-soft-delete`.
 */

/**
 * Sentinel value written in place of a deleted user's id in retained audit and
 * attribution rows. Shared by account anonymization and the auth audit writer so
 * both always agree on the persisted value.
 */
export const ANONYMIZED_DELETED_USER_ID = 'deleted-user';

export const SOFT_DELETED_EMAIL_PREFIX = 'deleted+';
export const SOFT_DELETED_EMAIL_SUFFIX = '@deleted.invalid';

export function createSoftDeletedEmail(userId: string): string {
  return `${SOFT_DELETED_EMAIL_PREFIX}${userId}${SOFT_DELETED_EMAIL_SUFFIX}`;
}

export const SOFT_DELETED_BLOCK_REASON_PREFIX = 'soft-deleted at ';
/** Reserved reason recorded when a service account is soft-deleted. */
export const SERVICE_ACCOUNT_DELETED_REASON = 'service-account-deleted';

export const DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX = 'deletion-in-progress at ';
export const RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX = 'retired-internal-bot at ';

/**
 * The ordered set of reasons that mean a user is gone or being deleted. Both the
 * in-memory predicate below and the SQL predicate in `./user-soft-delete` read this
 * list, so a new blocked-reason prefix is added here once and both paths follow.
 */
export const GONE_OR_DELETING_BLOCK_REASON_PREFIXES = [
  SOFT_DELETED_BLOCK_REASON_PREFIX,
  DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX,
] as const;

export function createSoftDeletedBlockedReason(at = new Date()): string {
  return `${SOFT_DELETED_BLOCK_REASON_PREFIX}${at.toISOString()}`;
}

export function isSoftDeletedBlockedReason(reason: string | null): boolean {
  return reason?.startsWith(SOFT_DELETED_BLOCK_REASON_PREFIX) ?? false;
}

export function createDeletionInProgressBlockedReason(at = new Date()): string {
  return `${DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX}${at.toISOString()}`;
}

export function isDeletionInProgressBlockedReason(reason: string | null): boolean {
  return reason?.startsWith(DELETION_IN_PROGRESS_BLOCK_REASON_PREFIX) ?? false;
}

export function createRetiredInternalBotBlockedReason(reason?: string, at = new Date()): string {
  const trimmed = reason?.trim();
  return trimmed
    ? `${RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX}${at.toISOString()}: ${trimmed}`
    : `${RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX}${at.toISOString()}`;
}

export function isRetiredInternalBotBlockedReason(reason: string | null): boolean {
  return reason?.startsWith(RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX) ?? false;
}

export function isGoneOrDeletingBlockedReason(reason: string | null): boolean {
  return GONE_OR_DELETING_BLOCK_REASON_PREFIXES.some(prefix => reason?.startsWith(prefix) ?? false);
}
