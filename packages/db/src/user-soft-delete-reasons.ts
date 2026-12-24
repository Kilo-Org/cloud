/**
 * Blocked-reason vocabulary for soft-deleted and deletion-in-progress users.
 *
 * Kept free of `drizzle-orm` so browser bundles can import it; the SQL
 * predicate lives in `./user-soft-delete`.
 */

export const SOFT_DELETED_BLOCK_REASON_PREFIX = 'soft-deleted at ';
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

/**
 * Canonical anonymized email format written when a user is soft-deleted.
 * Shared by soft deletion, historical backfill, maintenance notices, and
 * billing lifecycle checks so the tombstone address cannot drift.
 */
export const SOFT_DELETED_USER_EMAIL_PREFIX = 'deleted+';
export const SOFT_DELETED_USER_EMAIL_DOMAIN = 'deleted.invalid';
export const SOFT_DELETED_USER_EMAIL_SUFFIX = `@${SOFT_DELETED_USER_EMAIL_DOMAIN}`;
export const SOFT_DELETED_USER_EMAIL_LIKE_PATTERN = `%${SOFT_DELETED_USER_EMAIL_SUFFIX}`;

export function createSoftDeletedUserEmail(userId: string): string {
  return `${SOFT_DELETED_USER_EMAIL_PREFIX}${userId}${SOFT_DELETED_USER_EMAIL_SUFFIX}`;
}

export function isSoftDeletedUserEmail(email: string | null | undefined): boolean {
  return email?.endsWith(SOFT_DELETED_USER_EMAIL_SUFFIX) ?? false;
}
