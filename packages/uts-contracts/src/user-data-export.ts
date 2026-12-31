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

export {
  isActiveUserDataExportStatus,
  isLeasedUserDataExportStatus,
  USER_DATA_EXPORT_ACTIVE_STATUS_SQL,
  USER_DATA_EXPORT_ACTIVE_STATUSES,
  USER_DATA_EXPORT_LEASED_STATUS_SQL,
  USER_DATA_EXPORT_LEASED_STATUSES,
  USER_DATA_EXPORT_STATUS_SQL,
  USER_DATA_EXPORT_STATUSES,
  getUserDataExportDisplayStatus,
  type UserDataExportActiveStatus,
  type UserDataExportDisplayStatus,
  type UserDataExportLeasedStatus,
  type UserDataExportStatus,
} from './user-data-export-status';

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

/** Admin data-export email delivery statuses, shared by clients and server validation. */
export const USER_DATA_EXPORT_EMAIL_STATUSES = ['pending', 'sending', 'sent', 'failed'] as const;
export type UserDataExportEmailStatus = (typeof USER_DATA_EXPORT_EMAIL_STATUSES)[number];
export const USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS = 4;

/** Maximum worker lease attempts before a stale export is failed instead of requeued. */
export const USER_DATA_EXPORT_MAX_LEASE_ATTEMPTS = 5;

/** Admin data-export health filters, shared by URL parsing and server validation. */
export const USER_DATA_EXPORT_HEALTH_FILTERS = [
  'needs_attention',
  'active',
  'terminal',
  'all',
] as const;
export type UserDataExportHealthFilter = (typeof USER_DATA_EXPORT_HEALTH_FILTERS)[number];

export const USER_DATA_EXPORT_DEFAULT_HEALTH_FILTER: UserDataExportHealthFilter = 'needs_attention';

/** Bounds on admin data-export list/search queries. */
export const USER_DATA_EXPORT_MAX_SEARCH_LENGTH = 320;
export const USER_DATA_EXPORT_MAX_PAGE = 400;

/** Canonical R2 object-key layout for user-data-export archives. */
export const USER_DATA_EXPORT_OBJECT_KEY_PREFIX = 'exports/';
export const USER_DATA_EXPORT_ARCHIVE_FILENAME = 'kilo-data-export.jsonl.gz';
export const USER_DATA_EXPORT_ARCHIVE_CONTENT_TYPE = 'application/gzip';
export const USER_DATA_EXPORT_ARCHIVE_CONTENT_DISPOSITION =
  `attachment; filename="${USER_DATA_EXPORT_ARCHIVE_FILENAME}"` as const;

export function userDataExportObjectKey(exportId: string): string {
  return `${USER_DATA_EXPORT_OBJECT_KEY_PREFIX}${exportId}/${USER_DATA_EXPORT_ARCHIVE_FILENAME}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const userDataExportObjectKeyPattern = new RegExp(
  `^${escapeRegExp(USER_DATA_EXPORT_OBJECT_KEY_PREFIX)}([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/${escapeRegExp(USER_DATA_EXPORT_ARCHIVE_FILENAME)}$`,
  'i'
);

/** Extracts the export id from a canonical archive key; undefined for any other key shape. */
export function exportIdFromUserDataExportObjectKey(value: string): string | undefined {
  return userDataExportObjectKeyPattern.exec(value)?.[1];
}
