import { overloaded } from './overload';
import { errorBody } from './protocol';

/** A limiter lookup may never wedge a Worker route while the binding stalls. */
export const RATE_LIMIT_TIMEOUT_MS = 2_000;

/** Shared retry window, session request ceiling, and per-block credit grant. */
export const RATE_LIMIT_PERIOD_MS = 60_000;
export const RATE_LIMIT_SESSION_REQUESTS = 1200;
export const RATE_LIMIT_BLOCK_REQUESTS = 10;
export const RATE_LIMIT_MESSAGE = 'Too many requests; retry later';
export const RATE_LIMIT_RETRY_AFTER = String(RATE_LIMIT_PERIOD_MS / 1000);

function overloadedResponse(): Response {
  return Response.json(errorBody(overloaded().error), {
    status: 503,
    headers: { 'Retry-After': '3', 'Cache-Control': 'no-store' },
  });
}

function deniedResponse(): Response {
  return Response.json(
    {
      error: {
        code: 'rate_limited',
        message: RATE_LIMIT_MESSAGE,
        retryAt: Date.now() + RATE_LIMIT_PERIOD_MS,
      },
    },
    {
      status: 429,
      headers: { 'Retry-After': RATE_LIMIT_RETRY_AFTER, 'Cache-Control': 'no-store' },
    }
  );
}

/** Workers limiters do not expose the remaining window, so wait one full period. */
export async function rateLimit(
  limiter: RateLimit | undefined,
  key: string
): Promise<Response | undefined> {
  if (!limiter) return;
  let outcome: unknown;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = limiter.limit({ key });
    outcome = await new Promise<unknown>((resolve, reject) => {
      let done = false;
      timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error('Rate limiter timed out'));
      }, RATE_LIMIT_TIMEOUT_MS);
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
    return overloadedResponse();
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  try {
    if (outcome === null || typeof outcome !== 'object') return overloadedResponse();
    const success = (outcome as { success?: unknown }).success;
    if (typeof success !== 'boolean') return overloadedResponse();
    if (success) return;
  } catch {
    return overloadedResponse();
  }
  return deniedResponse();
}
