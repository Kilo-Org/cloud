import { DurableObject } from 'cloudflare:workers';
import { and, asc, eq, gte, lt, ne, sql } from 'drizzle-orm';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../../drizzle.denial/migrations';
import {
  DenialCountsSchema,
  HIGH_CARDINALITY_DENIAL_REASONS,
  MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE,
  MAX_DISTINCT_PER_ACTOR_PER_MINUTE,
  denialKey,
  overflowDenial,
  overflowKey,
  utcMinute,
  type Denial,
  type DenialCount,
} from '../audit/denials';
import { deniedEvent } from '../audit/events';
import { AuditLog, scheduleAlarmAt } from '../audit/log';
import { DENIAL_FLUSH_PER_ALARM, RELAY_RETRY_MS } from '../constants';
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
    for (const { denial, count, overflow, minute: claimed } of counts) {
      const minute = acceptedMinute(claimed, now);
      if (overflow || HIGH_CARDINALITY_DENIAL_REASONS[denial.reason] === true) {
        this.#addOverflow(minute, denial, count);
        continue;
      }
      const key = denialKey(denial);
      // One conditional write for a known denial; only a miss counts the minute's rows.
      if (this.#increment(minute, key, count)) continue;
      if (
        this.#distinctForActorIn(minute, denial.actor, denial.channel) <
          MAX_DISTINCT_PER_ACTOR_PER_MINUTE &&
        this.#distinctIn(minute) < MAX_DISTINCT_PER_MINUTE
      ) {
        this.#db.insert(schema.denialWindow).values({ minute, key, count, denial }).run();
      } else {
        this.#addOverflow(minute, denial, count);
      }
    }
    await this.#scheduleAlarm(now, false);
    return { ok: true };
  }

  #addOverflow(minute: string, denial: Denial, count: number): void {
    const collapsed = overflowDenial({ ...denial, actor: 'overflow' });
    const key = this.#overflowRowKey(minute, denial, overflowKey(collapsed));
    this.#db
      .insert(schema.denialWindow)
      .values({
        minute,
        key,
        count,
        denial: key === overflowKey(collapsed) ? collapsed : overflowDenial(denial),
      })
      .onConflictDoUpdate({
        target: [schema.denialWindow.minute, schema.denialWindow.key],
        set: { count: sql`${schema.denialWindow.count} + ${count}` },
      })
      .run();
  }

  /**
   * The overflow row `denial` counts into this minute: its own per-actor row while one exists or
   * the bucket still holds fewer than the actor cap, else the bucket's actor-less row. The
   * actor-less row (`actor: 'overflow'`) is named by the same key shape with that actor, so the
   * bucket prefix is the actor key without its trailing actor segment.
   */
  #overflowRowKey(minute: string, denial: Denial, collapsedKey: string): string {
    const actorKey = overflowKey(denial);
    if (actorKey === collapsedKey) return actorKey;
    // Exact probe on the (minute, key) primary key: an existing per-actor row needs no count.
    const exists = this.#db
      .select({ key: schema.denialWindow.key })
      .from(schema.denialWindow)
      .where(and(eq(schema.denialWindow.minute, minute), eq(schema.denialWindow.key, actorKey)))
      .get();
    if (exists !== undefined) return actorKey;
    // Count only this bucket's per-actor rows on the primary key. The bucket prefix ends in
    // ':'; incrementing that last byte to ';' bounds exactly the strings with the prefix
    // (`:` is the only byte in [':', ';')), so no other bucket's rows enter the range.
    const bucketPrefix = actorKey.slice(0, actorKey.length - denial.actor.length - 1) + ':';
    const bucketUpperBound = `${bucketPrefix.slice(0, -1)};`;
    const count =
      this.#db
        .select({ count: sql<number>`count(*)` })
        .from(schema.denialWindow)
        .where(
          and(
            eq(schema.denialWindow.minute, minute),
            gte(schema.denialWindow.key, bucketPrefix),
            lt(schema.denialWindow.key, bucketUpperBound),
            ne(schema.denialWindow.key, collapsedKey)
          )
        )
        .get()?.count ?? 0;
    if (count < MAX_DISTINCT_OVERFLOW_ACTORS_PER_BUCKET_PER_MINUTE) {
      return actorKey;
    }
    return collapsedKey;
  }

  async alarm(): Promise<void> {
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
    for (const row of closed) {
      const window = {
        environment: this.#config.environment,
        count: row.count,
        windowStart: `${row.minute}:00.000Z`,
        overflow: row.key.startsWith('overflow:'),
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

  /** Named rows one actor holds in a minute on one channel (the minute's rows are few). */
  #distinctForActorIn(minute: string, actor: string, channel: Denial['channel']): number {
    return this.#db
      .select({ denial: schema.denialWindow.denial })
      .from(schema.denialWindow)
      .where(
        and(
          eq(schema.denialWindow.minute, minute),
          sql`${schema.denialWindow.key} NOT GLOB 'overflow:*'`
        )
      )
      .all()
      .filter(row => row.denial.actor === actor && row.denial.channel === channel).length;
  }

  #distinctIn(minute: string): number {
    return (
      this.#db
        .select({ count: sql<number>`count(*)` })
        .from(schema.denialWindow)
        .where(
          and(
            eq(schema.denialWindow.minute, minute),
            sql`${schema.denialWindow.key} NOT GLOB 'overflow:*'`
          )
        )
        .get()?.count ?? 0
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
