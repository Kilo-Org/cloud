import { DurableObject } from 'cloudflare:workers';
import { asc, eq, inArray, lte } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import {
  CONNECTION_TICKET_KEY_PREFIX,
  CONNECTION_TICKET_SHARD_MARKER_KEY,
  STALE_ALARM_GRACE_MS,
  connectionTicketStorageKey,
  connectionTicketSweepTarget,
  deleteConnectionTicketStorageKeysInBatches,
  scheduleAlarmAt,
} from '@kilocode/worker-utils';
import { z } from 'zod';
import { utsSessionSchema, type UtsSession } from '../uts-session';
import migrations from './connection-ticket-expiry/drizzle/migrations';
import {
  connectionTicketExpiry,
  connectionTicketExpiryMeta,
} from './connection-ticket-expiry/sqlite-schema';

const ticketStateSchema = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.string().min(1).optional(),
  secret: z.string().min(1),
  expiresAt: z.number().int(),
  mintedAt: z.number().int().optional(),
  utsSession: utsSessionSchema.optional(),
});

export const connectionTicketConsumeResponseSchema = z.object({
  userId: z.string().min(1),
  deviceSessionId: z.string().min(1).optional(),
  mintedAt: z.number().int().optional(),
  utsSession: utsSessionSchema.optional(),
});

type TicketState = z.infer<typeof ticketStateSchema>;
export type TicketMintRequest = TicketState;
export type ConnectionTicketConsumeResponse = z.infer<typeof connectionTicketConsumeResponseSchema>;
export type { UtsSession };

const encoder = new TextEncoder();

const legacyTicketKey = 'ticket';
const ticketKeyPrefix = CONNECTION_TICKET_KEY_PREFIX;
const shardMarkerKey = CONNECTION_TICKET_SHARD_MARKER_KEY;
const STORAGE_LIST_PAGE_SIZE = 128;
const EXPIRY_SWEEP_BATCH_SIZE = 128;
const EXPIRY_DELETE_BATCH_SIZE = 50;
const SWEEP_ALARM_CACHE_TTL_MS = 10_000;

interface ConfirmedSweepAlarm {
  alarmAt: number;
  expiresAt: number;
}

interface InFlightSweepAlarm {
  target: number;
  epoch: number;
  promise: Promise<void>;
}

function ticketStorageKey(secret: string): Promise<string> {
  return connectionTicketStorageKey(secret);
}

function secretsMatch(stored: string, presented: string): boolean {
  const a = encoder.encode(stored);
  const b = encoder.encode(presented);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

/**
 * Warm named shards (`ticket-shard-0..15`) store single-use connection tickets
 * under per-secret SHA-256 storage keys (`ticket:<sha256(secret)>`) alongside a
 * durable `_shard` marker and a 10s-bucketed expiry sweep alarm. Each sharded
 * redemption consumes only the matching secret's key inside a storage
 * transaction, leaving sibling tickets and the warm shard intact; only a
 * matching, unexpired secret returns the `userId`.
 *
 * Pre-cutover `newUniqueId()` objects without `_shard` remain supported: any
 * redemption burns and `deleteAll()`s the legacy object so in-flight tickets
 * drain cleanly across deploys and rollbacks.
 */
export class ConnectionTicketDO extends DurableObject<Env> {
  private isShardCached = false;
  private mintGeneration = 0;
  private alarmQueue: Promise<void> = Promise.resolve();
  private confirmedSweepAlarm: ConfirmedSweepAlarm | null = null;
  private inFlightSweepAlarm: InFlightSweepAlarm | null = null;
  private alarmEpoch = 0;
  private expiryDb: DrizzleSqliteDODatabase | null = null;
  private expiryInitialization: Promise<DrizzleSqliteDODatabase> | null = null;

  private invalidateAlarmCoverage(): void {
    this.alarmEpoch += 1;
    this.confirmedSweepAlarm = null;
    this.inFlightSweepAlarm = null;
  }

  private async resolveIsShard(): Promise<boolean> {
    if (this.isShardCached) return true;
    if (this.ctx.id?.name !== undefined) {
      if ((await this.ctx.storage.get<boolean>(shardMarkerKey)) !== true) {
        await this.ctx.storage.put<boolean>(shardMarkerKey, true);
      }
      this.isShardCached = true;
      return true;
    }
    if ((await this.ctx.storage.get<boolean>(shardMarkerKey)) === true) {
      this.isShardCached = true;
      return true;
    }
    return false;
  }

  private ensureExpiryIndexInitialized(): Promise<DrizzleSqliteDODatabase> {
    if (this.expiryInitialization === null) {
      const db = drizzle(this.ctx.storage, { logger: false });
      this.expiryInitialization = migrate(db, migrations)
        .then(() => {
          this.expiryDb = db;
          return db;
        })
        .catch(error => {
          this.expiryInitialization = null;
          throw error;
        });
    }
    return this.expiryInitialization;
  }

  private upsertExpiryRow(db: DrizzleSqliteDODatabase, key: string, expiresAt: number): void {
    db.insert(connectionTicketExpiry)
      .values({ key, expires_at: expiresAt })
      .onConflictDoUpdate({
        target: connectionTicketExpiry.key,
        set: { expires_at: expiresAt },
      })
      .run();
  }

  private deleteExpiryRows(db: DrizzleSqliteDODatabase, keys: string[]): void {
    for (let index = 0; index < keys.length; index += EXPIRY_DELETE_BATCH_SIZE) {
      const batch = keys.slice(index, index + EXPIRY_DELETE_BATCH_SIZE);
      db.delete(connectionTicketExpiry).where(inArray(connectionTicketExpiry.key, batch)).run();
    }
  }

  private armAlarm(targetMs: number): Promise<void> {
    const run = this.alarmQueue.then(async () => {
      await scheduleAlarmAt(this.ctx.storage, targetMs);
    });
    this.alarmQueue = run.catch(() => {});
    return run;
  }

  private clearAlarmIfIdle(genBefore: number): Promise<void> {
    this.invalidateAlarmCoverage();
    const run = this.alarmQueue.then(async () => {
      if (this.mintGeneration !== genBefore) return;
      await this.ctx.storage.deleteAlarm();
    });
    this.alarmQueue = run.catch(() => {});
    return run;
  }

  private scheduleSweepAlarm(target: number, epoch: number): Promise<void> {
    const run = this.alarmQueue.then(async () => {
      const alarmAt = await scheduleAlarmAt(this.ctx.storage, target);
      if (this.alarmEpoch !== epoch) return;
      const now = Date.now();
      const expiresAt = Math.min(now + SWEEP_ALARM_CACHE_TTL_MS, alarmAt + STALE_ALARM_GRACE_MS);
      this.confirmedSweepAlarm = expiresAt > now ? { alarmAt, expiresAt } : null;
    });
    this.alarmQueue = run.catch(() => {});
    return run;
  }

  private async ensureSweepAlarm(target: number): Promise<void> {
    for (;;) {
      const now = Date.now();
      const confirmed = this.confirmedSweepAlarm;
      if (confirmed !== null && confirmed.alarmAt <= target && now < confirmed.expiresAt) {
        return;
      }
      const inFlight = this.inFlightSweepAlarm;
      if (inFlight !== null && inFlight.target <= target) {
        await inFlight.promise;
        if (this.alarmEpoch === inFlight.epoch) return;
        continue;
      }
      const epoch = this.alarmEpoch;
      const entry: InFlightSweepAlarm = {
        target,
        epoch,
        promise: this.scheduleSweepAlarm(target, epoch),
      };
      this.inFlightSweepAlarm = entry;
      try {
        await entry.promise;
      } finally {
        if (this.inFlightSweepAlarm === entry) this.inFlightSweepAlarm = null;
      }
      if (this.alarmEpoch === epoch) return;
    }
  }

  private consumeResponse(stored: unknown, secret: string): ConnectionTicketConsumeResponse | null {
    const parsed = ticketStateSchema.safeParse(stored);
    if (
      !parsed.success ||
      parsed.data.expiresAt <= Date.now() ||
      !secretsMatch(parsed.data.secret, secret)
    ) {
      return null;
    }

    const utsSession: UtsSession | undefined = parsed.data.utsSession;
    if (
      utsSession !== undefined &&
      (utsSession.sub !== parsed.data.userId || utsSession.expiresAt * 1000 <= Date.now())
    ) {
      return null;
    }

    return {
      userId: parsed.data.userId,
      ...(parsed.data.deviceSessionId ? { deviceSessionId: parsed.data.deviceSessionId } : {}),
      ...(parsed.data.mintedAt !== undefined ? { mintedAt: parsed.data.mintedAt } : {}),
      ...(utsSession !== undefined ? { utsSession } : {}),
    };
  }

  async mint(input: TicketMintRequest, options?: { sharded?: boolean }): Promise<void> {
    if (options?.sharded === true) {
      const key = await ticketStorageKey(input.secret);
      const firstWrite = !this.isShardCached;
      await this.ctx.storage.put<TicketState | boolean>(
        firstWrite ? { [shardMarkerKey]: true, [key]: input } : { [key]: input }
      );
      this.isShardCached = true;
      const expiryDb = await this.ensureExpiryIndexInitialized();
      this.upsertExpiryRow(expiryDb, key, input.expiresAt);
      this.mintGeneration += 1;
      await this.ensureSweepAlarm(connectionTicketSweepTarget(input.expiresAt));
      return;
    }
    // Dual-write the legacy slot so rolled-back code can still redeem, and never mark a
    // legacy per-ticket object as a shard. Issue the legacy write and alarm in the same
    // turn while SHA-256 derives the keyed slot.
    const keyPromise = ticketStorageKey(input.secret);
    const legacyWrite = this.ctx.storage.put<TicketState>(legacyTicketKey, input);
    const alarmWrite = this.ctx.storage.setAlarm(input.expiresAt);
    const key = await keyPromise;
    await Promise.all([legacyWrite, alarmWrite, this.ctx.storage.put<TicketState>(key, input)]);
  }

  async consume(secret: string): Promise<ConnectionTicketConsumeResponse | null> {
    const key = await ticketStorageKey(secret);
    const result = await this.ctx.storage.transaction(async txn => {
      const isNamedShard = this.ctx.id?.name !== undefined;
      let isShard = this.isShardCached || isNamedShard;
      if (!isShard && (await txn.get<boolean>(shardMarkerKey)) === true) {
        isShard = true;
      }
      if (isShard) {
        if (
          isNamedShard &&
          !this.isShardCached &&
          (await txn.get<boolean>(shardMarkerKey)) !== true
        ) {
          await txn.put<boolean>(shardMarkerKey, true);
        }
        // A shard holds many tickets at once: burn only the matching key and leave the
        // marker, alarm, and every sibling ticket untouched.
        const stored = await txn.get<TicketState>(key);
        if (stored !== undefined) await txn.delete(key);
        return {
          isShard: true,
          value: stored === undefined ? null : this.consumeResponse(stored, secret),
        };
      }

      // Legacy objects are single-use. The legacy slot stays authoritative when valid;
      // a malformed slot or missing keyed copy still lets a valid keyed ticket redeem.
      const legacy = await txn.get<TicketState>(legacyTicketKey);
      const legacyParsed = ticketStateSchema.safeParse(legacy);
      const chosen = legacyParsed.success ? legacy : await txn.get<TicketState>(key);
      await txn.delete(legacyTicketKey);
      await txn.delete(key);
      return { isShard: false, value: this.consumeResponse(chosen, secret) };
    });

    if (result.isShard) {
      this.isShardCached = true;
      if (this.expiryDb !== null) {
        this.expiryDb
          .delete(connectionTicketExpiry)
          .where(eq(connectionTicketExpiry.key, key))
          .run();
      }
      return result.value;
    }
    // `deleteAll()` also clears the SQLite metadata Cloudflare keeps for the object,
    // which a bare `delete()` left behind for every per-connect object.
    await Promise.all([this.ctx.storage.deleteAlarm(), this.ctx.storage.deleteAll()]);
    return result.value;
  }

  async alarm(): Promise<void> {
    this.invalidateAlarmCoverage();
    if (await this.resolveIsShard()) {
      await this.sweepShard();
      return;
    }

    const stored = await this.ctx.storage.get<TicketState>(legacyTicketKey);
    const parsed = ticketStateSchema.safeParse(stored);
    if (parsed.success) {
      if (parsed.data.expiresAt <= Date.now()) {
        await this.ctx.storage.deleteAll();
      } else {
        await this.armAlarm(parsed.data.expiresAt);
      }
      return;
    }

    // No usable legacy slot: keep the object alive only if a keyed ticket is still live.
    let nextExpiry: number | null = null;
    const page = await this.ctx.storage.list<TicketState>({ prefix: ticketKeyPrefix });
    for (const [, value] of page) {
      const keyed = ticketStateSchema.safeParse(value);
      if (keyed.success && keyed.data.expiresAt > Date.now()) {
        nextExpiry =
          nextExpiry === null ? keyed.data.expiresAt : Math.min(nextExpiry, keyed.data.expiresAt);
      }
    }
    if (nextExpiry !== null) {
      await this.armAlarm(nextExpiry);
      return;
    }
    await this.ctx.storage.deleteAll();
  }

  private async backfillExpiryIndexIfNeeded(db: DrizzleSqliteDODatabase): Promise<void> {
    const meta = db
      .select({ backfilled: connectionTicketExpiryMeta.backfilled })
      .from(connectionTicketExpiryMeta)
      .where(eq(connectionTicketExpiryMeta.id, 1))
      .get();
    if (meta?.backfilled === 1) return;

    const now = Date.now();
    let startAfter: string | undefined;
    while (true) {
      const page = await this.ctx.storage.list<TicketState>({
        prefix: ticketKeyPrefix,
        limit: STORAGE_LIST_PAGE_SIZE,
        ...(startAfter !== undefined ? { startAfter } : {}),
      });
      const pageExpired: string[] = [];
      let lastKey: string | undefined;
      for (const [key, value] of page) {
        lastKey = key;
        const parsed = ticketStateSchema.safeParse(value);
        if (parsed.success && parsed.data.expiresAt > now) {
          this.upsertExpiryRow(db, key, parsed.data.expiresAt);
        } else {
          pageExpired.push(key);
        }
      }
      if (pageExpired.length > 0) {
        await deleteConnectionTicketStorageKeysInBatches(this.ctx.storage, pageExpired);
        this.deleteExpiryRows(db, pageExpired);
      }
      if (page.size < STORAGE_LIST_PAGE_SIZE) break;
      startAfter = lastKey;
    }

    db.insert(connectionTicketExpiryMeta)
      .values({ id: 1, backfilled: 1 })
      .onConflictDoUpdate({
        target: connectionTicketExpiryMeta.id,
        set: { backfilled: 1 },
      })
      .run();
  }

  private async deleteExpiredIndexRows(db: DrizzleSqliteDODatabase, now: number): Promise<void> {
    while (true) {
      const expired = db
        .select({ key: connectionTicketExpiry.key })
        .from(connectionTicketExpiry)
        .where(lte(connectionTicketExpiry.expires_at, now))
        .orderBy(asc(connectionTicketExpiry.expires_at))
        .limit(EXPIRY_SWEEP_BATCH_SIZE)
        .all();
      if (expired.length === 0) return;
      const keys = expired.map(row => row.key);
      await deleteConnectionTicketStorageKeysInBatches(this.ctx.storage, keys);
      this.deleteExpiryRows(db, keys);
      if (expired.length < EXPIRY_SWEEP_BATCH_SIZE) return;
    }
  }

  private async sweepShard(): Promise<void> {
    const now = Date.now();
    const genBefore = this.mintGeneration;
    const db = await this.ensureExpiryIndexInitialized();
    await this.backfillExpiryIndexIfNeeded(db);
    await this.deleteExpiredIndexRows(db, now);

    const next = db
      .select({ expires_at: connectionTicketExpiry.expires_at })
      .from(connectionTicketExpiry)
      .orderBy(asc(connectionTicketExpiry.expires_at))
      .limit(1)
      .get();
    if (next !== undefined) {
      await this.armAlarm(connectionTicketSweepTarget(next.expires_at));
    } else {
      // Keep the shard and its marker warm; never `deleteAll()` a named shard.
      await this.clearAlarmIfIdle(genBefore);
    }
  }
}
