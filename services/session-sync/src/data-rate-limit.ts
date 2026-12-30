import { overloaded } from './overload';
import { fail, ok, type Result } from './protocol';
import {
  limiterFailure,
  type LimiterFailureKind,
  RATE_LIMIT_BLOCK_REQUESTS,
  RATE_LIMIT_MESSAGE,
  RATE_LIMIT_PERIOD_MS,
  RATE_LIMIT_SESSION_REQUESTS,
} from './rate-limit';

/** A credit purchase may never wedge a Durable Object's data plane indefinitely. */
export const RATE_LIMIT_PURCHASE_TIMEOUT_MS = 2_000;

type PurchaseOutcome = 'granted' | 'retry' | 'denied' | 'failed';

/** Instance-local session bucket and prepaid user credits; eviction only loses credits. */
export class DataRateLimit {
  private tokens = RATE_LIMIT_SESSION_REQUESTS;
  private updatedAt = Date.now();
  private windowEnd = 0;
  private credits = new Map<string, number>();
  private inFlight = new Map<string, Promise<PurchaseOutcome>>();

  constructor(private readonly purchaseTimeoutMs = RATE_LIMIT_PURCHASE_TIMEOUT_MS) {}

  async admit(limiter: RateLimit, userID: string): Promise<Result<null>> {
    const deadline = Date.now() + this.purchaseTimeoutMs;
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(
        RATE_LIMIT_SESSION_REQUESTS,
        this.tokens + ((now - this.updatedAt) * RATE_LIMIT_SESSION_REQUESTS) / RATE_LIMIT_PERIOD_MS
      );
      this.updatedAt = now;
      if (this.tokens < 1) return this.denied(now);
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
      if (now >= deadline) {
        limiterFailure('timeout');
        return overloaded();
      }
      const outcome = await this.purchase(limiter, userID, deadline);
      if (outcome === 'failed') return overloaded();
      if (outcome === 'denied') return this.denied(Date.now());
      // `granted` loops to consume a credit; `retry` crosses the boundary and repurchases.
    }
  }

  /**
   * Coalesces concurrent purchases for one user without holding a lock across I/O,
   * so unrelated users and prepaid credits never wait behind another user's limiter.
   */
  private purchase(limiter: RateLimit, userID: string, deadline: number): Promise<PurchaseOutcome> {
    const existing = this.inFlight.get(userID);
    if (existing) return existing;
    const chargedWindowEnd = this.windowEnd;
    const { promise, resolve } = Promise.withResolvers<PurchaseOutcome>();
    this.inFlight.set(userID, promise);
    let settled = false;
    const settle = (outcome: PurchaseOutcome) => {
      if (this.inFlight.get(userID) === promise) this.inFlight.delete(userID);
      resolve(outcome);
    };
    const complete = (outcome: PurchaseOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle(outcome);
    };
    const rejectOutcome = (kind: LimiterFailureKind) => {
      if (settled) return;
      limiterFailure(kind);
      complete('failed');
    };
    const remaining = Math.max(0, Math.min(this.purchaseTimeoutMs, deadline - Date.now()));
    const timer = setTimeout(() => rejectOutcome('timeout'), remaining);
    try {
      const call = limiter.limit({ key: userID });
      Promise.resolve(call).then(
        value => {
          if (settled) return;
          try {
            if (value === null || typeof value !== 'object') {
              rejectOutcome('malformed_outcome');
              return;
            }
            let success: unknown;
            try {
              success = (value as { success?: unknown }).success;
            } catch {
              rejectOutcome('outcome_read_error');
              return;
            }
            if (typeof success !== 'boolean') {
              rejectOutcome('invalid_success');
              return;
            }
            if (!success) {
              complete('denied');
              return;
            }
            // Never carry credits purchased in the preceding window across its boundary.
            if (Date.now() >= chargedWindowEnd) {
              complete('retry');
              return;
            }
            this.credits.set(userID, RATE_LIMIT_BLOCK_REQUESTS);
            complete('granted');
          } catch {
            rejectOutcome('error');
          }
        },
        () => rejectOutcome('error')
      );
    } catch {
      rejectOutcome('error');
    }
    return promise;
  }

  private denied(now: number): Result<never> {
    return fail('rate_limited', RATE_LIMIT_MESSAGE, { retryAt: now + RATE_LIMIT_PERIOD_MS });
  }
}
