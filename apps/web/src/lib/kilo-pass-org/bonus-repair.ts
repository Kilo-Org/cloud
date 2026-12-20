import 'server-only';

import {
  kilo_pass_org_audit_records,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_qualifying_spend_events,
} from '@kilocode/db/schema';
import { KiloPassOrgBonusMode } from '@kilocode/db/schema-types';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { and, asc, eq, isNull, lt, sql } from 'drizzle-orm';

const REPAIR_BATCH_SIZE = 250;

export async function repairExpiredOrganizationPassBonuses(
  tx: DrizzleTransaction,
  nowIso: string
): Promise<{ examined: number; recordedMisses: number }> {
  const snapshots = await tx
    .select({ id: kilo_pass_org_issuance_snapshots.id })
    .from(kilo_pass_org_issuance_snapshots)
    .where(
      and(
        eq(kilo_pass_org_issuance_snapshots.bonus_mode, KiloPassOrgBonusMode.AfterBase),
        isNull(kilo_pass_org_issuance_snapshots.bonus_unlocked_at),
        isNull(kilo_pass_org_issuance_snapshots.repair_completed_at),
        lt(kilo_pass_org_issuance_snapshots.window_end, nowIso)
      )
    )
    .orderBy(asc(kilo_pass_org_issuance_snapshots.window_end))
    .limit(REPAIR_BATCH_SIZE)
    .for('update', { skipLocked: true });

  if (snapshots.length === 0) {
    return { examined: 0, recordedMisses: 0 };
  }

  const lockedIds = sql.join(
    snapshots.map(snapshot => sql`${snapshot.id}::uuid`),
    sql`, `
  );

  // The missed-bonus decision is a closed-window decision: sum the spend that
  // occurred inside each issuance window, the same interval the write path
  // enforces, so spend recorded after window_end never reaches the threshold
  // comparison or the stored total. A single writable CTE keeps the locked
  // transaction to two statements regardless of the batch size.
  const { rows } = await tx.execute(sql`
    WITH locked AS (
      SELECT
        id,
        agreement_id,
        qualifying_spend_starts_at,
        window_end,
        unlock_spend_microdollars
      FROM ${kilo_pass_org_issuance_snapshots}
      WHERE id IN (${lockedIds})
    ),
    totals AS (
      SELECT
        locked.id,
        COALESCE(SUM(events.spent_microdollars), 0)::bigint AS spent_microdollars
      FROM locked
      LEFT JOIN ${kilo_pass_org_qualifying_spend_events} AS events
        ON events.issuance_snapshot_id = locked.id
       AND events.occurred_at >= locked.qualifying_spend_starts_at
       AND events.occurred_at < locked.window_end
      GROUP BY locked.id
    ),
    updated AS (
      UPDATE ${kilo_pass_org_issuance_snapshots} AS snapshots
      SET qualifying_spend_microdollars = totals.spent_microdollars,
          repair_completed_at = ${nowIso}::timestamptz
      FROM totals
      WHERE snapshots.id = totals.id
      RETURNING snapshots.id
    ),
    inserted AS (
      INSERT INTO ${kilo_pass_org_audit_records} (
        agreement_id,
        action,
        reason,
        after_json,
        idempotency_key
      )
      SELECT
        locked.agreement_id,
        'bonus_missed_after_expiry',
        'qualifying_spend_repair',
        jsonb_build_object(
          'issuanceSnapshotId', locked.id,
          'qualifyingSpendMicrodollars', totals.spent_microdollars
        ),
        'kpo:expired-bonus-miss:' || locked.id::text
      FROM updated
      JOIN totals ON totals.id = updated.id
      JOIN locked ON locked.id = updated.id
      WHERE totals.spent_microdollars >= locked.unlock_spend_microdollars
      ON CONFLICT DO NOTHING
      RETURNING id
    )
    SELECT
      (SELECT count(*)::int FROM updated) AS examined,
      (SELECT count(*)::int FROM inserted) AS recorded_misses
  `);

  const row = rows[0] as
    | { examined: number | string; recorded_misses: number | string }
    | undefined;
  return {
    examined: Number(row?.examined ?? snapshots.length),
    recordedMisses: Number(row?.recorded_misses ?? 0),
  };
}
