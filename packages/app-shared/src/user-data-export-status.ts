/**
 * Canonical user-data-export lifecycle statuses and derived active-status helpers.
 *
 * Kept free of external dependencies so the database schema, UTS contracts,
 * Worker, and web app all consume the same ordered status lists without pulling
 * in app logic.
 */
import { timestampMs } from './timestamps';

export const USER_DATA_EXPORT_STATUSES = [
  'queued',
  'processing',
  'finalizing',
  'ready',
  'failed',
  'expired',
] as const;

export type UserDataExportStatus = (typeof USER_DATA_EXPORT_STATUSES)[number];

export const USER_DATA_EXPORT_ACTIVE_STATUSES = [
  'queued',
  'processing',
  'finalizing',
] as const satisfies readonly UserDataExportStatus[];

export type UserDataExportActiveStatus = (typeof USER_DATA_EXPORT_ACTIVE_STATUSES)[number];

export function isActiveUserDataExportStatus(
  status: UserDataExportStatus
): status is UserDataExportActiveStatus {
  return USER_DATA_EXPORT_ACTIVE_STATUSES.some(active => active === status);
}

export type UserDataExportLeasedStatus = Exclude<UserDataExportActiveStatus, 'queued'>;

/**
 * Active statuses that hold a worker lease, derived by excluding dispatch-pending `queued`
 * exports from `USER_DATA_EXPORT_ACTIVE_STATUSES`.
 */
export const USER_DATA_EXPORT_LEASED_STATUSES = USER_DATA_EXPORT_ACTIVE_STATUSES.filter(
  (status): status is UserDataExportLeasedStatus => status !== 'queued'
);

export function isLeasedUserDataExportStatus(
  status: UserDataExportStatus
): status is UserDataExportLeasedStatus {
  return USER_DATA_EXPORT_LEASED_STATUSES.some(leased => leased === status);
}

function statusSqlList(statuses: readonly UserDataExportStatus[]): string {
  return statuses.map(status => `'${status}'`).join(', ');
}

/** SQL list literal derived from the ordered canonical status list. */
export const USER_DATA_EXPORT_STATUS_SQL = statusSqlList(USER_DATA_EXPORT_STATUSES);

/**
 * SQL list literal derived from `USER_DATA_EXPORT_ACTIVE_STATUSES`, so Worker and web queries
 * cannot drift from the active-status predicate.
 */
export const USER_DATA_EXPORT_ACTIVE_STATUS_SQL = statusSqlList(USER_DATA_EXPORT_ACTIVE_STATUSES);

/**
 * SQL list literal derived from `USER_DATA_EXPORT_LEASED_STATUSES`, so leased-status predicates
 * in Worker queries, admin health checks, and partial indexes stay identical.
 */
export const USER_DATA_EXPORT_LEASED_STATUS_SQL = statusSqlList(USER_DATA_EXPORT_LEASED_STATUSES);

/**
 * Statuses the UI renders. `finalizing` is an internal lifecycle step between
 * processing and ready; the UI presents it as "Processing".
 */
export type UserDataExportDisplayStatus = Exclude<UserDataExportStatus, 'finalizing'>;

/**
 * Derive what the user sees. A ready export past its download deadline is shown
 * as expired even when cleanup has not yet updated the stored status.
 */
export function getUserDataExportDisplayStatus(
  record: { status: UserDataExportStatus; expiresAt: string | null },
  now: Date = new Date()
): UserDataExportDisplayStatus {
  if (record.status === 'ready' && record.expiresAt !== null) {
    const expiresAtMs = timestampMs(record.expiresAt);
    if (expiresAtMs !== null && expiresAtMs <= now.getTime()) {
      return 'expired';
    }
  }
  if (record.status === 'finalizing') {
    return 'processing';
  }
  return record.status;
}
