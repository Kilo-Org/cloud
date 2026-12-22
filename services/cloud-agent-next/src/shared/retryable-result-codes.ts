/**
 * Canonical retryable execution error codes.
 *
 * These map to 503 Service Unavailable. The derived type, queue admission
 * mapping, and TransientErrorResponse schema all read from this single list.
 */
export const RETRYABLE_RESULT_CODES = Object.freeze([
  'SANDBOX_CONNECT_FAILED',
  'WORKSPACE_SETUP_FAILED',
  'KILO_SERVER_FAILED',
  'WRAPPER_START_FAILED',
  'WRAPPER_FINALIZING',
] as const);

export type RetryableResultCode = (typeof RETRYABLE_RESULT_CODES)[number];

export function isRetryableResultCode(code: string): code is RetryableResultCode {
  return (RETRYABLE_RESULT_CODES as readonly string[]).includes(code);
}
