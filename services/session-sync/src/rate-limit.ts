/** Shared retry window, session request ceiling, and per-block credit grant. */
export const RATE_LIMIT_PERIOD_MS = 60_000;
export const RATE_LIMIT_SESSION_REQUESTS = 1200;
export const RATE_LIMIT_BLOCK_REQUESTS = 10;
export const RATE_LIMIT_MESSAGE = 'Too many requests; retry later';
export const RATE_LIMIT_RETRY_AFTER = String(RATE_LIMIT_PERIOD_MS / 1000);

/** Workers limiters do not expose the remaining window, so wait one full period. */
export async function rateLimit(
  limiter: RateLimit | undefined,
  key: string
): Promise<Response | undefined> {
  if (limiter && !(await limiter.limit({ key })).success) {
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
}
