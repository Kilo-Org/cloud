import {
  AUDIT_SHARD_COUNT,
  AuditEventSchema,
  UtsAuditEventSourceSchema,
} from '@kilocode/sts-contracts';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { z } from 'zod';
import { maintainAttestationRows } from '../attest/statements';
import { maintainSignInRows } from '../bff/session-maintenance';
import {
  IdentityStoreError,
  TRANSACTION_LOCK_TIMEOUT,
  type IdentityStore,
  type UtsDb,
} from '../db/client';

import { auditEvents, auditRelayWatermarks } from '../db/schema';
import { tryLockWorkspaceSidebarGrants } from '../exchange/workspace-grant-locks';
import { maintainOAuthRows, maintainThirdPartyClients } from '../grants/maintenance';
import { maintainProviderSignInRows } from '../signin/providers/maintenance';
import { maintainSubjectOperationRows } from '../subjects/maintenance-store';
import type { AuditOutbox, OutboxRead, ShardWatermark } from './relay';
import { ROW_MAINTENANCE_BATCH } from './row-maintenance';

export const AuditEventRowSchema = z.strictObject({
  id: z.bigint(),
  txid: z.bigint(),
  shard: z
    .number()
    .int()
    .min(0)
    .max(AUDIT_SHARD_COUNT - 1),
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
 * (`test/db/audit-maintenance.test.ts`, `test/db/privileges-roles.test.ts`) exercise the SQL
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
  SELECT watermark.last_seq AS watermark_seq, event.id, event.txid, event.event::text AS event,
    event.event ->> 'source' AS source,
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

const CombinedWaitingSchema = z.looseObject({ waiting_behind_horizon: z.boolean() });

/**
 * UTS sources `AuditEventSchema` accepts. The table check also admits the retired `staging`
 * source, so the relay rejects any other source here before sending the row.
 */
const AuditEventSource = UtsAuditEventSourceSchema;

/**
 * Audit event JSON text from the `jsonb` column (`jsonb::text` is always valid JSON). The
 * table's insert checks validate its structure, and the source check rejects any source
 * `AuditEventSchema` does not accept.
 */
const EventJsonText = z.string().min(1);

/**
 * One relay-read row: only the columns the relay consumes (`id`, `txid`, the raw event JSON
 * text and its source, the watermark it was read against, and the waiting probe). The full table
 * row remains `AuditEventRowSchema` above for `SELECT *` readers and the drift test.
 */
export const RelayReadRowSchema = z.strictObject({
  id: z.bigint(),
  txid: z.bigint(),
  event: EventJsonText,
  source: AuditEventSource,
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

// Days beyond today the runway counts. Migration 0002 fixes maintain_audit_partitions() to the
// same 7-day lead; `test/db/audit-relay.test.ts` pins both together so a change here cannot leave
// the alert ahead of the partitions the database creates.
export const PARTITION_LEAD_DAYS = 7;
const PARTITION_RUNWAY = `SELECT count(*)::integer AS days
  FROM generate_series(0, ${PARTITION_LEAD_DAYS}) AS ahead
  WHERE to_regclass(format('uts.%I', 'audit_events_' || to_char(
    (now() AT TIME ZONE 'UTC')::date + ahead, 'YYYYMMDD'))) IS NOT NULL`;

/** Ends every UTS session whose transaction passed 30 seconds; one row per ended session. */
const END_LONG_TRANSACTIONS = `SELECT pid, login,
    extract(epoch FROM now() - transaction_started_at)::double precision AS age_seconds
  FROM uts.end_long_transactions()`;

const ShardAgeSchema = z.strictObject({
  shard: z
    .number()
    .int()
    .min(0)
    .max(AUDIT_SHARD_COUNT - 1),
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

type AdvanceAndReadRow = AdvanceRow & {
  id: string | bigint | null;
  txid: string | bigint | null;
  event: unknown;
  source: unknown;
  waiting_behind_horizon: boolean;
};

/**
 * The single-statement bound: a `MATERIALIZED` CTE sets the statement-local lock timeout, and
 * the `UPDATE` joins it so the setting is applied before the watermark row lock is taken. The
 * setting ends with the autocommit statement, so it never leaks onto the connection. Relation
 * locks are acquired by the executor before the CTE runs; the caller's operation deadline bounds
 * that path, while the relay's contended row lock stays within `TRANSACTION_LOCK_TIMEOUT`.
 */
const BOUNDED_LOCK_TIMEOUT = sql`bounds AS MATERIALIZED (
  SELECT set_config('lock_timeout', ${TRANSACTION_LOCK_TIMEOUT}, true) AS lock_timeout
)`;

const DIALECT = new PgDialect();

/**
 * Both watermark moves are compiled once: the relay runs the same statements for every shard and
 * batch, so recompiling these large templates on every batch would cost more than the round trips
 * they save. Placeholder values bind the per-call shard, sequence and row values.
 */
const ADVANCE_QUERY = DIALECT.sqlToQuery(sql`
  WITH ${BOUNDED_LOCK_TIMEOUT},
  cur AS (
    SELECT last_seq, pg_snapshot_xmin(pg_current_snapshot()) AS horizon
    FROM ${auditRelayWatermarks}
    WHERE shard = ${sql.placeholder('shard')}
  ),
  moved AS (
    UPDATE ${auditRelayWatermarks} AS watermark
    SET last_txid = ${sql.placeholder('txid')}::xid8,
        last_id = ${sql.placeholder('id')},
        last_seq = ${sql.placeholder('seq')}
    FROM bounds
    WHERE watermark.shard = ${sql.placeholder('shard')}
      AND watermark.last_seq = ${sql.placeholder('fromSeq')}
      AND ${sql.placeholder('txid')}::xid8 < pg_snapshot_xmin(pg_current_snapshot())
    RETURNING watermark.last_seq
  )
  SELECT
    (SELECT last_seq FROM cur) AS current_seq,
    (SELECT horizon FROM cur) AS horizon,
    (SELECT last_seq FROM moved) AS moved_seq
`);

const ADVANCE_AND_READ_QUERY = DIALECT.sqlToQuery(sql`
  WITH ${BOUNDED_LOCK_TIMEOUT},
  cur AS (
    SELECT last_seq, pg_snapshot_xmin(pg_current_snapshot()) AS horizon
    FROM ${auditRelayWatermarks}
    WHERE shard = ${sql.placeholder('shard')}
  ),
  moved AS (
    UPDATE ${auditRelayWatermarks} AS watermark
    SET last_txid = ${sql.placeholder('txid')}::xid8,
        last_id = ${sql.placeholder('id')},
        last_seq = ${sql.placeholder('seq')}
    FROM bounds
    WHERE watermark.shard = ${sql.placeholder('shard')}
      AND watermark.last_seq = ${sql.placeholder('fromSeq')}
      AND ${sql.placeholder('txid')}::xid8 < pg_snapshot_xmin(pg_current_snapshot())
    RETURNING watermark.last_txid, watermark.last_id, watermark.last_seq
  ),
  batch AS (
    SELECT event.id, event.txid, event.event
    FROM moved
    CROSS JOIN LATERAL (
      SELECT candidate.id, candidate.txid, candidate.event
      FROM ${auditEvents} AS candidate
      WHERE candidate.shard = ${sql.placeholder('shard')}
        AND (candidate.txid, candidate.id) > (moved.last_txid, moved.last_id)
        AND candidate.txid < pg_snapshot_xmin(pg_current_snapshot())
      ORDER BY candidate.txid, candidate.id
      LIMIT ${sql.placeholder('limit')}
    ) AS event
  )
  SELECT
    cur.last_seq AS current_seq,
    cur.horizon,
    moved.last_seq AS moved_seq,
    batch.id, batch.txid, batch.event::text AS event,
    batch.event ->> 'source' AS source,
    CASE
      WHEN batch.id IS NOT NULL THEN false
      WHEN moved.last_seq IS NULL THEN false
      ELSE (
        SELECT waiting_candidate.id
        FROM ${auditEvents} AS waiting_candidate
        WHERE waiting_candidate.shard = ${sql.placeholder('shard')}
          AND (waiting_candidate.txid, waiting_candidate.id) > (moved.last_txid, moved.last_id)
        ORDER BY waiting_candidate.txid, waiting_candidate.id
        LIMIT 1
      ) IS NOT NULL
    END AS waiting_behind_horizon
  FROM cur
  LEFT JOIN moved ON true
  LEFT JOIN batch ON true
  ORDER BY batch.txid, batch.id
`);

type PreparedRowQuery<Row> = {
  execute(values: Record<string, unknown>): Promise<{ rows: Row[] }>;
};

type PreparedQueries = {
  advance: PreparedRowQuery<AdvanceRow>;
  advanceAndRead: PreparedRowQuery<AdvanceAndReadRow>;
};

const preparedQueries = new WeakMap<UtsDb, PreparedQueries>();

/** Lazily prepares both statements once per request database handle. */
function preparedFor(db: UtsDb): PreparedQueries {
  let queries = preparedQueries.get(db);
  if (queries === undefined) {
    const session = db._.session;
    queries = {
      advance: session.prepareQuery(
        ADVANCE_QUERY,
        undefined,
        undefined,
        false
      ) as unknown as PreparedRowQuery<AdvanceRow>,
      advanceAndRead: session.prepareQuery(
        ADVANCE_AND_READ_QUERY,
        undefined,
        undefined,
        false
      ) as unknown as PreparedRowQuery<AdvanceAndReadRow>,
    };
    preparedQueries.set(db, queries);
  }
  return queries;
}

const DrizzleRelayEventRowSchema = z.object({
  id: DecimalBigint,
  txid: DecimalBigint,
  event: EventJsonText,
  source: AuditEventSource,
});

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
      // One bounded autocommit statement replaces the multi-statement transaction: the
      // `MATERIALIZED` CTE sets the 1 s `lock_timeout` on the watermark row without `BEGIN`/
      // `COMMIT` round trips, `cur` snapshots the watermark and horizon for classification, and
      // the conditional `UPDATE` rechecks `last_seq` on the locked row version itself, so a
      // concurrent move still loses the compare-and-set. The guard trigger also checks the
      // horizon, exact row count and forward tuple against the row, even for direct SQL and
      // older callers.
      const { rows } = await store.drizzle(async db =>
        preparedFor(db).advance.execute({
          shard,
          txid: to.txid.toString(),
          id: to.id.toString(),
          seq: to.seq.toString(),
          fromSeq: fromSeq.toString(),
        })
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
    ): Promise<OutboxRead | false> {
      // The move and the next batch read share one statement: `moved` returns the new watermark,
      // and the lateral read plus waiting probe are keyed from those returned values rather than
      // the table's (pre-update) snapshot. The final `ORDER BY` preserves the oldest-first batch
      // order that makes the last row the watermark maximum. The batch only runs from `moved`, so
      // a lost compare-and-set does no event work and is classified exactly like `advance`.
      const { rows } = await store.drizzle(async db =>
        preparedFor(db).advanceAndRead.execute({
          shard,
          txid: to.txid.toString(),
          id: to.id.toString(),
          seq: to.seq.toString(),
          fromSeq: fromSeq.toString(),
          limit,
        })
      );
      const first = rows[0];
      if (first === undefined || first.current_seq === null) throw invalidWatermark();
      if (first.moved_seq === null) {
        if (BigInt(first.current_seq) !== fromSeq) return false;
        if (to.txid >= BigInt(first.horizon)) throw invalidWatermark();
        return false;
      }
      const watermarkSeq = DecimalBigint.parse(first.moved_seq);
      if (first.id === null) {
        return {
          status: 'empty',
          waitingBehindHorizon: first.waiting_behind_horizon,
        };
      }
      const events = rows.map(row => DrizzleRelayEventRowSchema.parse(row));
      return {
        status: 'rows',
        watermarkSeq,
        rows: events.map(row => ({
          txid: row.txid,
          id: row.id,
          event: row.event,
        })),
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

// A sidebar grant is evictable only once both its own `expires_at` and the parent deadline it
// was clamped to have elapsed; the delete guard enforces the same bound. Share this predicate
// between the batch lock and its tombstone backfill.
const sidebarGrantExpired = sql`expires_at <= now() and (
  case
    when jsonb_typeof(parent_binding -> 'deadline') = 'number'
    then to_timestamp((parent_binding ->> 'deadline')::double precision)
    else expires_at + interval '24 hours'
  end
) <= now()`;

const expireRuntimeRows = {
  runtime_delegations: sql`delete from uts.runtime_delegations where id in (
    select id from uts.runtime_delegations where deadline <= now()
    order by deadline limit ${ROW_MAINTENANCE_BATCH} for update skip locked
  )`,
  bot_runtime_delegations: sql`delete from uts.bot_runtime_delegations where id in (
    select id from uts.bot_runtime_delegations where deadline <= now()
    order by deadline limit ${ROW_MAINTENANCE_BATCH} for update skip locked
  )`,
  bot_runtime_stops: sql`delete from uts.bot_runtime_stops where (environment, id) in (
    select environment, id from uts.bot_runtime_stops where expires_at <= now()
    order by expires_at limit ${ROW_MAINTENANCE_BATCH} for update skip locked
  )`,
  worktree_runtime_grants: sql`delete from uts.worktree_runtime_grants where id in (
    select id from uts.worktree_runtime_grants where deadline <= now()
    order by deadline limit ${ROW_MAINTENANCE_BATCH} for update skip locked
  )`,
};

async function expireRuntime(
  store: IdentityStore,
  which: 'runtime_delegations' | 'bot_runtime_delegations'
): Promise<OAuthStep[]> {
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

// Lock the batch, write durable tombstones for any row that already ended (including by an older
// in-flight Worker), and delete under the same statement so a concurrent `ended_at` write cannot
// slip in between the tombstone scan and the eviction. Candidates are locked through the
// per-grant advisory lock before any row lock so the tombstone trigger cannot invert
// `sidebarGrant`'s grant-lock-before-row-lock order.
async function expireWorkspaceGrants(store: IdentityStore): Promise<OAuthStep[]> {
  return store.transaction(async tx => {
    const worktree = await tx.execute(expireRuntimeRows.worktree_runtime_grants);
    const { rows: candidates } = await tx.execute<{ id: string }>(sql`
      select id from uts.workspace_sidebar_grants
      where ${sidebarGrantExpired}
      order by expires_at limit ${ROW_MAINTENANCE_BATCH}
    `);
    const lockedIds = await tryLockWorkspaceSidebarGrants(
      tx,
      candidates.map(row => row.id)
    );
    const sidebar = lockedIds.length
      ? await tx.execute(sql`
          with expired as (
            select id, parent_binding, ended_at
            from uts.workspace_sidebar_grants
            where id = any(${sql.param(lockedIds)}::uuid[])
              and ${sidebarGrantExpired}
            order by expires_at limit ${ROW_MAINTENANCE_BATCH} for update skip locked
          ), tombstoned as (
            insert into uts.workspace_sidebar_grant_revocations (id, parent_binding)
            select id, parent_binding from expired
            where ended_at is not null
            order by id
            on conflict (id) do nothing
          )
          delete from uts.workspace_sidebar_grants as grant_row
          using expired
          where grant_row.id = expired.id
        `)
      : { rowCount: 0 };
    return [
      { kind: 'worktree_runtime_grants', deleted: worktree.rowCount ?? 0 },
      { kind: 'workspace_sidebar_grants', deleted: sidebar.rowCount ?? 0 },
    ];
  });
}

/**
 * The canonical row-maintenance kinds and their handlers. Each kind deletes at most
 * `ROW_MAINTENANCE_BATCH` rows of each cleanup kind per call and returns one `(kind, deleted)`
 * row per kind. The cron registers one step per exported kind, in this order.
 */
const ROW_MAINTENANCE = {
  oauth_rows: (store: IdentityStore) => store.transaction(maintainOAuthRows),
  sign_in_rows: (store: IdentityStore) => store.transaction(maintainSignInRows),
  provider_sign_in_rows: (store: IdentityStore) => maintainProviderSignInRows(store),
  subject_operation_rows: (store: IdentityStore) => store.transaction(maintainSubjectOperationRows),
  attestation_rows: (store: IdentityStore) => store.transaction(maintainAttestationRows),
  third_party_client_rows: (store: IdentityStore) => store.transaction(maintainThirdPartyClients),
  runtime_delegations: (store: IdentityStore) => expireRuntime(store, 'runtime_delegations'),
  bot_runtime_delegations: (store: IdentityStore) =>
    expireRuntime(store, 'bot_runtime_delegations'),
  workspace_grants: (store: IdentityStore) => expireWorkspaceGrants(store),
} as const satisfies Record<string, (store: IdentityStore) => Promise<OAuthStep[]>>;

export type RowMaintenance = keyof typeof ROW_MAINTENANCE;
export const ROW_MAINTENANCE_KINDS = Object.keys(ROW_MAINTENANCE) as RowMaintenance[];

/** One call of a row-maintenance function. */
export async function maintainRows(
  store: IdentityStore,
  which: RowMaintenance
): Promise<OAuthStep[]> {
  return ROW_MAINTENANCE[which](store);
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
