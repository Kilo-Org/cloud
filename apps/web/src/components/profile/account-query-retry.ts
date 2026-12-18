import { stepUpRequirementFromError } from '@/components/admin/step-up/step-up-error';

/** Connected-account reads retry a transient failure up to this many times. */
export const ACCOUNT_QUERY_MAX_RETRIES = 3;
const BASE_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 5_000;

type ErrorData = {
  code?: unknown;
  httpStatus?: unknown;
  retryAfterSeconds?: unknown;
  retryable?: unknown;
  clientError?: { retryable?: unknown } | null;
};

const TRANSIENT_TRPC_CODES = new Set([
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
  'INTERNAL_SERVER_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
]);

function errorData(error: unknown): ErrorData | null {
  if (typeof error !== 'object' || error === null || !('data' in error)) return null;
  const data = (error as { data?: unknown }).data;
  return typeof data === 'object' && data !== null ? (data as ErrorData) : null;
}

type ErrorResponse = {
  status?: unknown;
  headers?: { get?: (name: string) => unknown } | null;
};

function errorResponse(error: unknown): ErrorResponse | null {
  if (typeof error !== 'object' || error === null || !('meta' in error)) return null;
  const meta = (error as { meta?: unknown }).meta;
  if (typeof meta !== 'object' || meta === null || !('response' in meta)) return null;
  const response = (meta as { response?: unknown }).response;
  return typeof response === 'object' && response !== null ? (response as ErrorResponse) : null;
}

function responseStatus(error: unknown): number | null {
  const status = errorResponse(error)?.status;
  return typeof status === 'number' && Number.isFinite(status) ? status : null;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** Whole seconds of the response's `Retry-After` header, or null when it names none. */
function responseRetryAfterSeconds(error: unknown): number | null {
  const headers = errorResponse(error)?.headers;
  if (headers === undefined || headers === null || typeof headers.get !== 'function') return null;
  const raw = headers.get('retry-after');
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function retryAfterSeconds(error: unknown): number | null {
  const value = errorData(error)?.retryAfterSeconds;
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return responseRetryAfterSeconds(error);
}

/**
 * Whether a connected-account read failed for a reason a bounded retry can
 * clear: an unavailable, overloaded, timed-out server or a dropped transport.
 * Client, auth, step-up, and other 4xx refusals fail fast.
 */
export function isTransientAccountQueryError(error: unknown): boolean {
  if (stepUpRequirementFromError(error) !== null) return false;
  const data = errorData(error);
  if (data === null) {
    const status = responseStatus(error);
    if (status !== null) return isTransientHttpStatus(status);
    // A dropped fetch or transport error carries no HTTP status. Retry it.
    return error instanceof Error;
  }
  if (data.retryable === false || data.clientError?.retryable === false) return false;
  const code = typeof data.code === 'string' ? data.code : null;
  if (code !== null && TRANSIENT_TRPC_CODES.has(code)) return true;
  const httpStatus = typeof data.httpStatus === 'number' ? data.httpStatus : null;
  if (httpStatus !== null) return isTransientHttpStatus(httpStatus);
  return code === null;
}

/** React Query `retry` for connected-account reads: at most three transient retries. */
export function retryTransientAccountQuery(failureCount: number, error: unknown): boolean {
  return failureCount < ACCOUNT_QUERY_MAX_RETRIES && isTransientAccountQueryError(error);
}

/**
 * React Query `retryDelay`: bounded exponential backoff that also waits at
 * least a server-provided `retryAfterSeconds`, read from the server error or
 * the HTTP `Retry-After` header, capped at five seconds so a transient failure
 * never stalls the page for long.
 */
export function accountQueryRetryDelay(failureCount: number, error: unknown): number {
  const backoff = Math.min(BASE_RETRY_DELAY_MS * 2 ** failureCount, MAX_RETRY_DELAY_MS);
  const serverWait = retryAfterSeconds(error);
  if (serverWait === null) return backoff;
  return Math.min(Math.max(backoff, serverWait * 1_000), MAX_RETRY_DELAY_MS);
}
