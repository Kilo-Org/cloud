/**
 * A caller's own deadline, cancellation and currency check around a single
 * Durable Object call.
 *
 * Native Cloudflare retries own the retrying: a stub gets
 * `retry: { maxRetries }` or `retry: { timeoutMs }`, and the runtime
 * de-duplicates a request it redelivers. This helper owns the other half, the
 * point at which an attempt may no longer start and after which its answer is
 * no longer wanted. It runs the operation once: no retry loop, no backoff.
 */

export type CallScope = {
  deadlineAt: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
};

/** Cloudflare rejects `retry.timeoutMs` outside this range with a RangeError. */
const MIN_STUB_RETRY_TIMEOUT_MS = 500;
const MAX_STUB_RETRY_TIMEOUT_MS = 60_000;

/**
 * The `retry` option a stub takes for the budget left before `deadlineAt`.
 * `{ maxRetries: 0 }` is returned instead of a `timeoutMs` below the accepted
 * minimum, because Cloudflare rejects `timeoutMs < 500` with a `RangeError`.
 */
export type StubRetry = { maxRetries: 0 } | { timeoutMs: number };

/**
 * Convert a call deadline into a stub `retry` option bounded by the remaining
 * budget. A non-finite `deadlineAt` is a caller defect, not a zero budget, so
 * it throws a `RangeError` as `withCallScope` does.
 */
export function stubRetryForDeadline(deadlineAt: number, now: number = Date.now()): StubRetry {
  if (!Number.isFinite(deadlineAt))
    throw new RangeError('Durable Object call deadlineAt must be finite');
  const remainingMs = Math.floor(deadlineAt - now);
  if (!Number.isFinite(remainingMs) || remainingMs < MIN_STUB_RETRY_TIMEOUT_MS)
    return { maxRetries: 0 };
  return { timeoutMs: Math.min(MAX_STUB_RETRY_TIMEOUT_MS, remainingMs) };
}

async function raceWithSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();

  try {
    return await Promise.race([pending, cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Run `operation` once under `scope`, rejecting with a `TimeoutError`
 * `DOMException` when the deadline passes or with `scope.signal.reason` when
 * the caller cancels. `assertCurrent` runs before the attempt starts and after
 * it settles, so a superseded caller never starts an attempt and never treats
 * a settled one as current.
 */
export async function withCallScope<TResult>(
  scope: CallScope,
  operation: (signal: AbortSignal) => Promise<TResult>
): Promise<TResult> {
  if (!Number.isFinite(scope.deadlineAt))
    throw new RangeError('Durable Object call deadlineAt must be finite');

  const controller = new AbortController();
  const deadlineError = new DOMException('Durable Object call deadline exceeded', 'TimeoutError');
  const onAbort = () => controller.abort(scope.signal?.reason);
  scope.signal?.addEventListener('abort', onAbort, { once: true });
  if (scope.signal?.aborted) onAbort();
  const timeoutId = setTimeout(
    () => controller.abort(deadlineError),
    Math.max(0, scope.deadlineAt - Date.now())
  );

  const assertActive = () => {
    if (Date.now() >= scope.deadlineAt) controller.abort(deadlineError);
    controller.signal.throwIfAborted();
    try {
      scope.assertCurrent?.();
    } catch (error) {
      controller.abort(error);
      throw error;
    }
    if (Date.now() >= scope.deadlineAt) controller.abort(deadlineError);
    controller.signal.throwIfAborted();
  };

  try {
    assertActive();
    const result = await raceWithSignal(operation(controller.signal), controller.signal);
    assertActive();
    return result;
  } finally {
    clearTimeout(timeoutId);
    scope.signal?.removeEventListener('abort', onAbort);
  }
}
