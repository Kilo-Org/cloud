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
  OVERFLOW_ACTOR,
  OVERFLOW_KEY_GLOB,
  collapsedOverflowDenial,
  denialKey,
  denialOperation,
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

type AppliedRow = { minute: string; key: string; count: number };

/** The denial bucket an applied ledger row belongs to, independent of its wire row key. */
type LedgerGroup = {
  channel: string;
  kind: string;
  operation: string;
  reason: string;
  actor: string;
};

/** Recovers the group of a named ledger key (`n:` plus its `denialKey` JSON array). */
function namedLedgerGroup(key: string): LedgerGroup | null {
  if (!key.startsWith('n:')) return null;
  let fields: unknown;
  try {
    fields = JSON.parse(key.slice(2));
  } catch {
    return null;
  }
  if (!Array.isArray(fields)) return null;
  const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
  const kind = typeof fields[0] === 'string' ? fields[0] : null;
  if (
    kind === 'token' ||
    kind === 'deploy_token' ||
    kind === 'github_app_token' ||
    kind === 'db_migration_lease'
  ) {
    const channel = text(fields[1]);
    const reason = text(fields[2]);
    const actor = text(fields[3]);
    let operation = '';
    if (kind === 'deploy_token' || kind === 'db_migration_lease') {
      const value = text(fields[4]);
      if (value === null) return null;
      operation = value;
    }
    if (channel === null || reason === null || actor === null) return null;
    return { channel, kind, operation, reason, actor };
  }
  const channel = text(fields[0]);
  const reason = text(fields[1]);
  const actor = text(fields[2]);
  if (channel === null || reason === null || actor === null) return null;
  return { channel, kind: 'bundle', operation: '', reason, actor };
}

function ledgerGroupKey(minute: string, group: LedgerGroup): string {
  return `${minute}\0${group.channel}\0${group.kind}\0${group.operation}\0${group.reason}\0${group.actor}`;
}

/** The group of an overflow wire row: its actor's bucket, ignoring caller ids and claims. */
function overflowLedgerGroup(minute: string, denial: Denial): string {
  const operation =
    denial.kind === 'deploy_token' || denial.kind === 'db_migration_lease'
      ? denialOperation(denial)
      : '';
  return ledgerGroupKey(minute, {
    channel: denial.channel,
    kind: denial.kind ?? 'bundle',
    operation,
    reason: denial.reason,
    actor: denial.actor,
  });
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
      const applied = new Map<string, AppliedRow>();
      // Retried batches can re-key a source row: `DenialBuffer` collapses per-actor overflow
      // rows into their bucket's actor-less row and converts named rows into per-actor overflow.
      // Retired ledger rows are grouped so a re-keyed row carries forward the count already
      // applied under its old key instead of applying the accumulated total again.
      const retiredOverflowByMinute = new Map<string, AppliedRow[]>();
      const retiredNamedByGroup = new Map<string, AppliedRow[]>();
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
        for (const row of rows) {
          const ledgerKey = `${row.minute}\0${row.key}`;
          applied.set(ledgerKey, row);
          if (merged.has(ledgerKey)) continue;
          if (row.key.startsWith('o:')) {
            const retired = retiredOverflowByMinute.get(row.minute) ?? [];
            retired.push(row);
            retiredOverflowByMinute.set(row.minute, retired);
          } else {
            const group = namedLedgerGroup(row.key);
            if (group === null) continue;
            const groupKey = ledgerGroupKey(row.minute, group);
            const retired = retiredNamedByGroup.get(groupKey) ?? [];
            retired.push(row);
            retiredNamedByGroup.set(groupKey, retired);
          }
        }
      }
      const superseded = new Set<string>();
      for (const { denial, count, overflow, minute, claimed, sourceKey } of merged.values()) {
        const appliedKey = `${claimed}\0${sourceKey}`;
        const exact = parsedBatchId === undefined ? undefined : applied.get(appliedKey);
        const isOverflow = overflow || HIGH_CARDINALITY_DENIAL_REASONS[denial.reason] === true;
        let already = exact?.count ?? 0;
        const consumed: AppliedRow[] = [];
        if (parsedBatchId !== undefined && exact === undefined && !isOverflow) {
          // A late duplicate of the pre-re-key named snapshot can arrive after the overflow
          // retry already committed. Its occurrences are a subset of the overflow row's count,
          // whether that row is the actor's own overflow row or its bucket's collapsed row.
          const overflowKeys = [
            `o:${overflowKey(denial)}`,
            `o:${overflowBucketPrefix(denial)}${OVERFLOW_ACTOR}`,
          ];
          const covered = (retiredOverflowByMinute.get(claimed) ?? []).some(
            candidate => overflowKeys.includes(candidate.key) && candidate.count >= count
          );
          if (covered) continue;
        }
        if (
          parsedBatchId !== undefined &&
          exact === undefined &&
          isOverflow &&
          denial.actor !== OVERFLOW_ACTOR
        ) {
          // A late duplicate of the per-actor snapshot can arrive after the collapsed retry
          // already committed. Its occurrences are a subset of the collapsed row's count.
          const collapsedKey = `o:${overflowBucketPrefix(denial)}${OVERFLOW_ACTOR}`;
          if (!merged.has(`${claimed}\0${collapsedKey}`)) {
            const collapsed = retiredOverflowByMinute
              .get(claimed)
              ?.find(candidate => candidate.key === collapsedKey);
            if (collapsed !== undefined && collapsed.count >= count) continue;
          }
        }
        if (parsedBatchId !== undefined && isOverflow) {
          for (const candidate of retiredNamedByGroup.get(overflowLedgerGroup(claimed, denial)) ??
            []) {
            const candidateKey = `${candidate.minute}\0${candidate.key}`;
            if (superseded.has(candidateKey)) continue;
            superseded.add(candidateKey);
            already += candidate.count;
            consumed.push(candidate);
          }
          if (denial.actor === OVERFLOW_ACTOR) {
            const prefix = `o:${overflowBucketPrefix(denial)}`;
            for (const candidate of retiredOverflowByMinute.get(claimed) ?? []) {
              if (!candidate.key.startsWith(prefix)) continue;
              const candidateKey = `${candidate.minute}\0${candidate.key}`;
              if (superseded.has(candidateKey)) continue;
              superseded.add(candidateKey);
              already += candidate.count;
              consumed.push(candidate);
            }
          }
        }
        const delta = count > already ? count - already : 0;
        if (parsedBatchId !== undefined) {
          for (const candidate of consumed) {
            this.#db
              .delete(schema.denialApplied)
              .where(
                and(
                  eq(schema.denialApplied.batchId, parsedBatchId),
                  eq(schema.denialApplied.minute, candidate.minute),
                  eq(schema.denialApplied.key, candidate.key)
                )
              )
              .run();
            applied.delete(`${candidate.minute}\0${candidate.key}`);
          }
          const storedCount = exact === undefined ? count : Math.max(exact.count, count);
          if (exact === undefined || storedCount !== exact.count) {
            this.#db
              .insert(schema.denialApplied)
              .values({
                batchId: parsedBatchId,
                minute: claimed,
                key: sourceKey,
                count: storedCount,
                appliedAt: now,
              })
              .onConflictDoUpdate({
                target: [
                  schema.denialApplied.batchId,
                  schema.denialApplied.minute,
                  schema.denialApplied.key,
                ],
                set: { count: storedCount, appliedAt: now },
              })
              .run();
          }
        }
        if (delta <= 0) continue;
        if (isOverflow) {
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
    const pruneMore = this.#pruneAppliedBatches(now);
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
    await this.#scheduleAlarm(Date.now(), failed, pruneMore);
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

  /**
   * Removes applied-batch watermarks past their retention window, bounded per alarm. Returns
   * whether expired rows remain, so a sustained ledger grows the alarm continues until drained.
   */
  #pruneAppliedBatches(now: number): boolean {
    const cutoff = now - DENIAL_BATCH_RETENTION_MS;
    const deleted = this.ctx.storage.sql
      .exec<{ key: string }>(
        'DELETE FROM denial_applied WHERE rowid IN (SELECT rowid FROM denial_applied WHERE applied_at < ? LIMIT ?) RETURNING key',
        cutoff,
        DENIAL_BATCH_PRUNE_LIMIT
      )
      .toArray();
    if (deleted.length < DENIAL_BATCH_PRUNE_LIMIT) return false;
    return (
      this.ctx.storage.sql
        .exec<{ present: number }>(
          'SELECT 1 AS present FROM denial_applied WHERE applied_at < ? LIMIT 1',
          cutoff
        )
        .toArray().length > 0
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

  async #scheduleAlarm(now: number, failed: boolean, pruneMore = false): Promise<void> {
    let target = this.#audit.nextAlarmAt(now, failed);
    if (pruneMore) {
      const pruneTarget = now + 1_000;
      target = target === null ? pruneTarget : Math.min(target, pruneTarget);
    }
    const oldest = this.#oldestWindow();
    if (oldest !== null) {
      const windowEnd = Date.parse(`${oldest}:00.000Z`) + MINUTE_MS + 1_000;
      const windowTarget = windowEnd > now ? windowEnd : now + (failed ? RELAY_RETRY_MS : 1_000);
      target = target === null ? windowTarget : Math.min(target, windowTarget);
    }
    await scheduleAlarmAt(this.ctx.storage, target);
  }
}
