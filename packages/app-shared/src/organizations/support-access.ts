/**
 * Runtime-neutral support-access reason vocabulary shared by web, web-shared,
 * and mobile. The server emits these values in tRPC error causes; clients use
 * the same symbols to recognise an outage instead of an access decision.
 *
 * Runtime consumers can import it through the dependency-free leaf
 * `@kilocode/app-shared/support` to avoid loading the organization barrel.
 */

export const SUPPORT_GRANT_LOOKUP_FAILED_REASON = 'support_grant_lookup_failed';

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

export const SUPPORT_ACCESS_ACTION_CLASSES = ['support_read', 'support_write'] as const;

export type SupportAccessActionClass = (typeof SUPPORT_ACCESS_ACTION_CLASSES)[number];

function actionClassSqlList(actionClasses: readonly SupportAccessActionClass[]): string {
  return actionClasses.map(actionClass => `'${actionClass}'`).join(', ');
}

/** SQL list literal derived from the canonical action-class list. */
export const SUPPORT_ACCESS_ACTION_CLASS_SQL = actionClassSqlList(SUPPORT_ACCESS_ACTION_CLASSES);
