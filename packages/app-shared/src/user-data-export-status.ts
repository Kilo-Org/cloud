/**
 * Canonical user-data-export lifecycle statuses and derived active-status helpers.
 *
 * Kept dependency-free so the database schema, UTS contracts, Worker, and web
 * app all consume the same ordered status lists without pulling in app logic.
 */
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
