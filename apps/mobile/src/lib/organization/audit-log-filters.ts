/* eslint-disable max-lines -- the filter state, draft validation and query-input rules stay one cohesive module */
import { timestampMs } from '@kilocode/app-shared/utils';
import { type inferRouterInputs, type MobileRouter } from '@kilocode/trpc/mobile';
import { type TFunction } from 'i18next';
import { z } from 'zod';

import {
  AUDIT_FILTER_ACTIONS,
  auditActionLabel,
  type AuditFilterAction,
} from '@/components/organization/audit-log-action-label';

type RouterInputs = inferRouterInputs<MobileRouter>;
type AuditLogListInput = RouterInputs['organizations']['auditLogs']['list'];

export type AuditLogTimePreset = '24h' | '7d' | '30d';
export type AuditLogTimeRange = 'all' | AuditLogTimePreset | 'custom';

export type AuditLogFilters = Readonly<{
  action: readonly AuditFilterAction[];
  actorEmail: string;
  fuzzySearch: string;
  timeRange: AuditLogTimeRange;
  startTime: string | undefined;
  endTime: string | undefined;
}>;

export type AuditLogFilterDraft = Readonly<{
  action: readonly AuditFilterAction[];
  actorEmail: string;
  timeRange: AuditLogTimeRange;
  customStartDate: Date | undefined;
  customEndDate: Date | undefined;
}>;

type AuditLogFilterError = 'actorEmail' | 'timeRange';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PRESET_MS = {
  '24h': DAY_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
} as const satisfies Record<AuditLogTimePreset, number>;

const EMAIL_SCHEMA = z.string().email();

export const EMPTY_AUDIT_LOG_FILTERS: AuditLogFilters = {
  action: [],
  actorEmail: '',
  fuzzySearch: '',
  timeRange: 'all',
  startTime: undefined,
  endTime: undefined,
};

/** Rolling presets keep `endTime` open so pull-to-refresh sees new events. */
export const AUDIT_LOG_TIME_PRESETS = [
  { preset: '24h', labelKey: 'organization.auditLog.filters.time24h' },
  { preset: '7d', labelKey: 'organization.auditLog.filters.time7d' },
  { preset: '30d', labelKey: 'organization.auditLog.filters.time30d' },
] as const satisfies readonly { preset: AuditLogTimePreset; labelKey: string }[];

type ActiveAuditLogFilter =
  | Readonly<{ kind: 'action'; action: AuditFilterAction }>
  | Readonly<{ kind: 'actorEmail'; actorEmail: string }>
  | Readonly<{ kind: 'timeRange'; timeRange: AuditLogTimeRange }>;

function isFilterAction(value: string): value is AuditFilterAction {
  return (AUDIT_FILTER_ACTIONS as readonly string[]).includes(value);
}

/** Non-empty trimmed email, or empty when the filter is not set. */
export function isValidActorEmail(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === '' || EMAIL_SCHEMA.safeParse(trimmed).success;
}

/** Start-of-day ISO timestamp in the device's local timezone. */
export function startOfLocalDayIso(date: Date): string {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0).toISOString();
}

/** End-of-day ISO timestamp in the device's local timezone. */
export function endOfLocalDayIso(date: Date): string {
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

function isValidAuditLogTimeRange(
  startTime: string | undefined,
  endTime: string | undefined
): boolean {
  if (startTime === undefined || endTime === undefined) {
    return true;
  }
  const start = timestampMs(startTime);
  const end = timestampMs(endTime);
  if (start === null || end === null) {
    return false;
  }
  return start <= end;
}

export function normalizeAuditLogFilters(filters: Partial<AuditLogFilters>): AuditLogFilters {
  const action = [...new Set((filters.action ?? []).filter(item => isFilterAction(item)))].sort();
  const actorEmail = (filters.actorEmail ?? '').trim();
  const fuzzySearch = (filters.fuzzySearch ?? '').trim();
  const timeRange = filters.timeRange ?? 'all';
  if (timeRange === 'all') {
    return { action, actorEmail, fuzzySearch, timeRange, startTime: undefined, endTime: undefined };
  }
  if (timeRange === 'custom') {
    return {
      action,
      actorEmail,
      fuzzySearch,
      timeRange,
      startTime: filters.startTime,
      endTime: filters.endTime,
    };
  }
  return {
    action,
    actorEmail,
    fuzzySearch,
    timeRange,
    startTime: filters.startTime,
    endTime: undefined,
  };
}

function presetStartTime(preset: AuditLogTimePreset, now: Date): string {
  return new Date(now.getTime() - PRESET_MS[preset]).toISOString();
}

export function filtersToDraft(filters: AuditLogFilters): AuditLogFilterDraft {
  const normalized = normalizeAuditLogFilters(filters);
  return {
    action: normalized.action,
    actorEmail: normalized.actorEmail,
    timeRange: normalized.timeRange,
    customStartDate:
      normalized.timeRange === 'custom' && normalized.startTime !== undefined
        ? new Date(normalized.startTime)
        : undefined,
    customEndDate:
      normalized.timeRange === 'custom' && normalized.endTime !== undefined
        ? new Date(normalized.endTime)
        : undefined,
  };
}

export function draftToFilters(
  draft: AuditLogFilterDraft,
  fuzzySearch = '',
  now: Date = new Date()
): AuditLogFilters {
  const action = [...new Set(draft.action.filter(isFilterAction))].sort();
  const actorEmail = draft.actorEmail.trim();
  if (draft.timeRange === 'all') {
    return {
      action,
      actorEmail,
      fuzzySearch: fuzzySearch.trim(),
      timeRange: 'all',
      startTime: undefined,
      endTime: undefined,
    };
  }
  if (draft.timeRange === 'custom') {
    return {
      action,
      actorEmail,
      fuzzySearch: fuzzySearch.trim(),
      timeRange: 'custom',
      startTime:
        draft.customStartDate === undefined ? undefined : startOfLocalDayIso(draft.customStartDate),
      endTime:
        draft.customEndDate === undefined ? undefined : endOfLocalDayIso(draft.customEndDate),
    };
  }
  return {
    action,
    actorEmail,
    fuzzySearch: fuzzySearch.trim(),
    timeRange: draft.timeRange,
    startTime: presetStartTime(draft.timeRange, now),
    endTime: undefined,
  };
}

export function auditLogFilterDraftError(draft: AuditLogFilterDraft): AuditLogFilterError | null {
  if (!isValidActorEmail(draft.actorEmail)) {
    return 'actorEmail';
  }
  if (draft.timeRange === 'custom') {
    const startTime =
      draft.customStartDate === undefined ? undefined : startOfLocalDayIso(draft.customStartDate);
    const endTime =
      draft.customEndDate === undefined ? undefined : endOfLocalDayIso(draft.customEndDate);
    if (!isValidAuditLogTimeRange(startTime, endTime)) {
      return 'timeRange';
    }
  }
  return null;
}

/**
 * The tRPC input fragment for the active filters. Empty values are omitted and
 * a malformed actor email is never forwarded to the procedure.
 */
export function auditLogFiltersToInput(
  filters: AuditLogFilters
): Omit<AuditLogListInput, 'organizationId' | 'before' | 'after'> {
  const normalized = normalizeAuditLogFilters(filters);
  const input: Omit<AuditLogListInput, 'organizationId' | 'before' | 'after'> = {};
  if (normalized.action.length > 0) {
    input.action = [...normalized.action];
  }
  if (normalized.actorEmail !== '' && isValidActorEmail(normalized.actorEmail)) {
    input.actorEmail = normalized.actorEmail;
  }
  if (normalized.fuzzySearch !== '') {
    input.fuzzySearch = normalized.fuzzySearch;
  }
  if (normalized.startTime !== undefined) {
    input.startTime = normalized.startTime;
  }
  if (
    normalized.endTime !== undefined &&
    isValidAuditLogTimeRange(normalized.startTime, normalized.endTime)
  ) {
    input.endTime = normalized.endTime;
  }
  return input;
}

function hasActiveTimeRange(filters: AuditLogFilters): boolean {
  if (filters.timeRange === 'all') {
    return false;
  }
  if (filters.timeRange === 'custom') {
    return filters.startTime !== undefined || filters.endTime !== undefined;
  }
  return true;
}

export function hasActiveAuditLogFilters(filters: AuditLogFilters): boolean {
  const normalized = normalizeAuditLogFilters(filters);
  return (
    normalized.action.length > 0 ||
    normalized.actorEmail !== '' ||
    normalized.fuzzySearch !== '' ||
    hasActiveTimeRange(normalized)
  );
}

/** Count of the sheet-controlled filters, excluding the search field. */
export function activeAuditLogFilterCount(filters: AuditLogFilters): number {
  const normalized = normalizeAuditLogFilters(filters);
  return (
    normalized.action.length +
    (normalized.actorEmail !== '' ? 1 : 0) +
    (hasActiveTimeRange(normalized) ? 1 : 0)
  );
}

export function activeAuditLogFilters(filters: AuditLogFilters): ActiveAuditLogFilter[] {
  const normalized = normalizeAuditLogFilters(filters);
  const active: ActiveAuditLogFilter[] = normalized.action.map(action => ({
    kind: 'action' as const,
    action,
  }));
  if (normalized.actorEmail !== '') {
    active.push({ kind: 'actorEmail', actorEmail: normalized.actorEmail });
  }
  if (hasActiveTimeRange(normalized)) {
    active.push({ kind: 'timeRange', timeRange: normalized.timeRange });
  }
  return active;
}

export function removeAuditLogFilter(
  filters: AuditLogFilters,
  filter: ActiveAuditLogFilter
): AuditLogFilters {
  const normalized = normalizeAuditLogFilters(filters);
  switch (filter.kind) {
    case 'action': {
      return normalizeAuditLogFilters({
        ...normalized,
        action: normalized.action.filter(action => action !== filter.action),
      });
    }
    case 'actorEmail': {
      return normalizeAuditLogFilters({ ...normalized, actorEmail: '' });
    }
    case 'timeRange': {
      return normalizeAuditLogFilters({
        ...normalized,
        timeRange: 'all',
        startTime: undefined,
        endTime: undefined,
      });
    }
    default: {
      // The filter union is exhaustive; keep callers total if a new kind is added.
      return normalized;
    }
  }
}

export function clearAuditLogFilters(): AuditLogFilters {
  return EMPTY_AUDIT_LOG_FILTERS;
}

export function auditLogTimeRangeLabelKey(timeRange: AuditLogTimeRange): string {
  switch (timeRange) {
    case 'all': {
      return 'organization.auditLog.filters.timeAll';
    }
    case '24h': {
      return 'organization.auditLog.filters.time24h';
    }
    case '7d': {
      return 'organization.auditLog.filters.time7d';
    }
    case '30d': {
      return 'organization.auditLog.filters.time30d';
    }
    case 'custom': {
      return 'organization.auditLog.filters.timeCustom';
    }
    default: {
      // The range union is exhaustive; keep callers total if a new range is added.
      return 'organization.auditLog.filters.timeAll';
    }
  }
}

export function auditLogFilterChipLabel(t: TFunction, filter: ActiveAuditLogFilter): string {
  switch (filter.kind) {
    case 'action': {
      return auditActionLabel(t, filter.action);
    }
    case 'actorEmail': {
      return t('organization.auditLog.filters.actorChip', { email: filter.actorEmail });
    }
    case 'timeRange': {
      return t('organization.auditLog.filters.timeChip', {
        range: t(auditLogTimeRangeLabelKey(filter.timeRange)),
      });
    }
    default: {
      // The filter union is exhaustive; keep callers total if a new kind is added.
      return '';
    }
  }
}
