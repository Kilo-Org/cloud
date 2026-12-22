import { fail, ok, type Result } from './protocol';
import {
  RATE_LIMIT_BLOCK_REQUESTS,
  RATE_LIMIT_MESSAGE,
  RATE_LIMIT_PERIOD_MS,
  RATE_LIMIT_SESSION_REQUESTS,
} from './rate-limit';

/** Instance-local session bucket and prepaid user credits; eviction only loses credits. */
export class DataRateLimit {
  private tokens = RATE_LIMIT_SESSION_REQUESTS;
  private updatedAt = Date.now();
  private windowEnd = 0;
  private credits = new Map<string, number>();
  private gate: Promise<void> = Promise.resolve();

  async admit(limiter: RateLimit, userID: string): Promise<Result<null>> {
    const prior = this.gate;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.gate = promise;
    await prior;
    try {
      let now = Date.now();
      this.tokens = Math.min(
        RATE_LIMIT_SESSION_REQUESTS,
        this.tokens + ((now - this.updatedAt) * RATE_LIMIT_SESSION_REQUESTS) / RATE_LIMIT_PERIOD_MS
      );
      this.updatedAt = now;
      if (this.tokens < 1) return this.denied(now);
      for (;;) {
        if (now >= this.windowEnd) {
          this.credits.clear();
          this.windowEnd = (Math.floor(now / RATE_LIMIT_PERIOD_MS) + 1) * RATE_LIMIT_PERIOD_MS;
        }
        const remaining = this.credits.get(userID) ?? 0;
        if (remaining > 0) {
          this.credits.set(userID, remaining - 1);
          this.tokens--;
          return ok(null);
        }
        const chargedWindowEnd = this.windowEnd;
        if (!(await limiter.limit({ key: userID })).success) return this.denied(Date.now());
        now = Date.now();
        // Never carry credits purchased in the preceding window across its boundary.
        if (now >= chargedWindowEnd) continue;
        this.credits.set(userID, RATE_LIMIT_BLOCK_REQUESTS);
      }
    } finally {
      resolve();
    }
  }

  private denied(now: number): Result<never> {
    return fail('rate_limited', RATE_LIMIT_MESSAGE, { retryAt: now + RATE_LIMIT_PERIOD_MS });
  }
}
