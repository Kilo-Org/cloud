/**
 * Account columns or projections that can mark an account unavailable. Callers pass either a
 * snake_case database row or a camelCase projection, and each shape requires both blocked
 * columns so a projection that selects only one column cannot compile and read as unblocked.
 */
export type AccountBlockFields =
  | { blocked_at: string | Date | null; blocked_reason: string | null }
  | { blockedAt: string | Date | null; blockedReason: string | null };

/** Account availability: a block recorded in either column makes the account blocked. */
export function isBlockedAccount(account: AccountBlockFields): boolean {
  const blockedAt = 'blocked_at' in account ? account.blocked_at : account.blockedAt;
  const blockedReason =
    'blocked_reason' in account ? account.blocked_reason : account.blockedReason;
  return Boolean(blockedAt || blockedReason);
}
