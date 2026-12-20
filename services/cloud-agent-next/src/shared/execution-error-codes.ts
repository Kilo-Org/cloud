/**
 * Canonical execution and wrapper bootstrap error codes.
 *
 * Shared by the worker and the bun wrapper bundle, so this module must remain
 * free of worker-only imports.
 */

/** Retryable error codes that map to 503 Service Unavailable. */
export const RETRYABLE_EXECUTION_ERROR_CODES = [
  'SANDBOX_CONNECT_FAILED',
  'WORKSPACE_SETUP_FAILED',
  'KILO_SERVER_FAILED',
  'WRAPPER_START_FAILED',
  'WRAPPER_FINALIZING',
] as const;

export type RetryableResultCode = (typeof RETRYABLE_EXECUTION_ERROR_CODES)[number];

export function isRetryableExecutionErrorCode(code: string): code is RetryableResultCode {
  return (RETRYABLE_EXECUTION_ERROR_CODES as readonly string[]).includes(code);
}

/** Error codes emitted while bootstrapping a wrapper workspace. */
export const WRAPPER_BOOTSTRAP_ERROR_CODES = [
  'WORKSPACE_RECONCILIATION_FAILED',
  'WORKSPACE_SETUP_FAILED',
  'KILO_SERVER_FAILED',
] as const;

export type WrapperBootstrapErrorCode = (typeof WRAPPER_BOOTSTRAP_ERROR_CODES)[number];

/** Error codes accepted by the wrapper `/session/ready` response. */
export const WRAPPER_READY_ERROR_CODES = [
  'INVALID_REQUEST',
  'WRAPPER_FINALIZING',
  ...WRAPPER_BOOTSTRAP_ERROR_CODES,
] as const;

export type WrapperReadyErrorCode = (typeof WRAPPER_READY_ERROR_CODES)[number];
