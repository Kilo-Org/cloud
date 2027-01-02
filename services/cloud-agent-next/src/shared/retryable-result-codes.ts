import {
  RETRYABLE_RESULT_CODES,
  isRetryableResultCode,
  type RetryableResultCode,
} from '@kilocode/worker-utils/cloud-agent-failure';

import {
  WRAPPER_BOOTSTRAP_ERROR_CODES,
  type WrapperBootstrapErrorCode,
} from './wrapper-bootstrap-error-codes.js';

export {
  RETRYABLE_RESULT_CODES,
  WRAPPER_BOOTSTRAP_ERROR_CODES,
  isRetryableResultCode,
  type RetryableResultCode,
  type WrapperBootstrapErrorCode,
};

/**
 * Canonical session-ready wrapper error codes.
 *
 * The derived type and the session-ready response type all read from this
 * single list.
 */
export const WRAPPER_SESSION_READY_ERROR_CODES = [
  'INVALID_REQUEST',
  'WRAPPER_FINALIZING',
  WRAPPER_BOOTSTRAP_ERROR_CODES.WORKSPACE_RECONCILIATION_FAILED,
  WRAPPER_BOOTSTRAP_ERROR_CODES.WORKSPACE_SETUP_FAILED,
  WRAPPER_BOOTSTRAP_ERROR_CODES.KILO_SERVER_FAILED,
] as const;

export type WrapperSessionReadyErrorCode = (typeof WRAPPER_SESSION_READY_ERROR_CODES)[number];
