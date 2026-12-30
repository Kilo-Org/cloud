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

/** User-safe status fields refreshed by `userExports.statuses`. */
export type UserExportStatusUpdate = Pick<
  UserExport,
  | 'id'
  | 'status'
  | 'startedAt'
  | 'completedAt'
  | 'expiresAt'
  | 'sizeBytes'
  | 'rowCount'
  | 'failureMessage'
>;

export type UserExportStatuses = {
  exports: UserExportStatusUpdate[];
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

/** Maximum number of export ids accepted by one status poll. */
export const USER_EXPORTS_STATUS_BATCH_LIMIT = 100;

const MAX_TIMEOUT_MS = 2_147_483_647;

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
 * True when the visible active exports exceed what one status poll can cover, in
 * which case the UI also refreshes the list so the uncapped rows are not stuck.
 */
export function hasActiveExportsOverStatusBatchLimit(
  records: readonly Pick<UserExport, 'id' | 'status'>[] | null | undefined
): boolean {
  if (!records) return false;
  const seen = new Set<string>();
  for (const record of records) {
    if (!isActiveUserExportStatus(record.status)) continue;
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    if (seen.size > USER_EXPORTS_STATUS_BATCH_LIMIT) return true;
  }
  return false;
}

/**
 * Deduplicated ids of active exports to poll, capped at the batch limit so a long
 * history cannot turn one status poll into an unbounded lookup.
 */
export function getActiveExportIds(
  records: readonly Pick<UserExport, 'id' | 'status'>[] | null | undefined
): string[] {
  if (!records) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const record of records) {
    if (!isActiveUserExportStatus(record.status)) continue;
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    ids.push(record.id);
    if (ids.length >= USER_EXPORTS_STATUS_BATCH_LIMIT) break;
  }
  return ids;
}

/**
 * Delay until the next ready export expires, for a bounded local timer that flips
 * display status without refetching the history pages.
 */
export function getNextReadyExpiryDelayMs(
  records: readonly Pick<UserExport, 'status' | 'expiresAt'>[] | null | undefined,
  now = Date.now()
): number | null {
  if (!records) return null;
  let nextExpiry: number | null = null;
  for (const record of records) {
    if (record.status !== 'ready' || record.expiresAt === null) continue;
    const expiresAt = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
    if (nextExpiry === null || expiresAt < nextExpiry) nextExpiry = expiresAt;
  }
  if (nextExpiry === null) return null;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1, nextExpiry - now));
}

const STATUS_UPDATE_FIELDS = [
  'status',
  'startedAt',
  'completedAt',
  'expiresAt',
  'sizeBytes',
  'rowCount',
  'failureMessage',
] as const;

/**
 * Merge live status updates into already-loaded records, preserving order and
 * returning the same array reference when nothing changed so cache writes can be
 * skipped.
 */
export function mergeExportStatusUpdates(
  records: readonly UserExport[],
  updates: readonly UserExportStatusUpdate[]
): UserExport[] {
  if (updates.length === 0) return records as UserExport[];
  const updatesById = new Map(updates.map(update => [update.id, update]));
  let changed = false;
  const next = records.map(record => {
    const update = updatesById.get(record.id);
    if (!update) return record;
    if (STATUS_UPDATE_FIELDS.every(field => record[field] === update[field])) {
      return record;
    }
    changed = true;
    return {
      ...record,
      status: update.status,
      startedAt: update.startedAt,
      completedAt: update.completedAt,
      expiresAt: update.expiresAt,
      sizeBytes: update.sizeBytes,
      rowCount: update.rowCount,
      failureMessage: update.failureMessage,
    };
  });
  return changed ? next : (records as UserExport[]);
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
