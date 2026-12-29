import { parseTimestamp } from '@kilocode/app-shared/utils';
import { z } from 'zod';

import { KNOWN_AUDIT_ACTIONS, type OrgAuditLogAction } from './audit-log-action-label';

export const AUDIT_LOG_SEARCH_DEBOUNCE_MS = 300;

export type OrgAuditLogFilters = {
  fuzzySearch?: string;
  action?: readonly OrgAuditLogAction[];
  actorEmail?: string;
  startTime?: string;
  endTime?: string;
};

type OrgAuditLogFilterInput = {
  fuzzySearch?: string;
  action?: OrgAuditLogAction[];
  actorEmail?: string;
  startTime?: string;
  endTime?: string;
};

const KNOWN_ACTION_SET: ReadonlySet<string> = new Set(KNOWN_AUDIT_ACTIONS);
const actorEmailSchema = z.string().email();
const timestampSchema = z.string().datetime();

function isKnownAuditAction(action: string): action is OrgAuditLogAction {
  return KNOWN_ACTION_SET.has(action);
}

export function normalizeAuditLogSearch(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? undefined : trimmed;
}

export function isValidAuditActorEmail(value: string): boolean {
  return actorEmailSchema.safeParse(value.trim()).success;
}

export function normalizeAuditLogActorEmail(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '' || !actorEmailSchema.safeParse(trimmed).success) {
    return undefined;
  }
  return trimmed;
}

export function normalizeAuditLogTimestamp(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  if (trimmed === '' || !timestampSchema.safeParse(trimmed).success) {
    return undefined;
  }
  return trimmed;
}

export function normalizeAuditLogActions(
  actions: readonly string[] | undefined
): OrgAuditLogAction[] | undefined {
  if (actions === undefined) {
    return undefined;
  }
  const unique = new Set<OrgAuditLogAction>();
  for (const action of actions) {
    if (isKnownAuditAction(action)) {
      unique.add(action);
    }
  }
  if (unique.size === 0) {
    return undefined;
  }
  return [...unique].sort();
}

/**
 * Local midnight of `date`, written as an ISO-8601 instant. The server compares
 * `created_at` against these bounds, so the day is the device's own rather than
 * UTC's.
 */
export function startOfLocalDayIso(date: Date): string | undefined {
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).toISOString();
}

/** The last millisecond of `date`'s local day, written as an ISO-8601 instant. */
export function endOfLocalDayIso(date: Date): string | undefined {
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    23,
    59,
    59,
    999
  ).toISOString();
}

export function isInvalidAuditDateRange(startTime?: string, endTime?: string): boolean {
  if (startTime === undefined || endTime === undefined) {
    return false;
  }
  const start = parseTimestamp(startTime).getTime();
  const end = parseTimestamp(endTime).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return false;
  }
  return start > end;
}

/** The validated wire fragment the audit log procedure accepts. */
export function toAuditLogListFilterInput(filters: OrgAuditLogFilters): OrgAuditLogFilterInput {
  const input: OrgAuditLogFilterInput = {};
  const fuzzySearch = normalizeAuditLogSearch(filters.fuzzySearch);
  if (fuzzySearch !== undefined) {
    input.fuzzySearch = fuzzySearch;
  }
  const action = normalizeAuditLogActions(filters.action);
  if (action !== undefined) {
    input.action = action;
  }
  const actorEmail = normalizeAuditLogActorEmail(filters.actorEmail);
  if (actorEmail !== undefined) {
    input.actorEmail = actorEmail;
  }
  const startTime = normalizeAuditLogTimestamp(filters.startTime);
  const endTime = normalizeAuditLogTimestamp(filters.endTime);
  if (!isInvalidAuditDateRange(startTime, endTime)) {
    if (startTime !== undefined) {
      input.startTime = startTime;
    }
    if (endTime !== undefined) {
      input.endTime = endTime;
    }
  }
  return input;
}

/** The sheet's active filter count, excluding the always-visible search. */
export function countActiveAuditLogFilters(filters: OrgAuditLogFilters): number {
  let count = 0;
  if ((filters.action?.length ?? 0) > 0) {
    count += 1;
  }
  if (normalizeAuditLogActorEmail(filters.actorEmail) !== undefined) {
    count += 1;
  }
  if (normalizeAuditLogTimestamp(filters.startTime) !== undefined) {
    count += 1;
  }
  if (normalizeAuditLogTimestamp(filters.endTime) !== undefined) {
    count += 1;
  }
  return count;
}

export function hasActiveAuditLogFilters(filters: OrgAuditLogFilters): boolean {
  return Object.keys(toAuditLogListFilterInput(filters)).length > 0;
}
