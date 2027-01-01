/**
 * Shared display types and lifecycle helpers for the typed `userExports` tRPC
 * router. The explicit status union keeps UI behavior easy to review.
 */

import {
  isActiveUserDataExportStatus,
  USER_DATA_EXPORT_DOWNLOAD_CODE_LENGTH,
  USER_DATA_EXPORT_DOWNLOAD_CODE_PATTERN,
  USER_DATA_EXPORT_STATUSES,
  type UserDataExportStatus,
} from '@kilocode/uts-contracts';

export const DOWNLOAD_CODE_LENGTH = USER_DATA_EXPORT_DOWNLOAD_CODE_LENGTH;
export const DOWNLOAD_CODE_PATTERN = USER_DATA_EXPORT_DOWNLOAD_CODE_PATTERN;
const DOWNLOAD_CODE_REUSE_MARGIN_MS = 30_000;

export type DownloadCodeChallenge = {
  exportId: string;
  challengeId: string;
  expiresAt: number;
};

export function canReuseDownloadCodeChallenge(
  challenge: DownloadCodeChallenge | null,
  exportId: string,
  now = Date.now()
): challenge is DownloadCodeChallenge {
  return (
    challenge?.exportId === exportId && challenge.expiresAt > now + DOWNLOAD_CODE_REUSE_MARGIN_MS
  );
}

export const USER_EXPORT_STATUSES = USER_DATA_EXPORT_STATUSES;

export type UserExportStatus = UserDataExportStatus;

/** Whose data an export holds, which is not necessarily who requested it. */
export type UserExportSubjectType = 'user' | 'organization';

/** User-safe fields returned by `userExports.list`. */
export type UserExport = {
  id: string;
  subjectType: UserExportSubjectType;
  /** Both null for a personal export. */
  organizationId: string | null;
  organizationName: string | null;
  status: UserExportStatus;
  /** Strict UTC ISO timestamps, normalized by the API. */
  requestedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  expiresAt: string | null;
  sizeBytes: number | null;
  rowCount: number | null;
  /** Redacted, user-safe failure detail. */
  failureMessage: string | null;
};

export type UserExportsList = {
  exports: UserExport[];
  nextCursor: string | null;
};

/** An organization the signed in person may export, from `exportableOrganizations`. */
export type ExportableOrganization = { id: string; name: string };

function belongsToSubject(
  record: Pick<UserExport, 'subjectType' | 'organizationId'>,
  organizationId: string | null
): boolean {
  return organizationId === null
    ? record.subjectType === 'user'
    : record.organizationId === organizationId;
}

/**
 * The export in flight for one subject, or undefined.
 *
 * Each button is governed by its own subject: a personal export generating must not
 * disable an organization's button, and vice versa, because the server tracks the two
 * separately and would accept the request.
 */
export function findActiveExport(
  records: readonly UserExport[] | null | undefined,
  organizationId: string | null
): UserExport | undefined {
  return records?.find(
    record => isActiveUserExportStatus(record.status) && belongsToSubject(record, organizationId)
  );
}

/** The most recent downloadable export for one subject, on the same basis. */
export function findReadyExport(
  records: readonly UserExport[] | null | undefined,
  organizationId: string | null,
  now: Date = new Date()
): UserExport | undefined {
  return records?.find(
    record => getDisplayStatus(record, now) === 'ready' && belongsToSubject(record, organizationId)
  );
}

/** Poll only while at least one visible export is still active. */
export const USER_EXPORTS_POLL_INTERVAL_MS = 5000;

/**
 * Statuses the UI renders. `finalizing` is an internal lifecycle step between
 * processing and ready; the UI presents it as "Processing".
 */
export type UserExportDisplayStatus = Exclude<UserDataExportStatus, 'finalizing'>;

export function isActiveUserExportStatus(status: UserExportStatus): boolean {
  return isActiveUserDataExportStatus(status);
}

export function hasActiveExports(records: readonly UserExport[] | null | undefined): boolean {
  return Boolean(records?.some(record => isActiveUserExportStatus(record.status)));
}

export function getRefetchInterval(data: UserExportsList | undefined): number | false {
  return hasActiveExports(data?.exports) ? USER_EXPORTS_POLL_INTERVAL_MS : false;
}

const MIN_EXPIRY_DELAY_MS = 1_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Delay until the earliest ready export expires, for scheduling a local UI
 * transition without refetching every loaded page. Returns null when no ready
 * export has a future expiry.
 */
export function getNextExpiryDelayMs(
  records: readonly Pick<UserExport, 'status' | 'expiresAt'>[] | null | undefined,
  now = Date.now()
): number | null {
  let nextExpiryMs: number | null = null;
  for (const record of records ?? []) {
    if (record.status !== 'ready' || record.expiresAt === null) continue;
    const expiresAtMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) continue;
    if (nextExpiryMs === null || expiresAtMs < nextExpiryMs) nextExpiryMs = expiresAtMs;
  }
  if (nextExpiryMs === null) return null;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_EXPIRY_DELAY_MS, nextExpiryMs - now));
}

function sameUserExport(left: UserExport, right: UserExport): boolean {
  return (
    left.id === right.id &&
    left.subjectType === right.subjectType &&
    left.organizationId === right.organizationId &&
    left.organizationName === right.organizationName &&
    left.status === right.status &&
    left.requestedAt === right.requestedAt &&
    left.startedAt === right.startedAt &&
    left.completedAt === right.completedAt &&
    left.expiresAt === right.expiresAt &&
    left.sizeBytes === right.sizeBytes &&
    left.rowCount === right.rowCount &&
    left.failureMessage === right.failureMessage
  );
}

/**
 * Reconcile the loaded infinite-query pages with the polled first page. The
 * server response replaces the first page's records and cursor (adding newly
 * created rows, dropping rows the server no longer returns, and updating
 * changed statuses) while preserving unchanged record references.
 *
 * When the first page's window changes (its ordered ids or next cursor differ),
 * cached later pages are dropped: their cursors point into the old window and
 * could otherwise hide rows pushed off the page or replay rows pulled onto it.
 * Otherwise later pages drop any records now present on the first page and keep
 * their records. The original pages array is returned when nothing changed.
 */
export function mergePolledExports(
  pages: UserExportsList[],
  polledPage: UserExportsList
): UserExportsList[] {
  const firstPage = pages[0];
  if (!firstPage) return pages;

  const previousById = new Map<string, UserExport>();
  for (const page of pages) {
    for (const record of page.exports) {
      previousById.set(record.id, record);
    }
  }

  const polledIds = new Set<string>();
  const reconciledFirstExports = polledPage.exports.map(polled => {
    polledIds.add(polled.id);
    const previous = previousById.get(polled.id);
    return previous && sameUserExport(previous, polled) ? previous : polled;
  });

  const windowChanged =
    firstPage.nextCursor !== polledPage.nextCursor ||
    firstPage.exports.length !== reconciledFirstExports.length ||
    reconciledFirstExports.some((record, index) => record.id !== firstPage.exports[index]?.id);

  if (windowChanged) {
    return [
      {
        ...firstPage,
        exports: reconciledFirstExports,
        nextCursor: polledPage.nextCursor,
      },
    ];
  }

  const firstPageChanged = reconciledFirstExports.some(
    (record, index) => record !== firstPage.exports[index]
  );

  let laterPagesChanged = false;
  const mergedLaterPages = pages.slice(1).map(page => {
    const filteredExports = page.exports.filter(record => !polledIds.has(record.id));
    if (filteredExports.length === page.exports.length) return page;
    laterPagesChanged = true;
    return { ...page, exports: filteredExports };
  });

  if (!firstPageChanged && !laterPagesChanged) return pages;

  const mergedFirstPage = firstPageChanged
    ? { ...firstPage, exports: reconciledFirstExports }
    : firstPage;
  return [mergedFirstPage, ...mergedLaterPages];
}

/**
 * Derive what the user sees. A ready export past its download deadline is shown
 * as expired even when cleanup has not yet updated the stored status.
 */
export function getDisplayStatus(
  record: Pick<UserExport, 'status' | 'expiresAt'>,
  now: Date = new Date()
): UserExportDisplayStatus {
  if (record.status === 'ready' && record.expiresAt !== null) {
    const expiresAtMs = Date.parse(record.expiresAt);
    if (!Number.isNaN(expiresAtMs) && expiresAtMs <= now.getTime()) {
      return 'expired';
    }
  }
  if (record.status === 'finalizing') {
    return 'processing';
  }
  return record.status;
}

export const USER_EXPORT_STATUS_COPY: Record<
  UserExportDisplayStatus,
  { label: string; description: string }
> = {
  queued: {
    label: 'Queued',
    description: 'Your export is waiting to start.',
  },
  processing: {
    label: 'Processing',
    description: "You can leave this page. We'll email you when it's ready.",
  },
  ready: {
    label: 'Ready',
    description: 'Your export is ready to download.',
  },
  failed: {
    label: 'Failed',
    description: 'The export could not be completed. Request another export when available.',
  },
  expired: {
    label: 'Expired',
    description: 'This export has expired. Request another export when available.',
  },
};
