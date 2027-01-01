import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, lt, ne, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle.denial/migrations';
import {
  DenialCountsSchema,
  MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE,
  MAX_DISTINCT_PER_ACTOR_PER_MINUTE,
  collapsedOverflowDenial,
  denialKey,
  isHighCardinalityDenial,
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
import { AlarmTracker, AuditLog } from '../audit/log';
import { DENIAL_FLUSH_PER_ALARM, RELAY_RETRY_MS } from '../constants';
import * as schema from '../db/denial-schema';
import { readConfig, type Env, type StsConfig } from '../env';
import { doCapabilityRefused } from './capability-auth';
import { AlarmRuns, ensureSchemaVersion, errorName } from './common';

type DenialDatabase = DrizzleSqliteDODatabase<typeof schema>;
type DenialWindowRow = typeof schema.denialWindow.$inferSelect;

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

/** Closed windows one alarm flushes per SQLite transaction and audit preparation. */
export const DENIAL_FLUSH_CHUNK_SIZE = 50;

const MINUTE_MS = 60 * 1000;

/** An isolate's count older than this is filed under the current minute instead. */
const MAX_CLAIMED_MINUTE_AGE_MS = 60 * MINUTE_MS;

/** Milliseconds at which a minute's window can be flushed: the minute end plus a 1s grace. */
function windowEndAt(minute: string): number {
  return Date.parse(`${minute}:00.000Z`) + MINUTE_MS + 1_000;
}

/** When the alarm should fire for the earliest open window. */
function windowAlarmAt(windowEnd: number, now: number, failed: boolean): number {
  return windowEnd > now ? windowEnd : now + (failed ? RELAY_RETRY_MS : 1_000);
}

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
  readonly #alarm: AlarmTracker;
  readonly #stream: string;
  /** The earliest open window's flush time, or null when no window is open in this isolate. */
  #earliestWindowEnd: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#db = drizzle(ctx.storage, { schema });
    this.#audit = new AuditLog(ctx.storage, env.AUDIT_QUEUE);
    this.#alarm = new AlarmTracker(ctx.storage);
    this.#stream = `sts:${this.#config.environment}:denials`;
    void ctx.blockConcurrencyWhile(async () => {
      await ensureSchemaVersion(ctx.storage, migrations.journal.entries.length, () =>
        migrate(this.#db, migrations)
      );
    });
  }

  /** Adds counts merged in one isolate; identical denials merge again here per minute. */
  async record(
    raw: DenialCount[],
    capability?: string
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
    const now = Date.now();
    const earliestMinute = this.ctx.storage.transactionSync(() => {
      // Merge duplicate (minute, key) entries in first-appearance order, so each row is written
      // once and cap decisions see the whole batch in the order it arrived.
      const merged = new Map<
        string,
        { minute: string; denial: Denial; count: number; overflow: boolean }
      >();
      let earliest: string | null = null;
      for (const { denial, count, overflow, minute: claimed } of counts) {
        const minute = acceptedMinute(claimed, now);
        if (earliest === null || minute < earliest) earliest = minute;
        const isOverflow = overflow || isHighCardinalityDenial(denial);
        const key = isOverflow ? overflowKey(denial) : denialKey(denial);
        const batchKey = `${minute}\0${key}`;
        const existing = merged.get(batchKey);
        if (existing !== undefined) {
          existing.count += count;
        } else {
          merged.set(batchKey, { minute, denial, count, overflow: isOverflow });
        }
      }
      // Both maps are scoped to this synchronous batch and discarded on return.
      const distinctByMinute = new Map<
        string,
        { total: number; byActorChannel: Map<string, number> }
      >();
      const overflowBuckets = new Map<string, Set<string>>();
      for (const { minute, denial, count, overflow } of merged.values()) {
        if (overflow) {
          this.#addOverflow(minute, denial, count, overflowBuckets);
          continue;
        }
        const key = denialKey(denial);
        // One conditional write for a known denial; only a miss counts the minute's rows.
        if (this.#increment(minute, key, count)) continue;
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
          this.#db.insert(schema.denialWindow).values({ minute, key, count, denial }).run();
          distinct.total += 1;
          distinct.byActorChannel.set(actorChannel, actorDistinct + 1);
        } else {
          this.#addOverflow(minute, denial, count, overflowBuckets);
        }
      }
      return earliest;
    });
    const windowEnd = windowEndAt(earliestMinute ?? utcMinute(now));
    const earliestWindowEnd =
      this.#earliestWindowEnd === null ? windowEnd : Math.min(this.#earliestWindowEnd, windowEnd);
    this.#earliestWindowEnd = earliestWindowEnd;
    await this.#alarm.scheduleAt(windowAlarmAt(earliestWindowEnd, now, false));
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
      // An actor row already written in this minute needs only its count added, not a bucket scan.
      if (this.#increment(minute, actorKey, count)) return;
      const bucketKey = `${minute}\0${overflowBucketPrefix(denial)}`;
      let actors = overflowBuckets.get(bucketKey);
      if (actors === undefined) {
        // Load this bucket's per-actor keys once per batch; the key prefix range includes
        // the collapsed row, which the explicit inequality filter below excludes, so the set's
        // size is the bucket's per-actor count.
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

  readonly #alarmRuns = new AlarmRuns();

  alarm(): Promise<void> {
    return this.#alarmRuns.run(() => this.#runAlarm());
  }

  async #runAlarm(): Promise<void> {
    this.#alarm.clear();
    const now = Date.now();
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
    for (let offset = 0; offset < closed.length; offset += DENIAL_FLUSH_CHUNK_SIZE) {
      const chunk = closed.slice(offset, offset + DENIAL_FLUSH_CHUNK_SIZE);
      if (chunk.length === 1) {
        if (!(await this.#attemptFlush(chunk))) flushed = false;
        continue;
      }
      if (await this.#attemptFlush(chunk)) continue;
      // A multi-row chunk failed as a whole: retry its rows individually so healthy siblings
      // still commit and only the failing rows stay for the next alarm.
      for (const row of chunk) {
        if (!(await this.#attemptFlush([row]))) flushed = false;
      }
    }
    return flushed;
  }

  /** Builds and commits one bounded group of rows, or returns false without logging the chunk. */
  async #attemptFlush(rows: DenialWindowRow[]): Promise<boolean> {
    try {
      const append = await this.#audit.prepareAppend(
        this.#stream,
        rows.map(row => {
          const window = {
            environment: this.#config.environment,
            count: row.count,
            windowStart: `${row.minute}:00.000Z`,
            overflow: isOverflowKey(row.key),
          };
          return deniedEvent(window, row.denial);
        })
      );
      this.ctx.storage.transactionSync(() => {
        append();
        for (const row of rows) this.#removeFlushed(row);
      });
      return true;
    } catch (error) {
      if (rows.length === 1) {
        console.error('sts: denial audit append failed; the row stays for the next alarm', {
          reason: errorName(error),
        });
      }
      return false;
    }
  }

  /** Deletes a flushed row, or subtracts its audited count when a late record() added more. */
  #removeFlushed(row: DenialWindowRow): void {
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
   * Named rows in one minute, aggregated in SQLite once per batch: the minute's total and
   * per actor-and-channel counts. Named keys start with `[`, so the primary-key range
   * `['[', '\\')` excludes overflow rows without scanning their JSON payloads in JavaScript.
   */
  #namedDistinctIn(minute: string): {
    total: number;
    byActorChannel: Map<string, number>;
  } {
    const rows = this.#db
      .select({
        actor: sql<string>`json_extract(${schema.denialWindow.denial}, '$.actor')`,
        channel: sql<string>`json_extract(${schema.denialWindow.denial}, '$.channel')`,
        count: sql<number>`count(*)`,
      })
      .from(schema.denialWindow)
      .where(
        and(
          eq(schema.denialWindow.minute, minute),
          sql`${schema.denialWindow.key} >= '[' AND ${schema.denialWindow.key} < '\\'`
        )
      )
      .groupBy(
        sql`json_extract(${schema.denialWindow.denial}, '$.actor')`,
        sql`json_extract(${schema.denialWindow.denial}, '$.channel')`
      )
      .all();
    let total = 0;
    const byActorChannel = new Map<string, number>();
    for (const { actor, channel, count } of rows) {
      total += count;
      const actorChannel = `${actor}\0${channel}`;
      byActorChannel.set(actorChannel, (byActorChannel.get(actorChannel) ?? 0) + count);
    }
    return { total, byActorChannel };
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
      const windowEnd = windowEndAt(oldest);
      this.#earliestWindowEnd = windowEnd;
      const windowTarget = windowAlarmAt(windowEnd, now, failed);
      target = target === null ? windowTarget : Math.min(target, windowTarget);
    } else {
      this.#earliestWindowEnd = null;
    }
    if (target !== null) await this.#alarm.replaceAt(target);
  }
}
