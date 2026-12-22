import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, lt, ne, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { z } from 'zod';
import migrations from '../../drizzle.denial/migrations';
import {
  DenialCountsSchema,
  HIGH_CARDINALITY_DENIAL_REASONS,
  MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE,
  MAX_DISTINCT_PER_ACTOR_PER_MINUTE,
  OVERFLOW_KEY_GLOB,
  collapsedOverflowDenial,
  denialKey,
  isOverflowKey,
  overflowBucketPrefix,
  overflowBucketRange,
  overflowDenial,
  overflowKey,
  utcMinute,
  type Denial,
  type DenialCount,
} from '../audit/denials';
import { deniedEvent } from '../audit/events';
import { AuditLog, scheduleAlarmAt } from '../audit/log';
import {
  DENIAL_BATCH_PRUNE_LIMIT,
  DENIAL_BATCH_RETENTION_MS,
  DENIAL_FLUSH_PER_ALARM,
  RELAY_RETRY_MS,
} from '../constants';
import * as schema from '../db/denial-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { doCapabilityRefused } from './capability-auth';
import { ensureSchemaVersion, errorName } from './common';

type DenialDatabase = DrizzleSqliteDODatabase<typeof schema>;

/**
 * Distinct denials kept per minute. Further distinct ones in that minute only add to overflow
 * rows: one per channel, kind, operation, reason and actor, but at most
 * `MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE` actors per such bucket per minute, with
 * every further actor folded into the bucket's one actor-less row. With the finite reason
 * buckets of `MAX_OVERFLOW_KEYS`, a minute holds at most
 * `MAX_DISTINCT_PER_MINUTE + MAX_OVERFLOW_KEYS * (MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE + 1)`
 * rows, however many distinct actors flood it.
 */
export const MAX_DISTINCT_PER_MINUTE = 100;

const MINUTE_MS = 60 * 1000;

/** An isolate's count older than this is filed under the current minute instead. */
const MAX_CLAIMED_MINUTE_AGE_MS = 60 * MINUTE_MS;

/**
 * Files a count under the minute the isolate saw it in, so the event's `windowStart` is right.
 * A minute in the future or more than an hour back (a skewed or forged value) becomes the current
 * minute.
 */
function acceptedMinute(claimed: string, now: number): string {
  const current = utcMinute(now);
  const at = Date.parse(`${claimed}:00.000Z`);
  if (Number.isNaN(at) || claimed > current || now - at > MAX_CLAIMED_MINUTE_AGE_MS) return current;
  return claimed;
}

/** An isolate-generated opaque batch identifier; invalid input is refused with the counts. */
const BatchIdSchema = z.string().min(1).max(128);

/** The source row identity of one count, used only in the applied-batch ledger. */
function sourceRowKey(denial: Denial, overflow: boolean): string {
  return overflow || HIGH_CARDINALITY_DENIAL_REASONS[denial.reason] === true
    ? `o:${overflowKey(denial)}`
    : `n:${denialKey(denial)}`;
}

/**
 * One object per environment: the `sts:<environment>:denials` audit stream. Refused bundle reads,
 * tokens, deploy tokens, GitHub App tokens, DB migration leases and revokes from identified callers
 * arrive here, at most one call per request; identical denials merge per minute into one event with
 * a count, written by the alarm after the minute ends (`ai.kilo.sts.bundle.denied`,
 * `ai.kilo.sts.token.denied`, `ai.kilo.sts.deploy_token.denied`,
 * `ai.kilo.sts.github_app_token.denied`, `ai.kilo.sts.db_migration_lease.denied`). A stub can
 * call every prototype method, so everything but `record` and `alarm` is ECMAScript-private: no
 * caller writes a count past `record`'s validation.
 */
export class DenialDO extends DurableObject<Env> {
  readonly #config: StsConfig;
  readonly #db: DenialDatabase;
  readonly #audit: AuditLog;
  readonly #stream: string;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#stream = `sts:${this.#config.environment}:denials`;
    void ctx.blockConcurrencyWhile(async () => {
      await ensureSchemaVersion(ctx.storage, migrations.journal.entries.length, () =>
        migrate(this.#db, migrations)
      );
    });
  }

  /**
   * Adds counts merged in one isolate; identical denials merge again here per minute. When
   * `batchId` is present, each count is the cumulative total for its source row under that batch
   * and only the increase over what the batch already applied is added, so a retry after a slow
   * call committed past the caller's deadline is idempotent.
   */
  async record(
    raw: DenialCount[],
    capability?: string,
    batchId?: string
  ): Promise<{ ok: true } | { ok: false; reason: 'capability_refused' }> {
    if (
      await doCapabilityRefused(
        this.env,
        'DenialDO',
        'record',
        this.#config.environment,
        capability
      )
    ) {
      return { ok: false, reason: 'capability_refused' };
    }
    const counts = DenialCountsSchema.parse(raw);
    const parsedBatchId = batchId === undefined ? undefined : BatchIdSchema.parse(batchId);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      // Sum repeated source rows in this batch before comparing with the ledger: distinct
      // isolate rows can share one denial-object key (for example a caller named `overflow`
      // and a bucket's actor-less row).
      const merged = new Map<
        string,
        {
          denial: Denial;
          count: number;
          overflow: boolean;
          minute: string;
          claimed: string;
          sourceKey: string;
        }
      >();
      for (const { denial, count, overflow, minute: claimed } of counts) {
        const sourceKey = sourceRowKey(denial, overflow);
        const mergedKey = `${claimed}\0${sourceKey}`;
        const held = merged.get(mergedKey);
        if (held === undefined) {
          merged.set(mergedKey, {
            denial,
            count,
            overflow,
            minute: acceptedMinute(claimed, now),
            claimed,
            sourceKey,
          });
        } else {
          held.count += count;
        }
      }
      // Both maps are scoped to this synchronous batch and discarded on return.
      const distinctByMinute = new Map<
        string,
        { total: number; byActorChannel: Map<string, number> }
      >();
      const overflowBuckets = new Map<string, Set<string>>();
      const applied = new Map<string, number>();
      if (parsedBatchId !== undefined) {
        const rows = this.#db
          .select({
            minute: schema.denialApplied.minute,
            key: schema.denialApplied.key,
            count: schema.denialApplied.count,
          })
          .from(schema.denialApplied)
          .where(eq(schema.denialApplied.batchId, parsedBatchId))
          .all();
        for (const row of rows) applied.set(`${row.minute}\0${row.key}`, row.count);
      }
      for (const { denial, count, overflow, minute, claimed, sourceKey } of merged.values()) {
        const appliedKey = `${claimed}\0${sourceKey}`;
        const already = applied.get(appliedKey) ?? 0;
        if (count <= already) continue;
        const delta = count - already;
        if (parsedBatchId !== undefined) {
          applied.set(appliedKey, count);
          this.#db
            .insert(schema.denialApplied)
            .values({
              batchId: parsedBatchId,
              minute: claimed,
              key: sourceKey,
              count,
              appliedAt: now,
            })
            .onConflictDoUpdate({
              target: [
                schema.denialApplied.batchId,
                schema.denialApplied.minute,
                schema.denialApplied.key,
              ],
              set: { count, appliedAt: now },
            })
            .run();
        }
        if (overflow || HIGH_CARDINALITY_DENIAL_REASONS[denial.reason] === true) {
          this.#addOverflow(minute, denial, delta, overflowBuckets);
          continue;
        }
        const key = denialKey(denial);
        // One conditional write for a known denial; only a miss counts the minute's rows.
        if (this.#increment(minute, key, delta)) continue;
        let distinct = distinctByMinute.get(minute);
        if (distinct === undefined) {
          distinct = this.#namedDistinctIn(minute);
          distinctByMinute.set(minute, distinct);
        }
        const actorChannel = `${denial.actor}\0${denial.channel}`;
        const actorDistinct = distinct.byActorChannel.get(actorChannel) ?? 0;
        if (
          actorDistinct < MAX_DISTINCT_PER_ACTOR_PER_MINUTE &&
          distinct.total < MAX_DISTINCT_PER_MINUTE
        ) {
          this.#db.insert(schema.denialWindow).values({ minute, key, count: delta, denial }).run();
          distinct.total += 1;
          distinct.byActorChannel.set(actorChannel, actorDistinct + 1);
        } else {
          this.#addOverflow(minute, denial, delta, overflowBuckets);
        }
      }
    });
    await this.#scheduleAlarm(now, false);
    return { ok: true };
  }

  #addOverflow(
    minute: string,
    denial: Denial,
    count: number,
    overflowBuckets: Map<string, Set<string>>
  ): void {
    const collapsed = collapsedOverflowDenial(denial);
    const collapsedKey = overflowKey(collapsed);
    const actorKey = overflowKey(denial);
    let key = collapsedKey;
    if (actorKey !== collapsedKey) {
      const bucketKey = `${minute}\0${overflowBucketPrefix(denial)}`;
      let actors = overflowBuckets.get(bucketKey);
      if (actors === undefined) {
        // Load this bucket's per-actor keys once per batch; the primary key range excludes
        // the collapsed row, so the set's size is the bucket's per-actor count.
        const range = overflowBucketRange(denial);
        const rows = this.#db
          .select({ key: schema.denialWindow.key })
          .from(schema.denialWindow)
          .where(
            and(
              eq(schema.denialWindow.minute, minute),
              sql`${schema.denialWindow.key} >= ${range.start} AND ${schema.denialWindow.key} < ${range.end}`,
              ne(schema.denialWindow.key, collapsedKey)
            )
          )
          .all();
        actors = new Set(rows.map(row => row.key));
        overflowBuckets.set(bucketKey, actors);
      }
      if (
        actors.has(actorKey) ||
        actors.size < MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE
      ) {
        key = actorKey;
        actors.add(actorKey);
      }
    }
    this.#db
      .insert(schema.denialWindow)
      .values({
        minute,
        key,
        count,
        denial: key === collapsedKey ? collapsed : overflowDenial(denial),
      })
      .onConflictDoUpdate({
        target: [schema.denialWindow.minute, schema.denialWindow.key],
        set: { count: sql`${schema.denialWindow.count} + ${count}` },
      })
      .run();
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    this.#pruneAppliedBatches(now);
    let failed = !(await this.#flushClosedWindows(now));
    try {
      await this.#audit.relay(this.#stream);
    } catch (error) {
      failed = true;
      console.warn('sts: denial audit relay failed; rows stay for the next alarm', {
        reason: errorName(error),
      });
    }
    this.#audit.pruneIfDue(now);
    await this.#scheduleAlarm(Date.now(), failed);
  }

  /**
   * Writes one event per merged row of every minute that has ended, at most
   * `DENIAL_FLUSH_PER_ALARM` rows: a flood that closed thousands of windows leaves the rest for
   * the next alarm instead of running this one past its budget. Returns false when an append
   * failed; that row stays for the next alarm.
   */
  async #flushClosedWindows(now: number): Promise<boolean> {
    let flushed = true;
    const closed = this.#db
      .select()
      .from(schema.denialWindow)
      .where(lt(schema.denialWindow.minute, utcMinute(now)))
      .orderBy(asc(schema.denialWindow.minute), asc(schema.denialWindow.key))
      .limit(DENIAL_FLUSH_PER_ALARM)
      .all();
    for (const row of closed) {
      const window = {
        environment: this.#config.environment,
        count: row.count,
        windowStart: `${row.minute}:00.000Z`,
        overflow: isOverflowKey(row.key),
      };
      const denial = row.denial;
      try {
        const append = await this.#audit.prepareAppend(this.#stream, [deniedEvent(window, denial)]);
        this.ctx.storage.transactionSync(() => {
          append();
          const sameWindow = and(
            eq(schema.denialWindow.minute, row.minute),
            eq(schema.denialWindow.key, row.key)
          );
          // A delayed record() may have added to this closed window during audit preparation.
          const deleted = this.#db
            .delete(schema.denialWindow)
            .where(and(sameWindow, eq(schema.denialWindow.count, row.count)))
            .returning({ key: schema.denialWindow.key })
            .get();
          if (deleted === undefined) {
            this.#db
              .update(schema.denialWindow)
              .set({ count: sql`${schema.denialWindow.count} - ${row.count}` })
              .where(sameWindow)
              .run();
          }
        });
      } catch (error) {
        console.error('sts: denial audit append failed; the row stays for the next alarm', {
          reason: errorName(error),
        });
        flushed = false;
      }
    }
    return flushed;
  }

  /** Adds `count` to the minute's row for `key`; false when the minute holds no such row. */
  #increment(minute: string, key: string, count: number): boolean {
    return (
      this.#db
        .update(schema.denialWindow)
        .set({ count: sql`${schema.denialWindow.count} + ${count}` })
        .where(and(eq(schema.denialWindow.minute, minute), eq(schema.denialWindow.key, key)))
        .returning({ key: schema.denialWindow.key })
        .get() !== undefined
    );
  }

  /**
   * Named rows in one minute, counted once per batch: the minute's total and per
   * actor-and-channel counts (the minute's rows are few).
   */
  #namedDistinctIn(minute: string): {
    total: number;
    byActorChannel: Map<string, number>;
  } {
    const rows = this.#db
      .select({ denial: schema.denialWindow.denial })
      .from(schema.denialWindow)
      .where(
        and(
          eq(schema.denialWindow.minute, minute),
          sql`${schema.denialWindow.key} NOT GLOB ${OVERFLOW_KEY_GLOB}`
        )
      )
      .all();
    const byActorChannel = new Map<string, number>();
    for (const { denial } of rows) {
      const actorChannel = `${denial.actor}\0${denial.channel}`;
      byActorChannel.set(actorChannel, (byActorChannel.get(actorChannel) ?? 0) + 1);
    }
    return { total: rows.length, byActorChannel };
  }

  /** Removes applied-batch watermarks past their retention window, bounded per alarm. */
  #pruneAppliedBatches(now: number): void {
    this.ctx.storage.sql.exec(
      'DELETE FROM denial_applied WHERE rowid IN (SELECT rowid FROM denial_applied WHERE applied_at < ? LIMIT ?)',
      now - DENIAL_BATCH_RETENTION_MS,
      DENIAL_BATCH_PRUNE_LIMIT
    );
  }

  /** The oldest minute with an open window, or null when none is open. */
  #oldestWindow(): string | null {
    return (
      this.#db
        .select({ minute: schema.denialWindow.minute })
        .from(schema.denialWindow)
        .orderBy(asc(schema.denialWindow.minute))
        .limit(1)
        .get()?.minute ?? null
    );
  }

  async #scheduleAlarm(now: number, failed: boolean): Promise<void> {
    let target = this.#audit.nextAlarmAt(now, failed);
    const oldest = this.#oldestWindow();
    if (oldest !== null) {
      const windowEnd = Date.parse(`${oldest}:00.000Z`) + MINUTE_MS + 1_000;
      const windowTarget = windowEnd > now ? windowEnd : now + (failed ? RELAY_RETRY_MS : 1_000);
      target = target === null ? windowTarget : Math.min(target, windowTarget);
    }
    await scheduleAlarmAt(this.ctx.storage, target);
  }
}
