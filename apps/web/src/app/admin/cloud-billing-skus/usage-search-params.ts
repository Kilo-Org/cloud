import {
  CONTAINER_USAGE_CLOSE_REASONS,
  type ContainerUsageCloseReason,
} from '@kilocode/db/schema-types';

export type UsageSearchKind = 'interval' | 'session' | 'user' | 'org';
export type UsageSearchStatus = 'open' | 'closed';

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
  | ({ kind: 'user' | 'org'; value: string } & UsageSearchSummaryWindow & UsageSearchFilters);

export type UsageSummaryRequest = {
  subjectType: 'user' | 'org';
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

export function parseUsageCloseReason(value: string | null): ContainerUsageCloseReason | undefined {
  return value !== null && (CONTAINER_USAGE_CLOSE_REASONS as readonly string[]).includes(value)
    ? (value as ContainerUsageCloseReason)
    : undefined;
}

function parseUsageSearchStatus(value: string | null): UsageSearchStatus | undefined {
  return value === 'open' || value === 'closed' ? value : undefined;
}

function nonEmpty(value: string | null): string | undefined {
  return value !== null && value.length > 0 ? value : undefined;
}

function parseSummaryWindow(
  params: URLSearchParams,
  fallback: UsageSearchSummaryWindow
): UsageSearchSummaryWindow {
  const startParam = params.get('start');
  const endParam = params.get('end');
  if (startParam && endParam) {
    const start = Date.parse(startParam);
    const end = Date.parse(endParam);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end > start) {
      return {
        summaryStart: new Date(start).toISOString(),
        summaryEnd: new Date(end).toISOString(),
      };
    }
  }
  return fallback;
}

export function hasUsageSummaryWindow(
  request: UsageSearchRequest
): request is Extract<UsageSearchRequest, { kind: 'session' | 'user' | 'org' }> {
  return request.kind === 'session' || request.kind === 'user' || request.kind === 'org';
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
  const skuId = nonEmpty(params.get('skuId'));
  const filters: UsageSearchFilters = {
    ...(status ? { status } : {}),
    ...(closeReason ? { closeReason } : {}),
    ...(skuId ? { skuId } : {}),
  };

  const sessionId = nonEmpty(params.get('sessionId'));
  if (sessionId) {
    return {
      kind: 'session',
      value: sessionId,
      ...parseSummaryWindow(params, fallbackWindow),
      ...filters,
    };
  }

  const intervalId = nonEmpty(params.get('intervalId'));
  if (intervalId) {
    return { kind: 'interval', value: intervalId, ...filters };
  }

  const kindParam = params.get('kind');
  const valueParam = nonEmpty(params.get('value'));
  if (valueParam && (kindParam === 'user' || kindParam === 'org')) {
    return {
      kind: kindParam,
      value: valueParam,
      ...parseSummaryWindow(params, fallbackWindow),
      ...filters,
    };
  }
  if (valueParam && kindParam === 'session') {
    return {
      kind: 'session',
      value: valueParam,
      ...parseSummaryWindow(params, fallbackWindow),
      ...filters,
    };
  }
  if (valueParam && kindParam === 'interval') {
    return { kind: 'interval', value: valueParam, ...filters };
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
