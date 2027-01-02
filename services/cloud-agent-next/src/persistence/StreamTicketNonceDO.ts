import { DurableObject } from 'cloudflare:workers';
import { asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { isStalePastAlarm, shouldReplaceAlarm, withCallScope } from '@kilocode/worker-utils';
import { UTS_TICKET_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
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

/** Maximum number of expired nonce rows removed by a single shard alarm sweep. */
export const STREAM_TICKET_NONCE_SWEEP_BATCH_SIZE = 5_000;

/** Fixed pool of warm Durable Object instances that hold nonce rows. */
export const STREAM_TICKET_NONCE_SHARD_COUNT = 32;

/**
 * How long after a shard is first used the previous per-nonce Durable Object
 * layout may still be serving traffic during a global rollout.
 */
export const STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS = 10 * 60_000;

/** Deadline for the single legacy per-nonce mirror RPC during the rollout window. */
export const STREAM_TICKET_NONCE_LEGACY_MIRROR_TIMEOUT_MS = 5_000;

/** Total time a shard must mirror consumes into legacy per-nonce objects. */
const STREAM_TICKET_NONCE_LEGACY_COEXISTENCE_MS =
  STREAM_TICKET_NONCE_LEGACY_ROLLOUT_WINDOW_MS + UTS_TICKET_LIFETIME_SECONDS * 1000;

/** Persisted per-shard cutoff so future deployments never reopen the rollout window. */
const STREAM_TICKET_NONCE_LEGACY_DEADLINE_KEY = 'legacy_rollout_deadline_ms';

export type StreamTicketNonceConsumeResult = {
  consumed: boolean;
  legacyRolloutDeadlineMs: number;
};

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

/**
 * Atomically claims a nonce in the legacy per-nonce layout (KV `used` marker
 * plus cleanup alarm). Previous Worker versions call single-argument
 * `consume(expiresAtMs)` on the object named after the nonce and expect a
 * boolean, so this legacy path must never migrate the object to SQLite.
 */
async function claimLegacyNonce(
  storage: DurableObjectStorage,
  expiresAtMs: number
): Promise<boolean> {
  if (!Number.isFinite(expiresAtMs) || Date.now() >= expiresAtMs) {
    return false;
  }
  // Arm before the write: if the object is evicted between the transaction
  // and the alarm write, the used marker would otherwise never be reclaimed.
  const purgeAt = expiresAtMs + STREAM_TICKET_NONCE_ALARM_GRACE_MS;
  if (shouldReplaceAlarm(await storage.getAlarm(), purgeAt)) {
    await storage.setAlarm(purgeAt);
  }
  return storage.transaction(async txn => {
    const used = await txn.get('used');
    if (used !== undefined) return false;
    await txn.put('used', { usedAt: Date.now() });
    return true;
  });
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
    deleteNonce: db
      .delete(streamTicketNonces)
      .where(eq(streamTicketNonces.nonce, sql.placeholder('nonce')))
      .prepare(),
    deleteExpired: db
      .delete(streamTicketNonces)
      .where(
        inArray(
          streamTicketNonces.nonce,
          db
            .select({ nonce: streamTicketNonces.nonce })
            .from(streamTicketNonces)
            .where(lte(streamTicketNonces.purge_at_ms, sql.placeholder('now')))
            .orderBy(asc(streamTicketNonces.purge_at_ms))
            .limit(sql.placeholder('limit'))
        )
      )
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
  private initialization: Promise<void> | null = null;
  private ready = false;
  private scheduledAlarmAt: number | null = null;
  private legacyRolloutDeadlineMs: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { logger: false });
    this.statements = createPreparedStatements(this.db);
  }

  /**
   * Shard initialization is deferred until a shard operation runs: legacy
   * per-nonce objects share this class and must never be migrated to SQLite,
   * and `ctx.id.name` is unavailable when an evicted object wakes for an alarm.
   */
  private ensureShardInitialized(): Promise<void> {
    if (this.initialization === null) {
      this.initialization = (async () => {
        await migrate(this.db, migrations);
        const existing = await this.ctx.storage.getAlarm();
        this.scheduledAlarmAt = isStalePastAlarm(existing) ? null : existing;
        this.legacyRolloutDeadlineMs = await loadOrCreateLegacyRolloutDeadline(this.ctx.storage);
        this.ready = true;
      })().catch(error => {
        this.initialization = null;
        throw error;
      });
    }
    return this.initialization;
  }

  /**
   * One-time consume for both layouts during the rollout. Shard callers pass
   * `(nonce, expiresAtMs)` and receive the shard result. Previous Worker
   * versions pass single-argument `(expiresAtMs)` to legacy per-nonce objects
   * and expect a boolean, so a non-string first argument keeps the legacy KV
   * `used` marker contract and never migrates the object to SQLite.
   */
  async consume(expiresAtMs: number): Promise<boolean>;
  async consume(nonce: string, expiresAtMs: number): Promise<StreamTicketNonceConsumeResult>;
  async consume(
    nonceOrExpiresAtMs: string | number,
    maybeExpiresAtMs?: number
  ): Promise<boolean | StreamTicketNonceConsumeResult> {
    if (typeof nonceOrExpiresAtMs !== 'string') {
      return claimLegacyNonce(this.ctx.storage, nonceOrExpiresAtMs);
    }
    const purgeAtMs = purgeAtMsFor(maybeExpiresAtMs ?? Number.NaN, Date.now());
    if (nonceOrExpiresAtMs.length === 0 || purgeAtMs === null) {
      return { consumed: false, legacyRolloutDeadlineMs: 0 };
    }
    const nonce = nonceOrExpiresAtMs;

    if (!this.ready) {
      await this.ensureShardInitialized();
    }

    // Coalesce the sweep: only arm when this shard has no pending alarm, and
    // finish arming before the insert so an alarm failure never spends a ticket.
    if (this.scheduledAlarmAt === null || isStalePastAlarm(this.scheduledAlarmAt)) {
      await this.ctx.storage.setAlarm(purgeAtMs);
      this.scheduledAlarmAt = purgeAtMs;
    }

    return {
      consumed: this.statements.insertNonce.values({ nonce, purgeAtMs }).length > 0,
      legacyRolloutDeadlineMs: this.legacyRolloutDeadlineMs ?? 0,
    };
  }

  async release(nonce: string): Promise<void> {
    if (typeof nonce !== 'string' || nonce.length === 0) return;
    if (!this.ready) {
      await this.ensureShardInitialized();
    }
    this.statements.deleteNonce.run({ nonce });
  }

  async alarm(): Promise<void> {
    // An alarm that fails part-way must not leave the warm cache claiming an
    // alarm is still pending: clear it before any storage work or re-arming.
    this.scheduledAlarmAt = null;
    if (!this.ready) {
      // Determine legacy vs. shard state from durable storage rather than
      // `ctx.id.name`, which is undefined when an evicted object wakes for its
      // alarm. Legacy per-nonce objects own only a KV `used` marker; shards
      // persist their rollout deadline before arming any alarm.
      const [legacyUsed, rolloutDeadline] = await Promise.all([
        this.ctx.storage.get('used'),
        this.ctx.storage.get<number>(STREAM_TICKET_NONCE_LEGACY_DEADLINE_KEY),
      ]);
      if (legacyUsed !== undefined || rolloutDeadline === undefined) {
        await this.ctx.storage.deleteAll();
        return;
      }
      await this.ensureShardInitialized();
      // The fired alarm must not be resurrected into the warm cache by init.
      this.scheduledAlarmAt = null;
    }
    const now = Date.now();
    this.statements.deleteExpired.run({ now, limit: STREAM_TICKET_NONCE_SWEEP_BATCH_SIZE });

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

    await this.ctx.storage.deleteAlarm();
    this.scheduledAlarmAt = null;
  }
}

export function getStreamTicketNonceDOStub(env: Env, nonce: string) {
  const doId = env.STREAM_TICKET_NONCE_DO.idFromName(streamTicketNonceShardName(nonce));
  return env.STREAM_TICKET_NONCE_DO.get(doId);
}

async function loadOrCreateLegacyRolloutDeadline(storage: DurableObjectStorage): Promise<number> {
  const stored = await storage.get<number>(STREAM_TICKET_NONCE_LEGACY_DEADLINE_KEY);
  if (typeof stored === 'number' && Number.isFinite(stored)) return stored;
  const deadline = Date.now() + STREAM_TICKET_NONCE_LEGACY_COEXISTENCE_MS;
  await storage.put(STREAM_TICKET_NONCE_LEGACY_DEADLINE_KEY, deadline);
  return deadline;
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
  const now = Date.now();
  if (purgeAtMsFor(expiresAtMs, now) === null) return false;
  const shardStub = getStreamTicketNonceDOStub(env, nonce);
  const { consumed, legacyRolloutDeadlineMs } = await shardStub.consume(nonce, expiresAtMs);
  if (!consumed) return false;

  // During the bounded one-time rollout window, mirror the shard claim into the
  // legacy per-nonce layout. Tickets minted after the legacy layout stopped
  // serving (and every ticket after the persisted deadline) skip this entirely.
  if (now >= legacyRolloutDeadlineMs || expiresAtMs > legacyRolloutDeadlineMs) return true;
  // Call the legacy single-argument `consume(expiresAtMs)` entry point, not a
  // new method: an old-code legacy object only implements that shape, and a
  // missing method RPC here would reject a ticket whose shard row was already
  // inserted.
  const legacyStub = env.STREAM_TICKET_NONCE_DO.get(
    env.STREAM_TICKET_NONCE_DO.idFromName(nonce)
  ) as unknown as { consume(expiresAtMs: number): Promise<boolean> };
  try {
    return await withCallScope(
      { deadlineAt: Date.now() + STREAM_TICKET_NONCE_LEGACY_MIRROR_TIMEOUT_MS },
      () => legacyStub.consume(expiresAtMs)
    );
  } catch (error) {
    try {
      await withCallScope(
        { deadlineAt: Date.now() + STREAM_TICKET_NONCE_LEGACY_MIRROR_TIMEOUT_MS },
        () => shardStub.release(nonce)
      );
    } catch {
      // Preserve the original legacy mirror failure; rollback is best-effort.
    }
    throw error;
  }
}
