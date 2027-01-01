import type { Env } from '../types.js';
import { controlRefusalStatus } from '../shared/control-refusal-status.js';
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

/** How long one readiness refresh may take before a stalled RPC is abandoned. */
const REFRESH_TIMEOUT_MS = 5_000;

/** While a wait is pending, the deletion intent is read at most once per this interval. */
const DELETION_CHECK_INTERVAL_MS = 4_000;

/** The request's `Prefer: wait=N` clamped to 0..20 seconds. */
function preferWaitSeconds(request: Request): number {
  const value = request.headers.get('prefer');
  if (value === null) return 0;
  const match = /wait=(\d{1,3})/i.exec(value);
  if (match === null) return 0;
  return Math.min(20, Math.max(0, Number(match[1])));
}

function requestAborted(): V1Failure {
  return new V1Failure(499, 'request_aborted', 'The request was aborted', {
    retryable: false,
    details: { dispatched: false },
  });
}

function throwIfRequestAborted(signal: AbortSignal): void {
  if (signal.aborted) throw requestAborted();
}

async function abortable<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  throwIfRequestAborted(signal);
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(requestAborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    let promise: Promise<T>;
    try {
      promise = operation();
    } catch (error) {
      settled = true;
      cleanup();
      reject(error);
      return;
    }
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  throwIfRequestAborted(signal);
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(requestAborted());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

type RefreshResult = { timedOut: true } | { timedOut: false; handle: SandboxHandle };

async function refreshWithinBudget(
  env: Env,
  auth: V1Auth,
  handle: SandboxHandle,
  signal: AbortSignal,
  timeoutMs: number,
  deletionCheck: 'always' | 'before-outcome'
): Promise<RefreshResult> {
  throwIfRequestAborted(signal);
  const attempt = new AbortController();
  return await new Promise<RefreshResult>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onRequestAbort);
    };
    const onRequestAbort = () => {
      if (settled) return;
      settled = true;
      attempt.abort();
      cleanup();
      reject(requestAborted());
    };
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        attempt.abort();
        cleanup();
        resolve({ timedOut: true });
      },
      Math.max(0, timeoutMs)
    );
    signal.addEventListener('abort', onRequestAbort, { once: true });
    if (signal.aborted) {
      onRequestAbort();
      return;
    }
    const refresh = refreshSandbox(env, auth, handle, attempt.signal, { deletionCheck });
    refresh.then(
      value => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ timedOut: false, handle: value });
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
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
  const signal = request.signal;
  throwIfRequestAborted(signal);
  // The caller already resolved this workspace; do not repeat the ownership read and summary just
  // to learn it is running. A wake or a wait reloads it as the state changes.
  await abortable(signal, () =>
    assertWorkspaceEntitled(env, auth.principal, ready.runtime?.workspace ?? null)
  );
  throwIfRequestAborted(signal);
  let handle = ready;
  if (handle.status === 'running') return handle;
  if (handle.status !== 'stopped' && handle.status !== 'starting') {
    requireRunning(handle);
  }
  const wait = preferWaitSeconds(request);
  const deadline = wait > 0 ? Date.now() + wait * 1000 : null;
  let refreshImmediately = false;
  if (handle.status === 'stopped') {
    throwIfRequestAborted(signal);
    await abortable(signal, () => wakeSandbox(env, auth, handle));
    throwIfRequestAborted(signal);
    refreshImmediately = true;
  }
  let delay = 400;
  let lastDeletionCheckAt: number | null = null;
  while (refreshImmediately || (deadline !== null && Date.now() < deadline)) {
    const immediate = refreshImmediately;
    refreshImmediately = false;
    if (!immediate && deadline !== null) {
      await sleep(Math.min(delay, deadline - Date.now()), signal);
    }
    const attemptStartedAt = Date.now();
    const checkDeletion =
      lastDeletionCheckAt === null ||
      attemptStartedAt - lastDeletionCheckAt >= DELETION_CHECK_INTERVAL_MS;
    const timeoutMs =
      deadline === null
        ? REFRESH_TIMEOUT_MS
        : Math.min(REFRESH_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
    const refreshed = await refreshWithinBudget(
      env,
      auth,
      handle,
      signal,
      timeoutMs,
      checkDeletion ? 'always' : 'before-outcome'
    );
    if (!refreshed.timedOut) {
      if (checkDeletion) lastDeletionCheckAt = attemptStartedAt;
      handle = refreshed.handle;
      const started = startOutcome(handle);
      if (started !== null) {
        throwIfRequestAborted(signal);
        return started;
      }
    }
    if (!immediate) delay = Math.min(delay * 2, 2000);
  }
  throwIfRequestAborted(signal);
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
  const status = controlRefusalStatus(error.code);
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
