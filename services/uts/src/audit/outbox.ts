import { AuditEventSchema } from '@kilocode/sts-contracts';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { maintainAttestationRows } from '../attest/statements';
import { maintainSignInRows } from '../bff/session-maintenance';
import { IdentityStoreError, TRANSACTION_LOCK_TIMEOUT, type IdentityStore } from '../db/client';

import { auditEvents, auditRelayWatermarks } from '../db/schema';
import { maintainOAuthRows, maintainThirdPartyClients } from '../grants/maintenance';
import { maintainProviderSignInRows } from '../signin/providers/maintenance';
import { maintainSubjectOperationRows } from '../subjects/maintenance-store';
import type { AdvanceAndReadResult, AuditOutbox, OutboxRead, ShardWatermark } from './relay';

export const AuditEventRowSchema = z.strictObject({
  id: z.bigint(),
  txid: z.bigint(),
  shard: z.number().int().min(0).max(7),
  created_at: z.date(),
  event_id: z.uuid(),
  event_type: z.string(),
  account_id: z.string().nullable(),
  event: AuditEventSchema,
});

/**
 * The relay's read for one shard: rows past the shard's watermark whose transaction is below the
 * oldest open transaction, in (`txid`, `id`) order, each with the watermark it was read against.
 * The watermark drives the inner query, so the row comparison is the index condition on every
 * partition's (`shard`, `txid`, `id`) index and the read never touches a relayed row
 * (`test/db/audit-maintenance.test.ts` checks the plan).
 *
 * A row whose transaction is below the horizon is final, and every row that commits later has a
 * transaction id at or above that horizon, so no later row can sort before a row this read
 * returned. A repeated read past the same watermark therefore starts with the same rows.
 */
/**
 * The relay's read for one shard plus the waiting probe in one statement: the probe runs only
 * in the `CASE` branch where no eligible row came back, so an idle alarm costs one round trip
 * instead of two. The anchor keeps one row (with null event columns) when nothing is eligible.
 * `RELAY_READ` below is this exact statement with `$1`/`$2` placeholders, so the plan tests
 * (`test/db/audit-maintenance.test.ts`, `test/db/privileges.test.ts`) exercise the SQL
 * production executes, not a copy of it.
 */
function relayReadWithWaiting(shard: number | SQL, limit: number | SQL) {
  return sql`
  WITH watermark AS (
    SELECT shard, last_txid, last_id, last_seq FROM ${auditRelayWatermarks} WHERE shard = ${shard}
  ),
  eligible AS (
    SELECT event.id, event.txid, event.event
    FROM watermark
    CROSS JOIN LATERAL (
      SELECT candidate.id, candidate.txid, candidate.event
      FROM ${auditEvents} AS candidate
      WHERE candidate.shard = watermark.shard
        AND (candidate.txid, candidate.id) > (watermark.last_txid, watermark.last_id)
        AND candidate.txid < pg_snapshot_xmin(pg_current_snapshot())
      ORDER BY candidate.txid, candidate.id
      LIMIT ${limit}
    ) AS event
  )
  SELECT watermark.last_seq AS watermark_seq, event.id, event.txid, event.event,
    CASE WHEN event.id IS NOT NULL THEN false
    ELSE (
      SELECT waiting_candidate.id
      FROM ${auditEvents} AS waiting_candidate
      WHERE waiting_candidate.shard = watermark.shard
        AND (waiting_candidate.txid, waiting_candidate.id) > (watermark.last_txid, watermark.last_id)
      ORDER BY waiting_candidate.txid, waiting_candidate.id
      LIMIT 1
    ) IS NOT NULL
    END AS waiting_behind_horizon
  FROM watermark
  LEFT JOIN eligible AS event ON true
  ORDER BY event.txid, event.id`;
}

export const RELAY_READ = new PgDialect().sqlToQuery(
  relayReadWithWaiting(sql.raw('$1'), sql.raw('$2'))
).sql;

/**
 * The relay's watermark advance and next batch read in one autocommit statement. The watermark
 * read drives the `LATERAL` batch read, so its row comparison is the index condition on every
 * partition's (`shard`, `txid`, `id`) index and the read never touches a relayed row
 * (`test/db/audit-maintenance.test.ts` checks the plan). `ADVANCE_AND_READ` below is this exact
 * statement with placeholders: `$1` the lock timeout, `$2` the shard, `$3`-`$5` the target
 * watermark, `$6` the sequence number the move starts from, and `$7` the batch size.
 *
 * `lock_timeout` is armed when the lock wait begins, so setting it in the same statement bounds
 * the watermark update. `statement_timeout` is not set here: PostgreSQL arms it when a statement
 * starts, so an in-statement `set_config` would only affect later statements; the login roles
 * default it to 5 s (`migrations/0000_roles.sql`).
 */
function advanceAndReadStatement(
  lockTimeout: string | SQL,
  shard: number | SQL,
  fromSeq: string | SQL,
  to: { txid: string | SQL; id: string | SQL; seq: string | SQL },
  limit: number | SQL
) {
  return sql`
  WITH bounded AS MATERIALIZED (
    SELECT pg_catalog.set_config('lock_timeout', ${lockTimeout}, true) AS lock_timeout
  ),
  cur AS MATERIALIZED (
    SELECT shard, last_seq, pg_snapshot_xmin(pg_current_snapshot()) AS horizon
    FROM ${auditRelayWatermarks}
    WHERE shard = ${shard}
  ),
  target AS (
    SELECT ${to.txid}::xid8 AS txid, ${to.id}::bigint AS id, ${to.seq}::bigint AS seq
  ),
  moved AS (
    UPDATE ${auditRelayWatermarks} AS watermark
    SET last_txid = target.txid, last_id = target.id, last_seq = target.seq
    FROM bounded, cur, target
    WHERE watermark.shard = cur.shard
      AND watermark.last_seq = ${fromSeq}
      AND target.txid < cur.horizon
    RETURNING watermark.shard, watermark.last_txid, watermark.last_id, watermark.last_seq
  ),
  readable AS (
    SELECT moved.shard, moved.last_txid, moved.last_id, moved.last_seq AS moved_seq,
      event.id, event.txid, event.event
    FROM moved
    LEFT JOIN LATERAL (
      SELECT candidate.id, candidate.txid, candidate.event
      FROM ${auditEvents} AS candidate
      WHERE candidate.shard = moved.shard
        AND (candidate.txid, candidate.id) > (moved.last_txid, moved.last_id)
        AND candidate.txid < pg_snapshot_xmin(pg_current_snapshot())
      ORDER BY candidate.txid, candidate.id
      LIMIT ${limit}
    ) AS event ON true
  )
  SELECT
    cur.last_seq AS current_seq,
    cur.horizon,
    readable.moved_seq,
    readable.id,
    readable.txid,
    readable.event,
    CASE WHEN readable.id IS NOT NULL THEN false
    WHEN readable.last_txid IS NULL THEN false
    ELSE (
      SELECT waiting_candidate.id
      FROM ${auditEvents} AS waiting_candidate
      WHERE waiting_candidate.shard = readable.shard
        AND (waiting_candidate.txid, waiting_candidate.id) > (readable.last_txid, readable.last_id)
      ORDER BY waiting_candidate.txid, waiting_candidate.id
      LIMIT 1
    ) IS NOT NULL
    END AS waiting_behind_horizon
  FROM (SELECT 1) AS anchor
  LEFT JOIN cur ON true
  LEFT JOIN readable ON true
  ORDER BY readable.txid, readable.id`;
}

export const ADVANCE_AND_READ = new PgDialect().sqlToQuery(
  advanceAndReadStatement(
    sql.raw('$1'),
    sql.raw('$2'),
    sql.raw('$6'),
    { txid: sql.raw('$3'), id: sql.raw('$4'), seq: sql.raw('$5') },
    sql.raw('$7')
  )
).sql;

const CombinedWaitingSchema = z.looseObject({ waiting_behind_horizon: z.boolean() });

/**
 * One relay-read row: only the columns the relay consumes (`id`, `txid`, the validated
 * `event` envelope, the watermark it was read against, and the waiting probe). The full
 * table row remains `AuditEventRowSchema` above for `SELECT *` readers and the drift test.
 */
export const RelayReadRowSchema = z.strictObject({
  id: z.bigint(),
  txid: z.bigint(),
  event: AuditEventSchema,
  watermark_seq: z.bigint(),
  waiting_behind_horizon: z.boolean(),
});

const DecimalBigint = z
  .string()
  .regex(/^\d+$/)
  .transform(value => BigInt(value));
const DrizzleRelayReadRowSchema = RelayReadRowSchema.extend({
  id: DecimalBigint,
  txid: DecimalBigint,
  watermark_seq: DecimalBigint,
});
const ReturnedBigint = z.union([z.bigint(), DecimalBigint]);
const AdvanceAndReadRowSchema = z.strictObject({
  current_seq: ReturnedBigint.nullable(),
  horizon: ReturnedBigint.nullable(),
  moved_seq: ReturnedBigint.nullable(),
  id: ReturnedBigint.nullable(),
  txid: ReturnedBigint.nullable(),
  event: AuditEventSchema.nullable(),
  waiting_behind_horizon: z.boolean(),
});

function invalidWatermark() {
  return new IdentityStoreError('permanent', {
    sqlState: '22023',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

/**
 * Each shard's first unrelayed row by (`txid`, `id`), committed or held back behind the horizon,
 * and its age. The first row in that order is the one the relay waits for, so its age is how long
 * the shard has been held up. For each of the 8 shards it is a merge of one index probe per
 * partition (today, the 7 days ahead and up to 7 old days, about 15), each starting after the
 * watermark, so a run reads about 120 index pages and no relayed row
 * (`test/db/audit-maintenance.test.ts` checks the plan).
 */
export const UNRELAYED_AGE = `SELECT watermark.shard,
    extract(epoch FROM now() - first_unrelayed.created_at)::float8 AS age_seconds
  FROM uts.audit_relay_watermarks AS watermark
  CROSS JOIN LATERAL (
    SELECT candidate.created_at
    FROM uts.audit_events AS candidate
    WHERE candidate.shard = watermark.shard
      AND (candidate.txid, candidate.id) > (watermark.last_txid, watermark.last_id)
    ORDER BY candidate.txid, candidate.id
    LIMIT 1
  ) AS first_unrelayed
  ORDER BY watermark.shard`;

const MAINTAIN_AUDIT_PARTITIONS =
  'SELECT action, partition_name FROM uts.maintain_audit_partitions()';

/** How many of the partitions for today and the next 7 UTC days exist. */
const PARTITION_RUNWAY = `SELECT count(*)::integer AS days
  FROM generate_series(0, 7) AS ahead
  WHERE to_regclass(format(
    'uts.%I',
    'audit_events_' || to_char((now() AT TIME ZONE 'UTC')::date + ahead, 'YYYYMMDD')
  )) IS NOT NULL`;

/**
 * The row-maintenance functions the minute cron calls, each of which deletes at most a batch of
 * each kind per call and returns one `(kind, deleted)` row per kind.
 */
const ROW_MAINTENANCE = {
  sign_in_rows: maintainSignInRows,
  subject_operation_rows: maintainSubjectOperationRows,
  attestation_rows: maintainAttestationRows,
  oauth_rows: maintainOAuthRows,
  third_party_client_rows: maintainThirdPartyClients,
} as const;

export type RowMaintenance =
  | keyof typeof ROW_MAINTENANCE
  | 'provider_sign_in_rows'
  | 'runtime_delegations'
  | 'bot_runtime_delegations';

/** Ends every UTS session whose transaction passed 30 seconds; one row per ended session. */
const END_LONG_TRANSACTIONS = `SELECT pid, login,
    extract(epoch FROM now() - transaction_started_at)::double precision AS age_seconds
  FROM uts.end_long_transactions()`;

const ShardAgeSchema = z.strictObject({
  shard: z.number().int().min(0).max(7),
  age_seconds: z.number(),
});
const PartitionStepSchema = z.strictObject({
  action: z.enum(['created', 'truncated', 'dropped', 'kept_unrelayed']),
  partition_name: z.string(),
});
const RunwaySchema = z.strictObject({ days: z.number().int() });
const OAuthStepSchema = z.strictObject({ kind: z.string(), deleted: z.number().int() });

export type PartitionStep = z.output<typeof PartitionStepSchema>;
export type OAuthStep = z.output<typeof OAuthStepSchema>;
export type ShardAge = { shard: number; ageSeconds: number };

type AdvanceRow = {
  current_seq: string | bigint | null;
  horizon: string | bigint;
  moved_seq: string | bigint | null;
};

type AdvanceAndReadRow = z.output<typeof AdvanceAndReadRowSchema>;

/** The relay's outbox port over the identity store. */
export function identityStoreOutbox(store: IdentityStore): AuditOutbox {
  return {
    async read(shard: number, limit: number): Promise<OutboxRead> {
      const { rows } = await store.drizzle(db =>
        db.execute<Record<string, unknown>>(relayReadWithWaiting(shard, limit))
      );
      const first = rows[0];
      if (first === undefined || first.id === null) {
        return {
          status: 'empty',
          waitingBehindHorizon:
            first === undefined ? false : CombinedWaitingSchema.parse(first).waiting_behind_horizon,
        };
      }
      const events = rows.map(row => DrizzleRelayReadRowSchema.parse(row));
      return {
        status: 'rows',
        watermarkSeq: events[0].watermark_seq,
        rows: events.map(row => ({
          txid: row.txid,
          id: row.id,
          event: row.event,
        })),
      };
    },
    async advance(shard: number, fromSeq: bigint, to: ShardWatermark): Promise<boolean> {
      // One autocommit statement keeps the 1 s `lock_timeout` bound on the watermark row without a
      // BEGIN/COMMIT pair on Hyperdrive; the lock timer is armed when a lock wait begins, so
      // `bounded` bounds the update. The statement runs under the login role's default 5 s
      // `statement_timeout` (`migrations/0000_roles.sql`): an in-statement `set_config` would only
      // affect later statements. `bounded` is MATERIALIZED so it runs before the update is planned
      // into the join; `cur` snapshots the watermark and horizon for classification, and the
      // conditional `UPDATE` rechecks `last_seq` on the locked row version itself, so a concurrent
      // move still loses the compare-and-set. The guard trigger also checks the horizon, exact row
      // count and forward tuple against the row, even for direct SQL and older callers.
      const { rows } = await store.drizzle(db =>
        db.execute<AdvanceRow>(sql`
        WITH bounded AS MATERIALIZED (
          SELECT pg_catalog.set_config('lock_timeout', ${TRANSACTION_LOCK_TIMEOUT}, true) AS lock_timeout
        ),
        cur AS MATERIALIZED (
          SELECT last_seq, pg_snapshot_xmin(pg_current_snapshot()) AS horizon
          FROM ${auditRelayWatermarks}
          WHERE shard = ${shard}
        ),
        moved AS (
          UPDATE ${auditRelayWatermarks} AS watermark
          SET last_txid = ${to.txid.toString()}::xid8, last_id = ${to.id.toString()}, last_seq = ${to.seq.toString()}
          FROM bounded
          WHERE watermark.shard = ${shard}
            AND watermark.last_seq = ${fromSeq.toString()}
            AND ${to.txid.toString()}::xid8 < pg_snapshot_xmin(pg_current_snapshot())
          RETURNING watermark.last_seq
        )
        SELECT
          (SELECT last_seq FROM cur) AS current_seq,
          (SELECT horizon FROM cur) AS horizon,
          (SELECT last_seq FROM moved) AS moved_seq
      `)
      );
      const row = rows[0];
      if (row === undefined || row.current_seq === null) throw invalidWatermark();
      if (row.moved_seq !== null) return true;
      if (BigInt(row.current_seq) !== fromSeq) return false;
      if (to.txid >= BigInt(row.horizon)) throw invalidWatermark();
      return false;
    },
    async advanceAndRead(
      shard: number,
      fromSeq: bigint,
      to: ShardWatermark,
      limit: number
    ): Promise<AdvanceAndReadResult> {
      // Same bounded autocommit advance as above, with the next batch read (and the waiting probe
      // when nothing is eligible) joined to the RETURNING row so it runs only when the watermark
      // actually moved. The LATERAL read keeps `RELAY_READ`'s (shard, txid, id) index condition and
      // horizon check.
      const { rows } = await store.drizzle(db =>
        db.execute<AdvanceAndReadRow>(
          advanceAndReadStatement(
            TRANSACTION_LOCK_TIMEOUT,
            shard,
            fromSeq.toString(),
            { txid: to.txid.toString(), id: to.id.toString(), seq: to.seq.toString() },
            limit
          )
        )
      );
      const parsed = rows.map(row => AdvanceAndReadRowSchema.parse(row));
      const first = parsed[0];
      if (first === undefined || first.current_seq === null) throw invalidWatermark();
      if (first.moved_seq === null) {
        if (first.current_seq !== fromSeq) return { moved: false };
        if (first.horizon === null || to.txid >= first.horizon) throw invalidWatermark();
        return { moved: false };
      }
      if (first.id === null) {
        return {
          moved: true,
          read: { status: 'empty', waitingBehindHorizon: first.waiting_behind_horizon },
        };
      }
      const readRows = parsed.map(row => {
        if (row.id === null || row.txid === null || row.event === null) throw invalidWatermark();
        return { txid: row.txid, id: row.id, event: row.event };
      });
      return {
        moved: true,
        read: { status: 'rows', watermarkSeq: first.moved_seq, rows: readRows },
      };
    },
  };
}

export async function unrelayedAges(store: IdentityStore): Promise<ShardAge[]> {
  const { rows } = await store.drizzle(db => db.execute(sql.raw(UNRELAYED_AGE)));
  return rows.map(values => {
    const row = ShardAgeSchema.parse(values);
    return { shard: row.shard, ageSeconds: row.age_seconds };
  });
}

export async function maintainAuditPartitions(store: IdentityStore): Promise<PartitionStep[]> {
  return await store.rows({ text: MAINTAIN_AUDIT_PARTITIONS, values: [] }, PartitionStepSchema);
}

export async function partitionRunwayDays(store: IdentityStore): Promise<number> {
  const { rows } = await store.drizzle(db => db.execute(sql.raw(PARTITION_RUNWAY)));
  return rows[0] ? RunwaySchema.parse(rows[0]).days : 0;
}

const expireRuntimeRows = {
  runtime_delegations: sql`delete from uts.runtime_delegations where id in (
    select id from uts.runtime_delegations where deadline <= now()
    order by deadline limit 5000 for update skip locked
  )`,
  bot_runtime_delegations: sql`delete from uts.bot_runtime_delegations where id in (
    select id from uts.bot_runtime_delegations where deadline <= now()
    order by deadline limit 5000 for update skip locked
  )`,
  bot_runtime_stops: sql`delete from uts.bot_runtime_stops where (environment, id) in (
    select environment, id from uts.bot_runtime_stops where expires_at <= now()
    order by expires_at limit 5000 for update skip locked
  )`,
};

/** One call of a row-maintenance function. */
export async function maintainRows(
  store: IdentityStore,
  which: RowMaintenance
): Promise<OAuthStep[]> {
  if (which === 'provider_sign_in_rows') {
    return maintainProviderSignInRows(store);
  }
  if (which === 'runtime_delegations' || which === 'bot_runtime_delegations') {
    return store.transaction(async tx => {
      const { rowCount } = await tx.execute(expireRuntimeRows[which]);
      const steps: OAuthStep[] = [{ kind: which, deleted: rowCount ?? 0 }];
      if (which === 'bot_runtime_delegations') {
        const stops = await tx.execute(expireRuntimeRows.bot_runtime_stops);
        steps.push({ kind: 'bot_runtime_stops', deleted: stops.rowCount ?? 0 });
      }
      return steps;
    });
  }
  return store.transaction(ROW_MAINTENANCE[which]);
}

const EndedSessionSchema = z.strictObject({
  pid: z.number().int(),
  login: z.string(),
  age_seconds: z.number(),
});
export type EndedSession = z.output<typeof EndedSessionSchema>;

/** Ends UTS sessions whose transaction passed 30 seconds (`uts.end_long_transactions`). */
export async function endLongTransactions(store: IdentityStore): Promise<EndedSession[]> {
  return await store.rows({ text: END_LONG_TRANSACTIONS, values: [] }, EndedSessionSchema);
}
