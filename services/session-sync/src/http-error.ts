import rateLimitPolicyTable from './rate-limit-policies.json';
import { jsonResponse } from './metrics';
import { ERROR_STATUS, errorBody, type ErrorCode, type SyncError } from './protocol';

/** Canonical Retry-After values in seconds for every retryable sync failure. */
export const RETRY_AFTER_SECONDS = Object.freeze({
  service_overloaded: 3,
  tenant_unavailable: 60,
  rate_limited: rateLimitPolicyTable.periodSeconds,
});

export const RETRY_AFTER = Object.freeze({
  service_overloaded: String(RETRY_AFTER_SECONDS.service_overloaded),
  tenant_unavailable: String(RETRY_AFTER_SECONDS.tenant_unavailable),
  rate_limited: String(RETRY_AFTER_SECONDS.rate_limited),
});

export const OVERLOADED_RETRY_AFTER_MS = RETRY_AFTER_SECONDS.service_overloaded * 1000;

const retryAfterByCode: Partial<Record<ErrorCode, string>> = {
  rate_limited: RETRY_AFTER.rate_limited,
  tenant_unavailable: RETRY_AFTER.tenant_unavailable,
  service_overloaded: RETRY_AFTER.service_overloaded,
};

/** The one HTTP failure response builder; retryable failures always carry Retry-After. */
export function failureResponse(error: SyncError): Response {
  const response = jsonResponse(errorBody(error), {
    status: ERROR_STATUS[error.code],
    headers: { 'cache-control': 'no-store' },
  });
  const retryAfter = retryAfterByCode[error.code];
  if (retryAfter !== undefined) response.headers.set('Retry-After', retryAfter);
  return response;
}
