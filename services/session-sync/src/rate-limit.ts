import { failureResponse, RETRY_AFTER } from './http-error';
import { jsonResponse } from './metrics';
import { overloaded } from './overload';
import rateLimitPolicyTable from './rate-limit-policies.json';
import { ERROR_STATUS } from './protocol';

/** A limiter lookup may never wedge a Worker route while the binding stalls. */
export const RATE_LIMIT_TIMEOUT_MS = 2_000;

/** Canonical limiter policies derived from the shared policy table. */
export const RATE_LIMIT_POLICIES = Object.freeze(
  rateLimitPolicyTable.policies.map(({ name, limit }) =>
    Object.freeze({ name, limit, period: rateLimitPolicyTable.periodSeconds })
  )
);

const sessionRequestPolicy = RATE_LIMIT_POLICIES.find(
  policy => policy.name === 'USER_REQUEST_LIMITER'
);
if (!sessionRequestPolicy) {
  throw new Error('rate-limit-policies.json must define USER_REQUEST_LIMITER');
}

/** Shared retry window, session request ceiling, and per-block credit grant. */
export const RATE_LIMIT_PERIOD_MS = rateLimitPolicyTable.periodSeconds * 1000;
export const RATE_LIMIT_SESSION_REQUESTS = sessionRequestPolicy.limit;
export const RATE_LIMIT_BLOCK_REQUESTS = rateLimitPolicyTable.blockRequests;
export const RATE_LIMIT_MESSAGE = 'Too many requests; retry later';
export const RATE_LIMIT_RETRY_AFTER = RETRY_AFTER.rate_limited;

export type LimiterFailureKind =
  | 'timeout'
  | 'error'
  | 'malformed_outcome'
  | 'invalid_success'
  | 'outcome_read_error';

export type LimiterDecision = 'allowed' | 'denied' | 'failed';

export function limiterFailure(kind: LimiterFailureKind): void {
  console.warn({ event: 'session_sync_rate_limiter_failure', kind });
}

function overloadedResponse(): Response {
  return failureResponse(overloaded().error);
}

function deniedResponse(): Response {
  return jsonResponse(
    {
      error: {
        code: 'rate_limited',
        message: RATE_LIMIT_MESSAGE,
        retryAt: Date.now() + RATE_LIMIT_PERIOD_MS,
      },
    },
    {
      status: ERROR_STATUS.rate_limited,
      headers: { 'cache-control': 'no-store', 'Retry-After': RATE_LIMIT_RETRY_AFTER },
    }
  );
}

export async function invokeRateLimiter(
  limiter: RateLimit,
  key: string,
  timeoutMs: number
): Promise<LimiterDecision> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let outcome: unknown;
  try {
    outcome = await new Promise<unknown>((resolve, reject) => {
      let done = false;
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        timedOut = true;
        reject(undefined);
      }, timeoutMs);
      let call: unknown;
      try {
        call = limiter.limit({ key });
      } catch (error) {
        if (done) return;
        done = true;
        reject(error);
        return;
      }
      // Attach handlers even after a timeout so late settlements are consumed silently.
      Promise.resolve(call).then(
        value => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(value);
        },
        error => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  } catch {
    limiterFailure(timedOut ? 'timeout' : 'error');
    return 'failed';
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (outcome === null || typeof outcome !== 'object') {
    limiterFailure('malformed_outcome');
    return 'failed';
  }
  let success: unknown;
  try {
    success = (outcome as { success?: unknown }).success;
  } catch {
    limiterFailure('outcome_read_error');
    return 'failed';
  }
  if (typeof success !== 'boolean') {
    limiterFailure('invalid_success');
    return 'failed';
  }
  return success ? 'allowed' : 'denied';
}

/** Workers limiters do not expose the remaining window, so wait one full period. */
export async function rateLimit(
  limiter: RateLimit | undefined,
  key: string
): Promise<Response | undefined> {
  if (!limiter) return;
  const decision = await invokeRateLimiter(limiter, key, RATE_LIMIT_TIMEOUT_MS);
  if (decision === 'allowed') return;
  return decision === 'denied' ? deniedResponse() : overloadedResponse();
}
