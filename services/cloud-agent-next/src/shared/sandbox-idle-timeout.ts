/**
 * The canonical sandbox idle-timeout contract, in seconds. Workspace validation,
 * V1 request validation and options discovery all derive their bounds from here
 * so the advertised range and accepted range cannot drift.
 */
export const SANDBOX_IDLE_TIMEOUT_MIN_SECONDS = 60;
export const SANDBOX_IDLE_TIMEOUT_MAX_SECONDS = 1_800;
export const SANDBOX_IDLE_TIMEOUT_DEFAULT_SECONDS = 600;

/** The same bounds in milliseconds for the persisted workspace idle timeout. */
export const WORKSPACE_IDLE_TIMEOUT_MIN_MS = SANDBOX_IDLE_TIMEOUT_MIN_SECONDS * 1_000;
export const WORKSPACE_IDLE_TIMEOUT_MAX_MS = SANDBOX_IDLE_TIMEOUT_MAX_SECONDS * 1_000;
