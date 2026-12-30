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

export type ExportsPollReconciliation = {
  /** Fresh records found beyond page 1 for tracked active exports. */
  records: readonly UserExport[];
  /** Tracked active exports no longer visible in the scanned list. */
  missingIds: readonly string[];
};

export type PolledActiveExports = {
  page: UserExportsList;
  reconciliation: ExportsPollReconciliation;
};

/** Cap on later pages visited per poll so long histories do not cause full scans. */
export const MAX_ACTIVE_EXPORT_SCAN_PAGES = 5;

/**
 * A cached poll result may be applied only when it is newer than the list data
 * already on screen, so stale cached reconciliation cannot overwrite a fresh
 * refetch after the poller remounts.
 */
export function isFreshPolledExports(
  polledDataUpdatedAt: number,
  initialDataUpdatedAt: number
): boolean {
  return polledDataUpdatedAt > initialDataUpdatedAt;
}

/**
 * Poll page 1 and reconcile tracked active exports that fell off it.
 *
 * `activeExportIds` is deduplicated and snapshotted before the page-1 request
 * is awaited, so an export created while that request is in flight cannot be
 * mistaken for one that disappeared. Later pages are scanned for the remaining
 * ids, bounded to `maxScanPages` pages; if the cap or a repeated cursor stops
 * the scan early, unvisited ids are treated as unknown rather than missing so
 * cached records are never deleted from pages we never inspected.
 */
export async function pollActiveExports(
  activeExportIds: readonly string[],
  fetchPage: (cursor: string | null) => Promise<UserExportsList>,
  maxScanPages = MAX_ACTIVE_EXPORT_SCAN_PAGES
): Promise<PolledActiveExports> {
  const missingIds = new Set(activeExportIds);
  const page = await fetchPage(null);
  for (const record of page.exports) missingIds.delete(record.id);
  const records: UserExport[] = [];
  const visitedCursors = new Set<string>();
  let cursor = page.nextCursor;
  let pagesScanned = 0;
  while (missingIds.size > 0 && cursor) {
    if (pagesScanned >= maxScanPages || visitedCursors.has(cursor)) {
      // The scan ended before inspecting the remaining pages; do not report
      // unvisited ids as missing.
      missingIds.clear();
      break;
    }
    visitedCursors.add(cursor);
    const nextPage = await fetchPage(cursor);
    pagesScanned += 1;
    for (const record of nextPage.exports) {
      if (missingIds.delete(record.id)) records.push(record);
    }
    cursor = nextPage.nextCursor;
  }
  return { page, reconciliation: { records, missingIds: [...missingIds] } };
}

/**
 * Fold a freshly polled page 1 into the loaded infinite-query pages.
 *
 * Existing records are updated in place wherever they are loaded, new records
 * from page 1 are prepended to the first page, and loaded pages 1..N (including
 * their cursors) are preserved so history already on screen is never dropped or
 * duplicated. Reconciliation records update matches without being prepended,
 * while missing active ids are removed once they are no longer visible.
 */
export function mergePolledExportsPage(
  pages: UserExportsList[] | undefined,
  polledPage: UserExportsList,
  reconciliation?: ExportsPollReconciliation
): UserExportsList[] {
  if (!pages || pages.length === 0) {
    return [polledPage];
  }

  const missingIds = new Set(reconciliation?.missingIds ?? []);
  const records = [...polledPage.exports, ...(reconciliation?.records ?? [])];
  if (records.length === 0 && missingIds.size === 0) {
    return pages;
  }

  const polledById = new Map(records.map(record => [record.id, record]));
  const matchedIds = new Set<string>();
  let changed = false;

  const mergedPages = pages.map(page => {
    const exports: UserExport[] = [];
    let pageChanged = false;
    for (const record of page.exports) {
      if (missingIds.has(record.id)) {
        pageChanged = true;
        changed = true;
        continue;
      }
      const polled = polledById.get(record.id);
      if (!polled) {
        exports.push(record);
        continue;
      }
      matchedIds.add(record.id);
      if (polled !== record) {
        pageChanged = true;
        changed = true;
      }
      exports.push(polled);
    }
    return pageChanged ? { ...page, exports } : page;
  });

  const newRecords = polledPage.exports.filter(
    record => !matchedIds.has(record.id) && !missingIds.has(record.id)
  );
  if (newRecords.length > 0) {
    mergedPages[0] = {
      ...mergedPages[0],
      exports: [...newRecords, ...mergedPages[0].exports],
    };
    changed = true;
  }

  return changed ? mergedPages : pages;
}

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
