import { DurableObject } from 'cloudflare:workers';

const CLEANUP_INTERVAL_MS = 3_600_000; // 1 hour
const TTL_MS = 86_400_000; // 24 hours
const LIST_BATCH_SIZE = 1000;

export class GmailPushIdempotency extends DurableObject {
  /**
   * Cached timestamp of the currently armed cleanup alarm. Treated as valid only
   * while `Date.now() < alarmScheduledAt`; null means unknown/expired.
   */
  private alarmScheduledAt: number | null = null;
  /** Coalesces concurrent alarm checks so a cold object issues one get/set alarm. */
  private alarmCheckInFlight: Promise<void> | null = null;

  private async ensureCleanupAlarm(): Promise<void> {
    if (this.alarmScheduledAt !== null && Date.now() < this.alarmScheduledAt) return;
    if (this.alarmCheckInFlight) return this.alarmCheckInFlight;

    this.alarmCheckInFlight = (async () => {
      try {
        const existing = await this.ctx.storage.getAlarm();
        if (existing !== null) {
          // Preserve any pre-existing alarm (future or overdue) instead of pushing it forward.
          if (existing > Date.now()) this.alarmScheduledAt = existing;
          return;
        }
        const target = Date.now() + CLEANUP_INTERVAL_MS;
        await this.ctx.storage.setAlarm(target);
        this.alarmScheduledAt = target;
      } finally {
        this.alarmCheckInFlight = null;
      }
    })();

    await this.alarmCheckInFlight;
  }

  /** Returns true if messageId was already processed. If new, marks it and returns false. */
  async checkAndMark(messageId: string): Promise<boolean> {
    const key = `msg:${messageId}`;
    const existing = await this.ctx.storage.get<number>(key);
    if (existing !== undefined) return true;
    await this.ctx.storage.put(key, Date.now());
    try {
      await this.ensureCleanupAlarm();
    } catch (error) {
      // Housekeeping is best-effort; the message is already marked, so a scheduling
      // failure must not reject checkAndMark and cause retries to drop the message.
      console.warn('[gmail-push] Failed to schedule idempotency cleanup alarm', error);
    }
    return false;
  }

  /** Alarm handler: delete entries older than 24h, paginating in batches. */
  override async alarm(): Promise<void> {
    // The fired alarm is cleared by the runtime; invalidate any cached armed time.
    this.alarmScheduledAt = null;

    const cutoff = Date.now() - TTL_MS;
    let cursor: string | undefined;
    let remaining = false;

    for (;;) {
      const batch = await this.ctx.storage.list<number>({
        prefix: 'msg:',
        limit: LIST_BATCH_SIZE,
        ...(cursor ? { startAfter: cursor } : {}),
      });

      if (batch.size === 0) break;

      const toDelete: string[] = [];
      for (const [key, ts] of batch) {
        if (ts < cutoff) {
          toDelete.push(key);
        } else {
          remaining = true;
        }
        cursor = key;
      }

      if (toDelete.length > 0) await this.ctx.storage.delete(toDelete);
      if (batch.size < LIST_BATCH_SIZE) break;
    }

    if (remaining) {
      // Skips setAlarm if a concurrent checkAndMark already re-armed one during cleanup.
      await this.ensureCleanupAlarm();
    }
  }
}
