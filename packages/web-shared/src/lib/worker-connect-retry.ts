import 'server-only';
import { Agent } from 'undici';
import type { Dispatcher } from 'undici';

/**
 * Transport policy for one reconnect of a web function's call to a Cloudflare
 * Worker that never accepted the first connection.
 *
 * Only a connect-phase failure is retried. Node's `fetch` (undici) reports such
 * a failure as a `TypeError: fetch failed` whose cause chain carries one of
 * {@link CONNECT_PHASE_ERROR_CODES}; every one of those codes is raised before
 * an HTTP request byte is written. A response-header timeout, a redirect, a
 * reset after the request was sent (`UND_ERR_SOCKET`, `ECONNRESET`) and a TLS
 * failure are deliberately absent: the Worker may have accepted those, so a
 * replay could duplicate a side effect.
 *
 * The retry has to fit inside the caller's existing budget. Node's default
 * connect timeout is 10 seconds, longer than the shared 8-second upstream
 * budget, so a connect stall would spend the whole budget and leave no second
 * attempt. A dispatcher with a shorter connect timeout is applied only to the
 * calls that opt in (`workerConnectRequestInit`).
 */

/**
 * Connect limit for one eligible attempt, connection setup included (TCP and
 * TLS). A healthy connection to the Workers settles far below this; the limit
 * exists to end a stuck connect early enough that a second attempt still fits:
 * with the 4.5-second session-list budget, a stalled first attempt settles
 * before about 3 seconds, leaving the rest for the retry.
 */
export const WORKER_CONNECT_LIMIT_MS = 2_500;

/**
 * The least time left on the caller's deadline for a second attempt to be
 * worth starting. Below it the budget, not the connection, decides the call.
 */
export const WORKER_CONNECT_RETRY_MIN_REMAINING_MS = 750;

/** Internal-service destination, a fixed label rather than a URL or a host. */
export type WorkerConnectDestination = 'cloud-agent-next' | 'session-ingest';

/**
 * Error codes that prove the request bytes never left this process. The list
 * is conservative: a code outside it (including any reset or socket code after
 * a write) makes the outcome ambiguous, and an ambiguous outcome is never
 * replayed.
 */
const CONNECT_PHASE_ERROR_CODES: Record<string, true> = {
  // undici's connector timeout: TCP or TLS setup ran out, before any write.
  UND_ERR_CONNECT_TIMEOUT: true,
  ECONNREFUSED: true,
  ENOTFOUND: true,
  EAI_AGAIN: true,
  EHOSTUNREACH: true,
  ENETUNREACH: true,
};

function collectErrorCodes(error: unknown, codes: Set<string>, seen: Set<unknown>): void {
  if (error === null || typeof error !== 'object' || seen.has(error)) return;
  seen.add(error);
  const { code, errors, cause } = error as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') codes.add(code);
  if (Array.isArray(errors)) {
    for (const nested of errors) collectErrorCodes(nested, codes, seen);
  }
  collectErrorCodes(cause, codes, seen);
}

/**
 * True only when every failure observed while connecting is a pre-delivery one
 * and at least one was seen. `fetch` wraps the connector failure (`TypeError:
 * fetch failed` with a `cause`, and an `AggregateError` when several addresses
 * were tried), so the whole chain is inspected: one post-delivery code makes
 * the outcome ambiguous again.
 */
export function isConnectPhaseFailure(error: unknown): boolean {
  const codes = new Set<string>();
  collectErrorCodes(error, codes, new Set());
  if (codes.size === 0) return false;
  for (const code of codes) {
    if (CONNECT_PHASE_ERROR_CODES[code] !== true) return false;
  }
  return true;
}

/** The first observed transport code, for the retry log only (allow-listed). */
export function connectFailureCode(error: unknown): string | undefined {
  const codes = new Set<string>();
  collectErrorCodes(error, codes, new Set());
  const [first] = codes;
  return first;
}

export type ConnectRetryDecision = 'retry' | 'not_connect_phase' | 'cancelled' | 'deadline';

/**
 * Decide whether one failed attempt may be replayed.
 *
 * Cancellation wins over everything: a caller that gave up must not trigger
 * more work. A connect failure with too little of the caller's deadline left
 * is not replayed either, because the second attempt could only race the same
 * deadline.
 */
export function connectRetryDecision(params: {
  error: unknown;
  deadlineAt?: number;
  signal?: AbortSignal;
  now?: number;
}): ConnectRetryDecision {
  if (!isConnectPhaseFailure(params.error)) return 'not_connect_phase';
  if (params.signal?.aborted === true) return 'cancelled';
  if (
    params.deadlineAt !== undefined &&
    params.deadlineAt - (params.now ?? Date.now()) < WORKER_CONNECT_RETRY_MIN_REMAINING_MS
  ) {
    return 'deadline';
  }
  return 'retry';
}

let connectLimitedDispatcher: Agent | undefined;

function workerConnectDispatcher(): Dispatcher {
  connectLimitedDispatcher ??= new Agent({ connect: { timeout: WORKER_CONNECT_LIMIT_MS } });
  return connectLimitedDispatcher;
}

/**
 * Add the connect-limited dispatcher and refuse redirects for one eligible
 * attempt.
 *
 * `fetch` passes a dispatcher through to undici even under Next's server fetch
 * patch (verified for this runtime by
 * `ai-gateway/providers/upstream-connection.test.ts`). A pooled connection
 * skips the connect phase, so the limit applies only to a connection this
 * attempt opens.
 *
 * The Worker API answers its own origin and has no legitimate redirect. With
 * `redirect: 'error'` a redirect becomes a rejection before any followed
 * request, and that rejection carries no connect-phase cause, so it can never
 * replay. Following a redirect and then retrying the original request would be
 * a replay after a redirect, which this policy forbids.
 */
export function workerConnectRequestInit(
  init: RequestInit
): RequestInit & { dispatcher: Dispatcher } {
  return { ...init, redirect: 'error', dispatcher: workerConnectDispatcher() };
}

export type WorkerConnectRetryLog = {
  destination: WorkerConnectDestination;
  /** Allow-listed procedure or route label; never a URL, query or session id. */
  procedure: string;
  attempts: 1 | 2;
  /**
   * `recovered`: the retry reached the Worker; `failed`: the retry did not;
   * `skipped`: a connect failure was seen but not replayed.
   */
  outcome: 'recovered' | 'failed' | 'skipped';
  skippedReason?: 'cancelled' | 'deadline';
  failureCode?: string;
};

/**
 * One line per retry decision, so the recovery rate is measurable:
 * `recovered / (recovered + failed + skipped)`. It carries no request data,
 * no URL, no token and no session id. Logging never throws into the call.
 */
export function logWorkerConnectRetry(event: WorkerConnectRetryLog): void {
  try {
    console.log(
      JSON.stringify({
        type: 'worker_connect_retry',
        destination: event.destination,
        procedure: event.procedure,
        attempts: event.attempts,
        outcome: event.outcome,
        ...(event.skippedReason === undefined ? {} : { skippedReason: event.skippedReason }),
        ...(event.failureCode === undefined ? {} : { failureCode: event.failureCode }),
      })
    );
  } catch {
    // Diagnostics must never change the outcome of the request.
  }
}

/**
 * A local-only fault case for manual QA: with
 * `WORKER_CONNECT_RETRY_FAULT=first-attempt` set in a local dev stack (not
 * Vercel, not production), the first attempt of every eligible call fails as a
 * connect timeout before any socket is opened, and the retry must recover the
 * request. The guard keeps the switch inert in every deployed environment.
 */
export function localWorkerConnectFault(): Error | undefined {
  if (process.env.VERCEL !== undefined) return undefined;
  if (process.env.VERCEL_ENV !== undefined) return undefined;
  if (process.env.VERCEL_TARGET_ENV !== undefined) return undefined;
  if (process.env.NODE_ENV === 'production') return undefined;
  if (process.env.WORKER_CONNECT_RETRY_FAULT !== 'first-attempt') return undefined;
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('Connect Timeout Error'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    }),
  });
}
