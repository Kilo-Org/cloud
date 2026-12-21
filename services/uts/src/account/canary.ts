import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { jsonResponse } from '../responses';

/**
 * The single-account import canary. Web pins its trigger to one app user id with
 * `UTS_ACCOUNT_IMPORT_CANARY_ID`; UTS pins the production snapshot import and the `app_user_id`
 * account check (`POST /internal/accounts/check`) with the same id, so a valid token and body for
 * another account still gets nothing. Bulk and mirror imports and the email lookup and
 * reservation routes (`/internal/accounts/email-exists`, `/internal/accounts/email-reserved`) do
 * not consult the canary. Only production is pinned; outside production every id is admitted.
 */
export type AccountCanary = {
  environment: UtsEnvironment;
  /** The configured app user id; null when the deployment sets none, refusing everyone there. */
  appUserId: string | null;
};

/** Whether `appUserId` is the canary account; outside production every id is admitted. */
export function accountCanaryAdmits(canary: AccountCanary, appUserId: string): boolean {
  return (
    canary.environment !== 'production' ||
    (canary.appUserId !== null && canary.appUserId === appUserId)
  );
}

/** The typed refusal for an id outside the canary; it never names the id or the canary. */
export function accountCanaryRefused(): Response {
  return jsonResponse({ error: 'account_not_allowed' }, 403);
}

/** One refusal log line: the route's scope, never the app user id. */
export function logAccountCanaryRefused(scope: string): void {
  console.warn(JSON.stringify({ event: 'uts.account_canary.refused', scope }));
}
