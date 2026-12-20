import type { Env } from '../types.js';
import { CONTROL_REFUSAL_STATUS } from '../shared/control-refusal-status.js';
import type { V1Auth } from './auth.js';
import { assertWorkspaceEntitled } from './admission.js';
import { V1Failure, invalid, notFound } from './errors.js';
import {
  refreshSandbox,
  requireRunning,
  sandboxInfo,
  startOutcome,
  wakeSandbox,
  type SandboxHandle,
} from './workspaces.js';

/** The request's `Prefer: wait=N` clamped to 0..20 seconds. */
function preferWaitSeconds(request: Request): number {
  const value = request.headers.get('prefer');
  if (value === null) return 0;
  const match = /wait=(\d{1,3})/i.exec(value);
  if (match === null) return 0;
  return Math.min(20, Math.max(0, Number(match[1])));
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * The active-compute gate: a stopped sandbox may be woken and held for `Prefer: wait`, and a
 * sandbox that is still starting answers `503 sandbox_starting` with `dispatched: false`.
 */
export async function requireReady(
  env: Env,
  auth: V1Auth,
  ready: SandboxHandle,
  request: Request
): Promise<SandboxHandle> {
  // The caller already resolved this workspace; do not repeat the ownership read and summary just
  // to learn it is running. A wake or a wait reloads it as the state changes.
  await assertWorkspaceEntitled(env, auth.principal, ready.runtime?.workspace ?? null);
  let handle = ready;
  if (handle.status === 'running') return handle;
  if (handle.status !== 'stopped' && handle.status !== 'starting') {
    requireRunning(handle);
  }
  if (handle.status === 'stopped') {
    await wakeSandbox(env, auth, handle);
    handle = await refreshSandbox(env, auth, handle);
    const started = startOutcome(handle);
    if (started !== null) return started;
  }
  const wait = preferWaitSeconds(request);
  if (wait > 0) {
    const deadline = Date.now() + wait * 1000;
    let delay = 400;
    while (Date.now() < deadline) {
      await sleep(Math.min(delay, deadline - Date.now()));
      handle = await refreshSandbox(env, auth, handle);
      const polled = startOutcome(handle);
      if (polled !== null) return polled;
      delay = Math.min(delay * 2, 2000);
    }
  }
  throw new V1Failure(503, 'sandbox_starting', 'The sandbox is starting', {
    retryable: true,
    retryAfterSeconds: 2,
    details: { dispatched: false, sandbox: sandboxInfo(handle.row, handle.runtime) },
  });
}

export function controlError(
  error: { code: string; message: string; retryable: boolean } | undefined
): V1Failure {
  if (error === undefined) {
    return new V1Failure(503, 'sandbox_unavailable', 'The sandbox is unavailable', {
      retryable: true,
      retryAfterSeconds: 2,
    });
  }
  if (error.code === 'sandbox_not_running' || error.code === 'not_ready') {
    return new V1Failure(409, 'sandbox_not_running', error.message, {
      retryable: error.retryable,
    });
  }
  if (error.code === 'terminal_unsupported') {
    return new V1Failure(409, error.code, error.message);
  }
  if (error.code === 'idempotency_conflict' || error.code === 'conflict') {
    return new V1Failure(409, error.code, error.message);
  }
  if (error.code === 'idempotency_in_progress') {
    return new V1Failure(409, error.code, error.message, { retryable: true, retryAfterSeconds: 1 });
  }
  if (error.code === 'quota_exceeded' || error.code === 'container_limit_reached') {
    return new V1Failure(403, 'quota_exceeded', error.message);
  }
  if (error.code === 'invalid_path') return invalid('invalid_path', error.message);
  if (error.code === 'payload_too_large') {
    return new V1Failure(413, 'payload_too_large', error.message);
  }
  if (error.code === 'not_found') return notFound(error.message);
  const status = CONTROL_REFUSAL_STATUS[error.code];
  if (status !== undefined) {
    return new V1Failure(status, error.code, error.message, { retryable: error.retryable });
  }
  return new V1Failure(
    error.retryable ? 503 : 400,
    error.code,
    error.message,
    error.retryable ? { retryable: true, retryAfterSeconds: 2 } : {}
  );
}
