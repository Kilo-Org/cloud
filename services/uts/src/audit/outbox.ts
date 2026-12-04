import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { IdentityStore } from '../db/client';
import { AuditEventRowSchema } from '../db/rows';
import type { AuditOutbox, OutboxRead, ShardWatermark } from './relay';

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
export const RELAY_READ = `SELECT watermark.last_seq AS watermark_seq, event.*
  FROM uts.audit_relay_watermarks AS watermark
  CROSS JOIN LATERAL (
    SELECT candidate.*
    FROM uts.audit_events AS candidate
    WHERE candidate.shard = watermark.shard
      AND (candidate.txid, candidate.id) > (watermark.last_txid, watermark.last_id)
      AND candidate.txid < pg_snapshot_xmin(pg_current_snapshot())
    ORDER BY candidate.txid, candidate.id
    LIMIT $2
  ) AS event
  WHERE watermark.shard = $1
  ORDER BY event.txid, event.id`;

export const RelayReadRowSchema = AuditEventRowSchema.extend({ watermark_seq: z.bigint() });

/**
 * Moves one shard's watermark only from the sequence number the relay read it at, so a second
 * runner of the same shard (an overlapping deploy) can never move it back or skip a range, and
 * only by the exact count of rows it passes (`uts.advance_audit_watermark`, migration 0002).
 */
const ADVANCE_WATERMARK = `SELECT uts.advance_audit_watermark(
    $1::smallint, $2::bigint, $3::xid8, $4::bigint, $5::bigint
  ) AS advanced`;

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
  oauth_rows: 'SELECT kind, deleted FROM uts.maintain_oauth_rows()',
  sign_in_rows: 'SELECT kind, deleted FROM uts.maintain_sign_in_rows()',
  provider_sign_in_rows: 'SELECT kind, deleted FROM uts.maintain_provider_sign_in_rows()',
  guided_attempts: 'SELECT kind, deleted FROM uts.maintain_guided_attempts()',
  subject_operation_rows: 'SELECT kind, deleted FROM uts.maintain_subject_operation_rows()',
  attestation_rows: 'SELECT kind, deleted FROM uts.maintain_attestation_rows()',
  third_party_client_rows: 'SELECT kind, deleted FROM uts.maintain_third_party_client_rows()',
} as const;

export type RowMaintenance =
  | keyof typeof ROW_MAINTENANCE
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
const AdvancedRowSchema = z.strictObject({ advanced: z.boolean() });

export type PartitionStep = z.output<typeof PartitionStepSchema>;
export type OAuthStep = z.output<typeof OAuthStepSchema>;
export type ShardAge = { shard: number; ageSeconds: number };

/** The relay's outbox port over the identity store; one statement per call. */
export function identityStoreOutbox(store: IdentityStore): AuditOutbox {
  return {
    async read(shard: number, limit: number): Promise<OutboxRead> {
      const rows = await store.rows(
        { text: RELAY_READ, values: [shard, limit] },
        RelayReadRowSchema
      );
      if (rows.length === 0) return { status: 'empty' };
      return {
        status: 'rows',
        watermarkSeq: rows[0].watermark_seq,
        rows: rows.map(row => ({
          txid: row.txid,
          id: row.id,
          event: row.event,
        })),
      };
    },
    async advance(shard: number, fromSeq: bigint, to: ShardWatermark): Promise<boolean> {
      const [row] = await store.rows(
        {
          text: ADVANCE_WATERMARK,
          values: [
            shard,
            fromSeq.toString(),
            to.txid.toString(),
            to.id.toString(),
            to.seq.toString(),
          ],
        },
        AdvancedRowSchema
      );
      return row?.advanced === true;
    },
  };
}

export async function unrelayedAges(store: IdentityStore): Promise<ShardAge[]> {
  const rows = await store.rows({ text: UNRELAYED_AGE, values: [] }, ShardAgeSchema);
  return rows.map(row => ({ shard: row.shard, ageSeconds: row.age_seconds }));
}

export async function maintainAuditPartitions(store: IdentityStore): Promise<PartitionStep[]> {
  return await store.rows({ text: MAINTAIN_AUDIT_PARTITIONS, values: [] }, PartitionStepSchema);
}

export async function partitionRunwayDays(store: IdentityStore): Promise<number> {
  const rows = await store.rows({ text: PARTITION_RUNWAY, values: [] }, RunwaySchema);
  return rows[0]?.days ?? 0;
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
  return await store.rows({ text: ROW_MAINTENANCE[which], values: [] }, OAuthStepSchema);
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
