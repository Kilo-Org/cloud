import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../types.js';

/**
 * Extra retention beyond the ticket's expiry so a replay that was validated
 * just before `exp` cannot observe erased nonce state.
 */
export const STREAM_TICKET_NONCE_ALARM_GRACE_MS = 60_000;

/** Fixed number of shard Durable Objects that own all ticket nonces. */
export const STREAM_TICKET_NONCE_SHARD_COUNT = 64;

/** Coalescing window for expiry alarms; nonces expiring in the same window share one alarm. */
export const STREAM_TICKET_NONCE_ALARM_WINDOW_MS = 60_000;

const CONSUMED_NONCES_TABLE = 'consumed_nonces';
const CONSUMED_NONCES_INDEX = `${CONSUMED_NONCES_TABLE}_retain_until_ms_idx`;

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${CONSUMED_NONCES_TABLE} (
  nonce TEXT PRIMARY KEY,
  retain_until_ms INTEGER NOT NULL
) WITHOUT ROWID`;
const CREATE_INDEX_SQL = `CREATE INDEX IF NOT EXISTS ${CONSUMED_NONCES_INDEX} ON ${CONSUMED_NONCES_TABLE} (retain_until_ms)`;

/**
 * Deterministically maps a nonce onto one of the fixed shard Durable Objects.
 * FNV-1a keeps the routing stable across Worker isolates and deploys.
 */
export function streamTicketNonceShardName(nonce: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < nonce.length; index += 1) {
    hash ^= nonce.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  const shard = (hash >>> 0) % STREAM_TICKET_NONCE_SHARD_COUNT;
  return `shard:${shard}`;
}

function coalesceAlarmAt(retainUntilMs: number): number {
  return (
    Math.ceil(retainUntilMs / STREAM_TICKET_NONCE_ALARM_WINDOW_MS) *
    STREAM_TICKET_NONCE_ALARM_WINDOW_MS
  );
}

/**
 * The coalesced alarm timestamp for a ticket expiring at `expiresAtMs`. It is
 * always at or after the full grace period, so no nonce is pruned early.
 */
export function streamTicketNonceAlarmAt(expiresAtMs: number): number {
  return coalesceAlarmAt(expiresAtMs + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
}

/**
 * One-time nonce consumer for stream/terminal tickets.
 *
 * Nonces are hash-sharded across a fixed pool of instances. Each instance
 * keeps consumed nonces in an indexed SQLite table and coalesces expiry
 * cleanup into shared batch alarms.
 */
export class StreamTicketNonceDO extends DurableObject<Env> {
  private tableReady = false;
  private armedAlarmAt: number | null | undefined = undefined;
  private operationQueue: Promise<void> = Promise.resolve();

  private runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationQueue.then(operation, operation);
    this.operationQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private hasConsumedNoncesTable(): boolean {
    if (this.tableReady) return true;
    const rows = this.ctx.storage.sql
      .exec<{ found: number } & Record<string, SqlStorageValue>>(
        `SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
        CONSUMED_NONCES_TABLE
      )
      .toArray();
    if (rows.length === 0) return false;
    this.tableReady = true;
    return true;
  }

  private createConsumedNoncesSchema(): void {
    this.ctx.storage.sql.exec(CREATE_TABLE_SQL);
    this.ctx.storage.sql.exec(CREATE_INDEX_SQL);
    this.tableReady = true;
  }

  private async ensureAlarmAt(alarmAt: number): Promise<void> {
    const storage = this.ctx.storage;
    let armed = this.armedAlarmAt;
    if (armed === undefined) {
      armed = await storage.getAlarm();
    }
    if (armed === null || alarmAt < armed) {
      await storage.setAlarm(alarmAt);
      armed = alarmAt;
    }
    this.armedAlarmAt = armed;
  }

  /**
   * Legacy single-argument entry point: pre-shard workers addressed one DO per
   * nonce and called `consume(expiresAtMs)`. Keep that KV-backed contract while
   * rolling deploys overlap.
   */
  private async consumeLegacy(expiresAtMs: number): Promise<boolean> {
    if (!Number.isFinite(expiresAtMs) || Date.now() >= expiresAtMs) {
      return false;
    }
    const storage = this.ctx.storage;
    // Arm before the write: if the object is evicted between the transaction
    // and the alarm write, the used marker would otherwise never be reclaimed.
    if ((await storage.getAlarm()) === null) {
      await storage.setAlarm(expiresAtMs + STREAM_TICKET_NONCE_ALARM_GRACE_MS);
    }
    return storage.transaction(async txn => {
      const used = await txn.get('used');
      if (used !== undefined) return false;
      await txn.put('used', { usedAt: Date.now() });
      return true;
    });
  }

  async consume(expiresAtMs: number): Promise<boolean>;
  async consume(nonce: string, expiresAtMs: number): Promise<boolean>;
  async consume(nonceOrExpiresAtMs: string | number, maybeExpiresAtMs?: number): Promise<boolean> {
    if (typeof nonceOrExpiresAtMs !== 'string') {
      return this.consumeLegacy(nonceOrExpiresAtMs);
    }
    const nonce = nonceOrExpiresAtMs;
    const expiresAtMs = maybeExpiresAtMs;
    if (
      !nonce ||
      typeof expiresAtMs !== 'number' ||
      !Number.isFinite(expiresAtMs) ||
      Date.now() >= expiresAtMs
    ) {
      return false;
    }

    const storage = this.ctx.storage;
    if (!this.hasConsumedNoncesTable()) {
      this.createConsumedNoncesSchema();
    } else {
      // Replays are a read-only primary-key lookup: no transaction, no write,
      // and no alarm churn.
      const existing = storage.sql
        .exec<{ found: number } & Record<string, SqlStorageValue>>(
          `SELECT 1 AS found FROM ${CONSUMED_NONCES_TABLE} WHERE nonce = ? LIMIT 1`,
          nonce
        )
        .toArray();
      if (existing.length > 0) return false;
    }

    const retainUntilMs = expiresAtMs + STREAM_TICKET_NONCE_ALARM_GRACE_MS;
    const alarmAt = streamTicketNonceAlarmAt(expiresAtMs);
    return this.runExclusive(async () => {
      // Re-check inside the serialized section: a concurrent call may have
      // recorded the nonce while this call waited in the queue.
      const existing = storage.sql
        .exec<{ found: number } & Record<string, SqlStorageValue>>(
          `SELECT 1 AS found FROM ${CONSUMED_NONCES_TABLE} WHERE nonce = ? LIMIT 1`,
          nonce
        )
        .toArray();
      if (existing.length > 0) return false;

      // Arm before inserting so an alarm scheduling failure cannot leave a
      // consumed nonce with no reclamation alarm.
      await this.ensureAlarmAt(alarmAt);
      return storage.transactionSync(() => {
        const inserted = storage.sql
          .exec<{ nonce: string } & Record<string, SqlStorageValue>>(
            `INSERT OR IGNORE INTO ${CONSUMED_NONCES_TABLE} (nonce, retain_until_ms)
             VALUES (?, ?) RETURNING nonce`,
            nonce,
            retainUntilMs
          )
          .toArray();
        return inserted.length > 0;
      });
    });
  }

  async alarm(): Promise<void> {
    return this.runExclusive(async () => {
      const storage = this.ctx.storage;
      // The alarm that triggered this run has been consumed, so the cached
      // timestamp is no longer trustworthy until we re-arm or clear it.
      this.armedAlarmAt = undefined;
      if (!this.hasConsumedNoncesTable()) {
        // Legacy pre-shard instances used KV storage without this table.
        await storage.deleteAll();
        this.tableReady = false;
        this.armedAlarmAt = null;
        return;
      }

      const now = Date.now();
      const nextRetainUntil = storage.transactionSync(() => {
        storage.sql.exec(`DELETE FROM ${CONSUMED_NONCES_TABLE} WHERE retain_until_ms <= ?`, now);
        const next = storage.sql
          .exec<{ retain_until_ms: number | null } & Record<string, SqlStorageValue>>(
            `SELECT MIN(retain_until_ms) AS retain_until_ms FROM ${CONSUMED_NONCES_TABLE}`
          )
          .toArray()[0];
        return next?.retain_until_ms ?? null;
      });
      if (nextRetainUntil === null) {
        await storage.deleteAlarm();
        this.armedAlarmAt = null;
      } else {
        const nextAlarmAt = coalesceAlarmAt(nextRetainUntil);
        await storage.setAlarm(nextAlarmAt);
        this.armedAlarmAt = nextAlarmAt;
      }
    });
  }
}

/**
 * The only consume call site for stream/terminal ticket nonces. Kept separate
 * from `validateStreamTicket` so signature/type/expiry/audience validation
 * never consumes the nonce.
 */
export async function consumeStreamTicketNonce(
  env: Env,
  nonce: string,
  expiresAtMs: number
): Promise<boolean> {
  if (!nonce || !Number.isFinite(expiresAtMs) || Date.now() >= expiresAtMs) {
    return false;
  }
  const doId = env.STREAM_TICKET_NONCE_DO.idFromName(streamTicketNonceShardName(nonce));
  const stub = env.STREAM_TICKET_NONCE_DO.get(doId);
  return stub.consume(nonce, expiresAtMs);
}
