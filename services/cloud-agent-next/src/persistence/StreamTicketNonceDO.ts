import { DurableObject } from 'cloudflare:workers';
import { asc, lte, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import type { Env } from '../types.js';
import migrations from './stream-ticket-nonce/drizzle/migrations';
import { streamTicketNonces } from './stream-ticket-nonce/sqlite-schema.js';

/**
 * Extra retention beyond the ticket's expiry so a replay that was validated
 * just before `exp` cannot observe erased nonce state.
 */
export const STREAM_TICKET_NONCE_ALARM_GRACE_MS = 60_000;

/** Minimum spacing between sweeps of a shard once it has expired rows to collect. */
export const STREAM_TICKET_NONCE_SWEEP_INTERVAL_MS = 60_000;

/** Fixed pool of warm Durable Object instances that hold nonce rows. */
export const STREAM_TICKET_NONCE_SHARD_COUNT = 32;

/**
 * FNV-1a hashes a nonce to one of the fixed shard names. The shard pool is
 * warm and bounded, and `shard:` names cannot collide with legacy UUID-named
 * per-nonce Durable Objects.
 */
export function streamTicketNonceShardName(nonce: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < nonce.length; index += 1) {
    hash ^= nonce.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `shard:${(hash >>> 0) % STREAM_TICKET_NONCE_SHARD_COUNT}`;
}

function purgeAtMsFor(expiresAtMs: number, now: number): number | null {
  if (!Number.isFinite(expiresAtMs) || now >= expiresAtMs) return null;
  const purgeAtMs = expiresAtMs + STREAM_TICKET_NONCE_ALARM_GRACE_MS;
  return Number.isSafeInteger(purgeAtMs) ? purgeAtMs : null;
}

function createPreparedStatements(db: DrizzleSqliteDODatabase) {
  return {
    insertNonce: db
      .insert(streamTicketNonces)
      .values({
        nonce: sql.placeholder('nonce'),
        purge_at_ms: sql.placeholder('purgeAtMs'),
      })
      .onConflictDoNothing()
      .returning({ nonce: streamTicketNonces.nonce })
      .prepare(),
    deleteExpired: db
      .delete(streamTicketNonces)
      .where(lte(streamTicketNonces.purge_at_ms, sql.placeholder('now')))
      .prepare(),
    selectNextPurge: db
      .select({ purge_at_ms: streamTicketNonces.purge_at_ms })
      .from(streamTicketNonces)
      .orderBy(asc(streamTicketNonces.purge_at_ms))
      .limit(1)
      .prepare(),
  };
}

/**
 * One-time nonce consumer for stream/terminal tickets.
 *
 * Each nonce is an unguessable UUID minted inside a signed JWT. Nonces are
 * sharded onto a small fixed pool of warm Durable Object instances; within a
 * shard the first use of a nonce is the only successful one: `consume()`
 * atomically inserts the row and returns true, or returns false on replay.
 */
export class StreamTicketNonceDO extends DurableObject<Env> {
  private readonly db: DrizzleSqliteDODatabase;
  private readonly statements: ReturnType<typeof createPreparedStatements>;
  private readonly initialized: Promise<void>;
  private ready = false;
  private scheduledAlarmAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    this.statements = createPreparedStatements(this.db);
    this.initialized = ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      this.scheduledAlarmAt = await ctx.storage.getAlarm();
      this.ready = true;
    });
  }

  async consume(nonce: string, expiresAtMs: number): Promise<boolean> {
    if (typeof nonce !== 'string' || nonce.length === 0) return false;
    const purgeAtMs = purgeAtMsFor(expiresAtMs, Date.now());
    if (purgeAtMs === null) return false;

    if (!this.ready) {
      await this.initialized;
    }

    // Coalesce the sweep: only arm when this shard has no pending alarm, and
    // finish arming before the insert so an alarm failure never spends a ticket.
    if (this.scheduledAlarmAt === null) {
      await this.ctx.storage.setAlarm(purgeAtMs);
      this.scheduledAlarmAt = purgeAtMs;
    }

    return this.statements.insertNonce.values({ nonce, purgeAtMs }).length > 0;
  }

  async alarm(): Promise<void> {
    if (!this.ready) {
      await this.initialized;
    }
    const now = Date.now();
    this.statements.deleteExpired.run({ now });

    const remaining = this.statements.selectNextPurge.get();

    if (remaining !== undefined) {
      const nextAlarmAt = Math.max(
        remaining.purge_at_ms,
        now + STREAM_TICKET_NONCE_SWEEP_INTERVAL_MS
      );
      await this.ctx.storage.setAlarm(nextAlarmAt);
      this.scheduledAlarmAt = nextAlarmAt;
      return;
    }

    // Legacy pre-sharding per-nonce DOs still hold a KV `used` marker with no
    // SQLite rows. Their pending alarms fire here, so erase them entirely.
    // Warm shards keep their migrated SQLite schema.
    const legacyUsed = await this.ctx.storage.get('used');
    if (legacyUsed !== undefined) {
      await this.ctx.storage.deleteAll();
      this.scheduledAlarmAt = null;
      return;
    }

    await this.ctx.storage.deleteAlarm();
    this.scheduledAlarmAt = null;
  }
}

export function getStreamTicketNonceDOStub(env: Env, nonce: string) {
  const doId = env.STREAM_TICKET_NONCE_DO.idFromName(streamTicketNonceShardName(nonce));
  return env.STREAM_TICKET_NONCE_DO.get(doId);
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
  if (typeof nonce !== 'string' || nonce.length === 0) return false;
  if (purgeAtMsFor(expiresAtMs, Date.now()) === null) return false;
  return getStreamTicketNonceDOStub(env, nonce).consume(nonce, expiresAtMs);
}
