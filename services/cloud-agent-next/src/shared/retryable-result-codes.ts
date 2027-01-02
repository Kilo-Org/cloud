/**
 * Canonical wrapper error codes.
 *
 * Wrapper bootstrap and session-ready error codes are defined once here so
 * wrapper types and the session-ready response type cannot drift from each
 * other.
 */
export const WRAPPER_BOOTSTRAP_ERROR_CODES = {
  WORKSPACE_RECONCILIATION_FAILED: 'WORKSPACE_RECONCILIATION_FAILED',
  WORKSPACE_SETUP_FAILED: 'WORKSPACE_SETUP_FAILED',
  KILO_SERVER_FAILED: 'KILO_SERVER_FAILED',
} as const;

export type WrapperBootstrapErrorCode =
  (typeof WRAPPER_BOOTSTRAP_ERROR_CODES)[keyof typeof WRAPPER_BOOTSTRAP_ERROR_CODES];

export const WRAPPER_SESSION_READY_ERROR_CODES = [
  'INVALID_REQUEST',
  'WRAPPER_FINALIZING',
  WRAPPER_BOOTSTRAP_ERROR_CODES.WORKSPACE_RECONCILIATION_FAILED,
  WRAPPER_BOOTSTRAP_ERROR_CODES.WORKSPACE_SETUP_FAILED,
  WRAPPER_BOOTSTRAP_ERROR_CODES.KILO_SERVER_FAILED,
] as const;

export type WrapperSessionReadyErrorCode = (typeof WRAPPER_SESSION_READY_ERROR_CODES)[number];

/**
 * Canonical retryable execution error codes.
 *
 * These map to 503 Service Unavailable. The derived type and queue admission
 * mapping read from this single list.
 */
export const RETRYABLE_RESULT_CODES = Object.freeze([
  'SANDBOX_CONNECT_FAILED',
  WRAPPER_BOOTSTRAP_ERROR_CODES.WORKSPACE_SETUP_FAILED,
  WRAPPER_BOOTSTRAP_ERROR_CODES.KILO_SERVER_FAILED,
  'WRAPPER_START_FAILED',
  'WRAPPER_FINALIZING',
] as const);

export type RetryableResultCode = (typeof RETRYABLE_RESULT_CODES)[number];

export function isRetryableResultCode(code: string): code is RetryableResultCode {
  return (RETRYABLE_RESULT_CODES as readonly string[]).includes(code);
}
