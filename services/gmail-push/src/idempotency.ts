import { isStalePastAlarm } from '@kilocode/worker-utils';
import { DurableObject } from 'cloudflare:workers';

const TTL_MS = 86_400_000; // 24 hours
const FALLBACK_CLEANUP_INTERVAL_MS = 3_600_000; // 1 hour
const LIST_BATCH_SIZE = 1000;
const KV_BATCH_LIMIT = 128;
const EXP_PREFIX = 'exp:';
const MSG_PREFIX = 'msg:';
const LEGACY_MIGRATION_MARKER = 'meta:legacy-msg-migrated-v1';

function padTimestamp(ts: number): string {
  return String(ts).padStart(16, '0');
}

function msgKey(messageId: string): string {
  return `${MSG_PREFIX}${messageId}`;
}

/** Returns the padded timestamp from a well-formed `exp:<16 digits>:<id>` key. */
function parseExpiryTimestamp(key: string): number | null {
  if (!key.startsWith(EXP_PREFIX)) return null;
  const rest = key.slice(EXP_PREFIX.length);
  if (rest.length < 17 || rest[16] !== ':') return null;
  const digits = rest.slice(0, 16);
  if (!/^\d{16}$/.test(digits)) return null;
  return Number(digits);
}

export class GmailPushIdempotency extends DurableObject {
  /**
   * Cached timestamp of the currently armed cleanup alarm. Treated as valid only
   * while `Date.now() < alarmScheduledAt`; null means unknown/expired.
   */
  private alarmScheduledAt: number | null = null;
  /** Coalesces concurrent alarm checks so a cold object issues one get/set alarm. */
  private alarmCheckInFlight: Promise<void> | null = null;
  /** Deadline requested by the in-flight alarm check, or null when idle. */
  private alarmCheckDeadline: number | null = null;
  /**
   * Single-entry cache of the `exp:<padded-ts>:` prefix. Bursts of messages in the
   * same millisecond reuse the padded timestamp instead of re-formatting it.
   */
  private cachedExpPrefixTs = -1;
  private cachedExpPrefix = '';

  private expPrefix(ts: number): string {
    if (ts !== this.cachedExpPrefixTs) {
      this.cachedExpPrefixTs = ts;
      this.cachedExpPrefix = `${EXP_PREFIX}${padTimestamp(ts)}:`;
    }
    return this.cachedExpPrefix;
  }

  private async ensureCleanupAlarm(deadline: number): Promise<void> {
    for (;;) {
      const cached = this.alarmScheduledAt;
      if (cached !== null && Date.now() < cached && cached <= deadline) return;

      const inFlight = this.alarmCheckInFlight;
      if (inFlight) {
        const inFlightDeadline = this.alarmCheckDeadline;
        await inFlight;
        // An in-flight check for an equal or earlier deadline already satisfies
        // this request. A later one may have left the alarm too far out, so
        // re-evaluate against the new deadline instead of dropping it.
        if (inFlightDeadline !== null && inFlightDeadline <= deadline) return;
        continue;
      }

      this.alarmCheckDeadline = deadline;
      this.alarmCheckInFlight = (async () => {
        try {
          const now = Date.now();
          const existing = await this.ctx.storage.getAlarm();
          if (existing !== null && !isStalePastAlarm(existing, now)) {
            // Preserve a live alarm that fires no later than the requested deadline
            // (future or recently due). A later alarm is pulled earlier.
            if (existing <= now || existing <= deadline) {
              if (existing > now) this.alarmScheduledAt = existing;
              return;
            }
          }
          const target = Math.max(deadline, now + 1);
          await this.ctx.storage.setAlarm(target);
          this.alarmScheduledAt = target;
        } finally {
          this.alarmCheckInFlight = null;
          this.alarmCheckDeadline = null;
        }
      })();

      await this.alarmCheckInFlight;
      return;
    }
  }

  /** Returns true if messageId was already processed. If new, marks it and returns false. */
  async checkAndMark(messageId: string): Promise<boolean> {
    const storage = this.ctx.storage;
    const key = msgKey(messageId);
    const existing = await storage.get<number>(key);
    if (existing !== undefined) return true;
    const now = Date.now();
    const entries = Object.create(null) as Record<string, unknown>;
    entries[key] = now;
    entries[this.expPrefix(now) + messageId] = key;
    await storage.put(entries);
    // Housekeeping is best-effort and must not gate message acknowledgement; the
    // message is already marked, so scheduling runs in the background and failures
    // are contained instead of rejecting the waitUntil task.
    this.ctx.waitUntil(
      this.ensureCleanupAlarm(now + TTL_MS).catch(error => {
        console.warn('[gmail-push] Failed to schedule idempotency cleanup alarm', error);
      })
    );
    return false;
  }

  /**
   * One-time migration for legacy `msg:*` entries written before the expiry index
   * existed. Deletes expired legacy entries and backfills `exp:*` index entries for
   * unexpired ones, then persists a marker so later alarms never scan `msg:*`.
   */
  private async migrateLegacyEntries(cutoff: number): Promise<void> {
    if ((await this.ctx.storage.get(LEGACY_MIGRATION_MARKER)) !== undefined) return;

    let cursor: string | undefined;
    let pendingExp: Record<string, string> = {};
    let pendingExpCount = 0;
    let pendingDelete: string[] = [];

    const flushExp = async () => {
      if (pendingExpCount === 0) return;
      const batch = pendingExp;
      pendingExp = {};
      pendingExpCount = 0;
      await this.ctx.storage.put(batch);
    };

    const flushDelete = async () => {
      if (pendingDelete.length === 0) return;
      const batch = pendingDelete;
      pendingDelete = [];
      await this.ctx.storage.delete(batch);
    };

    for (;;) {
      const batch = await this.ctx.storage.list<number>({
        prefix: MSG_PREFIX,
        limit: LIST_BATCH_SIZE,
        ...(cursor ? { startAfter: cursor } : {}),
      });

      if (batch.size === 0) break;

      for (const [key, ts] of batch) {
        cursor = key;
        const messageId = key.slice(MSG_PREFIX.length);
        const expKey = this.expPrefix(ts) + messageId;
        if (ts < cutoff) {
          // Delete the marker and its paired index entry together so an expiry
          // sweep cannot later observe an orphaned exp key for a reused messageId.
          pendingDelete.push(key, expKey);
          if (pendingDelete.length >= KV_BATCH_LIMIT) await flushDelete();
        } else {
          // Backfilling is idempotent, so entries that already carry an exp key are safe.
          pendingExp[expKey] = key;
          pendingExpCount++;
          if (pendingExpCount >= KV_BATCH_LIMIT) await flushExp();
        }
      }

      if (batch.size < LIST_BATCH_SIZE) break;
    }

    await flushDelete();
    await flushExp();
    await this.ctx.storage.put(LEGACY_MIGRATION_MARKER, Date.now());
  }

  /** Alarm handler: delete entries older than 24h using the expiry index. */
  override async alarm(): Promise<void> {
    // The fired alarm is cleared by the runtime; invalidate any cached armed time.
    this.alarmScheduledAt = null;

    const cutoff = Date.now() - TTL_MS;
    await this.migrateLegacyEntries(cutoff);

    const end = `${EXP_PREFIX}${padTimestamp(cutoff)}`;
    let cursor: string | undefined;

    for (;;) {
      const batch = await this.ctx.storage.list<unknown>({
        prefix: EXP_PREFIX,
        limit: LIST_BATCH_SIZE,
        end,
        ...(cursor ? { startAfter: cursor } : {}),
      });

      if (batch.size === 0) break;

      const toDelete: string[] = [];
      for (const [key, value] of batch) {
        cursor = key;
        const pointingTo =
          typeof value === 'string' ? value : `${MSG_PREFIX}${key.slice(EXP_PREFIX.length + 17)}`;
        toDelete.push(key, pointingTo);
      }

      // Pairs are two entries each and the batch limit is even, so no pair is split.
      for (let i = 0; i < toDelete.length; i += KV_BATCH_LIMIT) {
        await this.ctx.storage.delete(toDelete.slice(i, i + KV_BATCH_LIMIT));
      }
      if (batch.size < LIST_BATCH_SIZE) break;
    }

    const now = Date.now();
    const remaining = await this.ctx.storage.list<string>({ prefix: EXP_PREFIX, limit: 1 });
    const earliestKey = remaining.keys().next().value;
    if (earliestKey === undefined) return;

    let earliestExpiry: number | null = null;
    let hasRemainingKeys = false;
    const earliestTs = parseExpiryTimestamp(earliestKey);
    if (earliestTs !== null) {
      earliestExpiry = earliestTs + TTL_MS;
    } else {
      // An unparseable `exp:` key sorts outside the sweep's bounded range and can
      // never be deleted by it. Remove malformed keys in bounded batches so they
      // cannot keep re-arming the alarm in a tight loop.
      let cursor: string | undefined;
      let remainingBudget = LIST_BATCH_SIZE;
      while (remainingBudget > 0 && earliestExpiry === null) {
        const batchLimit = remainingBudget;
        const batch = await this.ctx.storage.list<string>({
          prefix: EXP_PREFIX,
          limit: batchLimit,
          ...(cursor ? { startAfter: cursor } : {}),
        });
        if (batch.size === 0) break;

        const malformed: string[] = [];
        for (const key of batch.keys()) {
          cursor = key;
          remainingBudget--;
          const ts = parseExpiryTimestamp(key);
          if (ts !== null) {
            earliestExpiry = ts + TTL_MS;
            break;
          }
          malformed.push(key);
        }

        for (let i = 0; i < malformed.length; i += KV_BATCH_LIMIT) {
          await this.ctx.storage.delete(malformed.slice(i, i + KV_BATCH_LIMIT));
        }

        if (earliestExpiry !== null) break;
        if (batch.size < batchLimit) break;
        if (remainingBudget === 0) {
          // More malformed keys may remain; resume on the next bounded fallback wake.
          hasRemainingKeys = true;
        }
      }
    }

    if (earliestExpiry !== null) {
      // Arm at the earliest remaining entry's expiry, floored at now + 1 so a
      // due or exact-boundary entry cannot re-arm in the past or hot-loop.
      // A concurrent checkAndMark that armed a later alarm is pulled earlier.
      await this.ensureCleanupAlarm(Math.max(earliestExpiry, now + 1));
    } else if (hasRemainingKeys) {
      await this.ensureCleanupAlarm(now + FALLBACK_CLEANUP_INTERVAL_MS);
    }
  }
}
