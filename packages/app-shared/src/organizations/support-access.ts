/**
 * Runtime-neutral support-access reason vocabulary shared by web, web-shared,
 * and mobile. The server emits these values in tRPC error causes; clients use
 * the same symbols to recognise an outage instead of an access decision.
 *
 * Runtime consumers can import it through the dependency-free leaf
 * `@kilocode/app-shared/support` to avoid loading the organization barrel.
 */

export const SUPPORT_GRANT_LOOKUP_FAILED_REASON = 'support_grant_lookup_failed';

/** Canonical support-grant action classes shared by API, types, and database checks. */
export const SUPPORT_ACTION_CLASSES = ['support_read', 'support_write'] as const;

export type SupportActionClass = (typeof SUPPORT_ACTION_CLASSES)[number];

/** SQL list literal derived from the canonical action-class list. */
export const SUPPORT_ACTION_CLASS_SQL = SUPPORT_ACTION_CLASSES.map(value => `'${value}'`).join(
  ', '
);

export const SUPPORT_ACCESS_REASONS = [
  'support_grant_required',
  'support_grant_expired',
  'support_grant_revoked',
  'support_access_not_allowlisted',
  'support_access_action_class',
  SUPPORT_GRANT_LOOKUP_FAILED_REASON,
] as const;

export type SupportAccessReason = (typeof SUPPORT_ACCESS_REASONS)[number];

export function isSupportAccessReason(value: unknown): value is SupportAccessReason {
  return typeof value === 'string' && (SUPPORT_ACCESS_REASONS as readonly string[]).includes(value);
}
