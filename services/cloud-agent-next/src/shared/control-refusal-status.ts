/**
 * HTTP status for a control-plane refusal code, shared by the Sandbox DO's terminal upgrade
 * responses and the `/v1` control-error translation so both paths answer the same code alike.
 */
export const CONTROL_REFUSAL_STATUS: Readonly<Record<string, number>> = {
  not_found: 404,
  conflict: 409,
  terminal_unsupported: 409,
  sandbox_not_running: 409,
  not_ready: 409,
  workspace_not_ready: 409,
  capacity: 429,
  invalid_path: 400,
};
