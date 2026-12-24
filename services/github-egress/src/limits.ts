/** Per-caller and per-organization request budgets and the per-caller in-flight bound. */

const WINDOW_MS = 60_000;
/** Upper bound on remembered windows; the oldest is dropped first. */
const MAX_KEYS = 10_000;

export type LimitConfig = {
  /** Requests per minute for one Kilo organization, across every caller. */
  orgPerMinute: number;
  /** Requests per minute for one caller, across every organization it acts for. */
  callerPerMinute: number;
  /** Concurrent upstream exchanges for one caller. */
  maxInFlightPerCaller: number;
};

export type LimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

type Window = { start: number; count: number };

class WindowCounter {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly limit: number) {}

  take(key: string, now: number): LimitDecision {
    const current = this.windows.get(key);
    if (current === undefined || now - current.start >= WINDOW_MS) {
      if (current !== undefined) {
        this.windows.delete(key);
      } else if (this.windows.size >= MAX_KEYS) {
        // Insertion order tracks window start, so expired windows sit at the front.
        for (const [candidate, entry] of this.windows) {
          if (now - entry.start < WINDOW_MS) break;
          this.windows.delete(candidate);
        }
        if (this.windows.size >= MAX_KEYS) {
          const oldest = this.windows.keys().next();
          if (!oldest.done) this.windows.delete(oldest.value);
        }
      }
      this.windows.set(key, { start: now, count: 1 });
      return { allowed: true };
    }
    if (current.count >= this.limit) {
      const remainingMs = current.start + WINDOW_MS - now;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
    }
    current.count += 1;
    return { allowed: true };
  }
}

export type Limits = {
  takeCaller(caller: string): LimitDecision;
  takeOrg(organizationId: string): LimitDecision;
  /** Reserves one in-flight slot; `null` when the caller holds its maximum. */
  enterCaller(caller: string): (() => void) | null;
};

export function createLimits(config: LimitConfig, now: () => number = Date.now): Limits {
  const callers = new WindowCounter(config.callerPerMinute);
  const organizations = new WindowCounter(config.orgPerMinute);
  const inFlight = new Map<string, number>();

  return {
    takeCaller: caller => callers.take(caller, now()),
    takeOrg: organizationId => organizations.take(organizationId, now()),
    enterCaller(caller) {
      const current = inFlight.get(caller) ?? 0;
      if (current >= config.maxInFlightPerCaller) return null;
      inFlight.set(caller, current + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const remaining = (inFlight.get(caller) ?? 1) - 1;
        if (remaining <= 0) inFlight.delete(caller);
        else inFlight.set(caller, remaining);
      };
    },
  };
}
