export const SANDBOX_CONTROL_PATH_PREFIX = '/sandbox-control/';
export const SANDBOX_CONTROL_STARTUP_FAILURE_SUFFIX = '/startup-failure';
export const SANDBOX_CONTROL_ROUTE_PATTERN = `${SANDBOX_CONTROL_PATH_PREFIX}:sandboxId`;
export const SANDBOX_CONTROL_STARTUP_FAILURE_ROUTE_PATTERN = `${SANDBOX_CONTROL_ROUTE_PATTERN}${SANDBOX_CONTROL_STARTUP_FAILURE_SUFFIX}`;

export function sandboxControlPath(sandboxId: string): string {
  return `${SANDBOX_CONTROL_PATH_PREFIX}${encodeURIComponent(sandboxId)}`;
}

export function sandboxControlStartupFailurePath(sandboxId: string): string {
  return `${sandboxControlPath(sandboxId)}${SANDBOX_CONTROL_STARTUP_FAILURE_SUFFIX}`;
}

export function sandboxControlWebSocketUrl(workerUrl: string, sandboxId: string): string {
  const base = workerUrl.replace(/\/$/, '');
  const path = sandboxControlPath(sandboxId);
  if (base.startsWith('https://')) return `wss://${base.slice('https://'.length)}${path}`;
  if (base.startsWith('http://')) return `ws://${base.slice('http://'.length)}${path}`;
  return `${base}${path}`;
}
