/**
 * The shared refusal contract for a control-plane error code, used by both the Sandbox DO's
 * terminal upgrade responses and the `/v1` control-error translation so both paths answer the
 * same code alike. Every entry must choose `preservesRetryable` explicitly: it says whether the
 * `/v1` error forwards the control error's `retryable` flag instead of letting the HTTP status
 * decide it, so a new refusal code cannot silently drop retryability.
 */
export type ControlRefusal = {
  status: number;
  preservesRetryable: boolean;
};

export const CONTROL_REFUSALS: Readonly<Record<string, ControlRefusal>> = {
  not_found: { status: 404, preservesRetryable: false },
  conflict: { status: 409, preservesRetryable: false },
  terminal_unsupported: { status: 409, preservesRetryable: false },
  sandbox_not_running: { status: 409, preservesRetryable: true },
  not_ready: { status: 409, preservesRetryable: true },
  workspace_not_ready: { status: 409, preservesRetryable: true },
  capacity: { status: 429, preservesRetryable: true },
  invalid_path: { status: 400, preservesRetryable: false },
};

/**
 * Read-only status view derived from `CONTROL_REFUSALS`, kept for callers that only need the
 * HTTP status mapping.
 */
export const CONTROL_REFUSAL_STATUS: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(
    Object.entries(CONTROL_REFUSALS).map(([code, refusal]) => [code, refusal.status])
  )
);

/**
 * Looks up the refusal contract for a code without matching inherited `Object.prototype`
 * members such as `constructor` or `toString`.
 */
export function controlRefusal(code: string): ControlRefusal | undefined {
  return Object.hasOwn(CONTROL_REFUSALS, code) ? CONTROL_REFUSALS[code] : undefined;
}

/** Looks up the HTTP status for a refusal code without matching inherited keys. */
export function controlRefusalStatus(code: string): number | undefined {
  return controlRefusal(code)?.status;
}
