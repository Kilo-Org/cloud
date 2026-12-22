import { STS_USER_DATA_EXPORT_DISPATCH } from '@kilocode/sts-contracts/service-names';

/**
 * The canonical user-data-export internal route contract: paths, UTS scopes, and the session/
 * organization requirements shared by the Export Worker, its UTS route mapper, the UTS scope
 * registry, and the web BFF client.
 */
export const USER_DATA_EXPORT_AUDIENCE = STS_USER_DATA_EXPORT_DISPATCH.audience;

export const USER_DATA_EXPORT_DISPATCH_SCOPE =
  `${USER_DATA_EXPORT_AUDIENCE}:exports.dispatch` as const;
export const USER_DATA_EXPORT_DOWNLOAD_SCOPE =
  `${USER_DATA_EXPORT_AUDIENCE}:exports.download` as const;

export const USER_DATA_EXPORT_UTS_ROUTES = {
  dispatch: {
    path: '/internal/exports/dispatch',
    scope: USER_DATA_EXPORT_DISPATCH_SCOPE,
    requiresSession: true,
    org: 'forbidden',
  },
  download: {
    path: '/internal/exports/download',
    scope: USER_DATA_EXPORT_DOWNLOAD_SCOPE,
    requiresSession: true,
    org: 'forbidden',
  },
} as const;

export type UserDataExportUtsRouteName = keyof typeof USER_DATA_EXPORT_UTS_ROUTES;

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

/**
 * SQL list literal derived from `USER_DATA_EXPORT_ACTIVE_STATUSES`, so Worker and web queries
 * cannot drift from the active-status predicate.
 */
export const USER_DATA_EXPORT_ACTIVE_STATUS_SQL = USER_DATA_EXPORT_ACTIVE_STATUSES.map(
  status => `'${status}'`
).join(', ');

/**
 * Digits in an emailed download code.
 *
 * The per-code attempt budget resets whenever a new code is issued, so it caps
 * the guess *rate*, not the total. The search space is therefore what bounds a
 * held session's odds over time, which is why this is wider than the 6 digits a
 * sign-in code uses: those are spent in one sitting, this one is not.
 */
export const USER_DATA_EXPORT_DOWNLOAD_CODE_LENGTH = 8;

/** The shape the server accepts for a download code: exactly eight digits. */
export const USER_DATA_EXPORT_DOWNLOAD_CODE_PATTERN = new RegExp(
  `^\\d{${USER_DATA_EXPORT_DOWNLOAD_CODE_LENGTH}}$`
);
