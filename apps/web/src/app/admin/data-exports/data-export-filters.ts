import {
  USER_DATA_EXPORT_DEFAULT_HEALTH_FILTER,
  USER_DATA_EXPORT_EMAIL_STATUSES,
  USER_DATA_EXPORT_HEALTH_FILTERS,
  USER_DATA_EXPORT_MAX_PAGE,
  USER_DATA_EXPORT_MAX_SEARCH_LENGTH,
  USER_DATA_EXPORT_STATUSES,
  type UserDataExportEmailStatus,
  type UserDataExportHealthFilter,
  type UserDataExportStatus,
} from '@kilocode/uts-contracts';

export type DataExportHealthFilter = UserDataExportHealthFilter;
export type DataExportStatusFilter = UserDataExportStatus;
export type DataExportEmailStatusFilter = UserDataExportEmailStatus;

export type DataExportFilters = {
  health: DataExportHealthFilter;
  status: DataExportStatusFilter | undefined;
  emailStatus: DataExportEmailStatusFilter | undefined;
  search: string | undefined;
  page: number;
};

export const DEFAULT_HEALTH_FILTER: DataExportHealthFilter = USER_DATA_EXPORT_DEFAULT_HEALTH_FILTER;
export const MAX_SEARCH_LENGTH = USER_DATA_EXPORT_MAX_SEARCH_LENGTH;
export const MAX_PAGE = USER_DATA_EXPORT_MAX_PAGE;

const HEALTH_FILTERS: readonly DataExportHealthFilter[] = USER_DATA_EXPORT_HEALTH_FILTERS;
const STATUS_FILTERS: readonly DataExportStatusFilter[] = USER_DATA_EXPORT_STATUSES;
const EMAIL_STATUS_FILTERS: readonly DataExportEmailStatusFilter[] =
  USER_DATA_EXPORT_EMAIL_STATUSES;

const HEALTH_FILTER_LABELS: Record<DataExportHealthFilter, string> = {
  needs_attention: 'Needs attention',
  active: 'Active',
  terminal: 'Terminal',
  all: 'All exports',
};

const EMAIL_STATUS_FILTER_LABELS: Record<DataExportEmailStatusFilter, string> = {
  pending: 'Pending',
  sending: 'Sending',
  sent: 'Sent',
  failed: 'Failed',
};

export type DataExportFilterOption<T extends string> = {
  value: T;
  label: string;
};

export type DataExportOptionalFilterOption<T extends string> = {
  value: T | 'any';
  label: string;
};

export type DataExportHealthFilterOption = DataExportFilterOption<DataExportHealthFilter>;
export type DataExportStatusFilterOption = DataExportOptionalFilterOption<DataExportStatusFilter>;
export type DataExportEmailStatusFilterOption =
  DataExportOptionalFilterOption<DataExportEmailStatusFilter>;

export const HEALTH_FILTER_OPTIONS: readonly DataExportHealthFilterOption[] = HEALTH_FILTERS.map(
  value => ({ value, label: HEALTH_FILTER_LABELS[value] })
);

export const STATUS_FILTER_OPTIONS: readonly DataExportStatusFilterOption[] = [
  { value: 'any', label: 'Any status' },
  ...STATUS_FILTERS.map(value => ({
    value,
    label: value.charAt(0).toUpperCase() + value.slice(1),
  })),
];

export const EMAIL_STATUS_FILTER_OPTIONS: readonly DataExportEmailStatusFilterOption[] = [
  { value: 'any', label: 'Any email status' },
  ...EMAIL_STATUS_FILTERS.map(value => ({
    value,
    label: EMAIL_STATUS_FILTER_LABELS[value],
  })),
];

export function parsePage(value: string | null): number {
  if (!value || !/^\d+$/.test(value)) return 1;
  const page = Number.parseInt(value, 10);
  return Number.isFinite(page) && page > 0 ? Math.min(page, MAX_PAGE) : 1;
}

export function parseHealthFilter(value: string | null): DataExportHealthFilter {
  return HEALTH_FILTERS.find(filter => filter === value) ?? DEFAULT_HEALTH_FILTER;
}

export function parseStatusFilter(value: string | null): DataExportStatusFilter | undefined {
  return STATUS_FILTERS.find(filter => filter === value);
}

export function parseEmailStatusFilter(
  value: string | null
): DataExportEmailStatusFilter | undefined {
  return EMAIL_STATUS_FILTERS.find(filter => filter === value);
}

export function parseSearch(value: string | null): string | undefined {
  const trimmed = value?.trim() ?? '';
  if (trimmed.length === 0) return undefined;
  return trimmed.slice(0, MAX_SEARCH_LENGTH);
}

export function parseDataExportFilters(searchParams: URLSearchParams): DataExportFilters {
  return {
    health: parseHealthFilter(searchParams.get('health')),
    status: parseStatusFilter(searchParams.get('status')),
    emailStatus: parseEmailStatusFilter(searchParams.get('email')),
    search: parseSearch(searchParams.get('q')),
    page: parsePage(searchParams.get('page')),
  };
}

function setParam(params: URLSearchParams, key: string, value: string | undefined) {
  if (value) {
    params.set(key, value);
  } else {
    params.delete(key);
  }
}

/**
 * Applies filters to the given params, omitting values that match defaults so
 * shared URLs stay short. Unrelated params are preserved.
 */
export function applyDataExportFilters(
  base: URLSearchParams,
  filters: DataExportFilters
): URLSearchParams {
  const params = new URLSearchParams(base.toString());
  setParam(params, 'health', filters.health === DEFAULT_HEALTH_FILTER ? undefined : filters.health);
  setParam(params, 'status', filters.status);
  setParam(params, 'email', filters.emailStatus);
  setParam(params, 'q', filters.search);
  setParam(params, 'page', filters.page > 1 ? String(filters.page) : undefined);
  return params;
}
