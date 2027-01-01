/** Bounded set of scopes whose working set did not fit the decoded cache. */
class BlockedScopes {
  private readonly deadlines = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(maxEntries: number, ttlMs: number) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
  }

  block(scopeKey: string, now: number): void {
    this.prune(now);
    this.deadlines.set(scopeKey, now + this.ttlMs);
    while (this.deadlines.size > this.maxEntries) {
      let oldestKey: string | undefined;
      let oldestDeadline = Number.POSITIVE_INFINITY;
      for (const [blockedKey, deadline] of this.deadlines) {
        if (blockedKey !== scopeKey && deadline < oldestDeadline) {
          oldestKey = blockedKey;
          oldestDeadline = deadline;
        }
      }
      if (oldestKey === undefined) {
        return;
      }
      this.deadlines.delete(oldestKey);
    }
  }

  isBlocked(scopeKey: string, now: number): boolean {
    const until = this.deadlines.get(scopeKey);
    if (until === undefined || now < until) {
      return until !== undefined;
    }
    this.deadlines.delete(scopeKey);
    return false;
  }

  private prune(now: number): void {
    for (const [blockedKey, deadline] of this.deadlines) {
      if (now >= deadline) {
        this.deadlines.delete(blockedKey);
      }
    }
  }
}

export { BlockedScopes };
