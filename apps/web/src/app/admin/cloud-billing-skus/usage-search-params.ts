import {
  CONTAINER_USAGE_CLOSE_REASONS,
  CONTAINER_USAGE_INTERVAL_STATUSES,
  CONTAINER_USAGE_SUBJECT_TYPES,
  type ContainerUsageCloseReason,
  type ContainerUsageIntervalStatus,
  type ContainerUsageSubjectType,
} from '@kilocode/db/schema-types';
import {
  cloudBillingSkuIdSchema,
  MAX_USAGE_SEARCH_ID_LENGTH,
  MAX_USAGE_SUBJECT_ID_LENGTH,
  validateUsageWindowBounds,
} from '@/lib/cloud-billing-sku';

export type UsageSearchKind = 'interval' | 'session' | ContainerUsageSubjectType;
export type UsageSearchStatus = ContainerUsageIntervalStatus;

export type UsageSearchSummaryWindow = {
  summaryStart: string;
  summaryEnd: string;
};

type UsageSearchFilters = {
  status?: UsageSearchStatus;
  closeReason?: ContainerUsageCloseReason;
  skuId?: string;
};

export type UsageSearchRequest =
  | ({ kind: 'recent' } & UsageSearchFilters)
  | ({ kind: 'interval'; value: string } & UsageSearchFilters)
  | ({ kind: 'session'; value: string } & UsageSearchSummaryWindow & UsageSearchFilters)
  | ({ kind: ContainerUsageSubjectType; value: string } & UsageSearchSummaryWindow &
      UsageSearchFilters);

export type UsageSummaryRequest = {
  subjectType: ContainerUsageSubjectType;
  subjectId: string;
  start: string;
  end: string;
};

const MANAGED_QUERY_PARAMS = [
  'kind',
  'value',
  'status',
  'closeReason',
  'skuId',
  'start',
  'end',
  'intervalId',
  'sessionId',
] as const;

// Keep parsed dates far enough from the JS Date range limits that applying any
// timezone offset in the UI cannot overflow, and within the 4-digit ISO year
// format accepted by the router's datetime schema.
const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_TIMEZONE_OFFSET_MS = 14 * 60 * 60 * 1_000;
const MIN_SAFE_DATE_MS = -MAX_DATE_MS + MAX_TIMEZONE_OFFSET_MS;
const MAX_SAFE_DATE_MS = MAX_DATE_MS - MAX_TIMEZONE_OFFSET_MS;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function parseUsageCloseReason(value: string | null): ContainerUsageCloseReason | undefined {
  return value !== null && (CONTAINER_USAGE_CLOSE_REASONS as readonly string[]).includes(value)
    ? (value as ContainerUsageCloseReason)
    : undefined;
}

function parseUsageSearchStatus(value: string | null): UsageSearchStatus | undefined {
  return CONTAINER_USAGE_INTERVAL_STATUSES.find(status => status === value);
}

function boundedId(value: string | null, maxLength: number): string | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function parseSkuId(value: string | null): string | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  return cloudBillingSkuIdSchema.safeParse(trimmed).success ? trimmed : undefined;
}

function parseSummaryDate(value: string | null): { ms: number; iso: string } | undefined {
  if (value === null || value.trim().length === 0) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < MIN_SAFE_DATE_MS || ms > MAX_SAFE_DATE_MS) return undefined;
  const iso = new Date(ms).toISOString();
  if (!ISO_DATE_PATTERN.test(iso)) return undefined;
  return { ms, iso };
}

function parseSummaryWindow(
  params: URLSearchParams,
  fallback: UsageSearchSummaryWindow
): UsageSearchSummaryWindow {
  const start = parseSummaryDate(params.get('start'));
  const end = parseSummaryDate(params.get('end'));
  if (start && end && validateUsageWindowBounds(start.ms, end.ms) === undefined) {
    return {
      summaryStart: start.iso,
      summaryEnd: end.iso,
    };
  }
  return fallback;
}

export function hasUsageSummaryWindow(
  request: UsageSearchRequest
): request is Extract<UsageSearchRequest, { kind: 'session' | 'user' | 'org' }> {
  return request.kind === 'session' || request.kind === 'user' || request.kind === 'org';
}

/** Whether URL params describe a session search, including canonical kind=session links. */
export function isSessionUsageSearch(params: URLSearchParams): boolean {
  return parseAppliedUsageSearch(params, { summaryStart: '', summaryEnd: '' }).kind === 'session';
}

/**
 * Canonical applied-search state derived solely from URL query parameters.
 * A valid closeReason always implies status 'closed', even when the URL also
 * carries a conflicting status=open (or omits status entirely).
 */
export function parseAppliedUsageSearch(
  params: URLSearchParams,
  fallbackWindow: UsageSearchSummaryWindow
): UsageSearchRequest {
  const closeReason = parseUsageCloseReason(params.get('closeReason'));
  const status: UsageSearchStatus | undefined = closeReason
    ? 'closed'
    : parseUsageSearchStatus(params.get('status'));
  const skuId = parseSkuId(params.get('skuId'));
  const filters: UsageSearchFilters = {
    ...(status ? { status } : {}),
    ...(closeReason ? { closeReason } : {}),
    ...(skuId ? { skuId } : {}),
  };

  const sessionId = boundedId(params.get('sessionId'), MAX_USAGE_SEARCH_ID_LENGTH);
  if (sessionId) {
    return {
      kind: 'session',
      value: sessionId,
      ...parseSummaryWindow(params, fallbackWindow),
      ...filters,
    };
  }

  const intervalId = boundedId(params.get('intervalId'), MAX_USAGE_SEARCH_ID_LENGTH);
  if (intervalId) {
    return { kind: 'interval', value: intervalId, ...filters };
  }

  const kindParam = params.get('kind');
  const subjectKind = CONTAINER_USAGE_SUBJECT_TYPES.find(subjectType => subjectType === kindParam);
  if (subjectKind) {
    const value = boundedId(params.get('value'), MAX_USAGE_SUBJECT_ID_LENGTH);
    if (value) {
      return {
        kind: subjectKind,
        value,
        ...parseSummaryWindow(params, fallbackWindow),
        ...filters,
      };
    }
  }
  if (kindParam === 'session') {
    const value = boundedId(params.get('value'), MAX_USAGE_SEARCH_ID_LENGTH);
    if (value) {
      return {
        kind: 'session',
        value,
        ...parseSummaryWindow(params, fallbackWindow),
        ...filters,
      };
    }
  }
  if (kindParam === 'interval') {
    const value = boundedId(params.get('value'), MAX_USAGE_SEARCH_ID_LENGTH);
    if (value) {
      return { kind: 'interval', value, ...filters };
    }
  }

  return { kind: 'recent', ...filters };
}

/**
 * Serialize an applied search into URL query params while preserving unrelated
 * params (such as tab=usage-records). Legacy intervalId/sessionId params are
 * still used for interval and session searches for deep-link compatibility.
 */
export function buildUsageSearchParams(
  current: URLSearchParams,
  next: UsageSearchRequest
): URLSearchParams {
  const params = new URLSearchParams(current.toString());
  for (const key of MANAGED_QUERY_PARAMS) params.delete(key);

  if (next.kind === 'interval') {
    params.set('intervalId', next.value);
  } else if (next.kind === 'session') {
    params.set('sessionId', next.value);
    params.set('start', next.summaryStart);
    params.set('end', next.summaryEnd);
  } else if (next.kind === 'user' || next.kind === 'org') {
    params.set('kind', next.kind);
    params.set('value', next.value);
    params.set('start', next.summaryStart);
    params.set('end', next.summaryEnd);
  }

  if (next.status) params.set('status', next.status);
  if (next.closeReason) params.set('closeReason', next.closeReason);
  if (next.skuId) params.set('skuId', next.skuId);
  return params;
}

export function clearUsageSearchParams(current: URLSearchParams): URLSearchParams {
  const params = new URLSearchParams(current.toString());
  for (const key of MANAGED_QUERY_PARAMS) params.delete(key);
  return params;
}

export function usageSummaryRequestFromSearch(
  request: UsageSearchRequest
): UsageSummaryRequest | null {
  if (request.kind !== 'user' && request.kind !== 'org') return null;
  return {
    subjectType: request.kind,
    subjectId: request.value,
    start: request.summaryStart,
    end: request.summaryEnd,
  };
}

export function usageSearchKey(request: UsageSearchRequest): string {
  const window = hasUsageSummaryWindow(request)
    ? [request.summaryStart, request.summaryEnd]
    : ['', ''];
  return JSON.stringify([
    request.kind,
    request.kind === 'recent' ? '' : request.value,
    window[0],
    window[1],
    request.status ?? '',
    request.closeReason ?? '',
    request.skuId ?? '',
  ]);
}
