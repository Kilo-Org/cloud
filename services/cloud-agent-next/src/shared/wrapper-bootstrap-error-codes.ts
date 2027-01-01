/**
 * Canonical wrapper bootstrap error codes.
 *
 * Kept free of workspace imports so the isolated wrapper production bundle can
 * use these codes without pulling in service dependencies.
 */
export const WRAPPER_BOOTSTRAP_ERROR_CODES = {
  WORKSPACE_RECONCILIATION_FAILED: 'WORKSPACE_RECONCILIATION_FAILED',
  WORKSPACE_SETUP_FAILED: 'WORKSPACE_SETUP_FAILED',
  KILO_SERVER_FAILED: 'KILO_SERVER_FAILED',
} as const;

export type WrapperBootstrapErrorCode =
  (typeof WRAPPER_BOOTSTRAP_ERROR_CODES)[keyof typeof WRAPPER_BOOTSTRAP_ERROR_CODES];
