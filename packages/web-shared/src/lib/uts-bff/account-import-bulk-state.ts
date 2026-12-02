import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, exists, gte, inArray, lt, not, sql } from 'drizzle-orm';
import { ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS } from '@kilocode/uts-contracts';
import {
  uts_account_import_bulk_activation as activation,
  uts_account_import_bulk_pacing as pacing,
  uts_account_import_bulk_partition as partitions,
  uts_account_import_bulk_range as ranges,
  uts_account_import_outbox as outbox,
} from '@kilocode/db/schema';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { UtsBulkImportRun } from './account-import-config';
import {
  encodeUtsBulkDispatch,
  hasUtsBulkDispatch,
  reconcileUtsImport,
  type UtsImportSettlement,
} from './account-import-outbox';
import type { UtsBulkAdmission } from './account-import-bulk-transport';
import {
  holdsMatchImportVersions,
  type ImportAuthorityFence,
  readLockedImportVersions,
  webAuthorityAdmissionEnabled,
} from './web-authority-admission';

const clock = sql`clock_timestamp()`;
const leaseWindow = sql`interval '75 seconds'`;
const pending = sql`${outbox.status} = 'pending'`;
const singleton = eq(activation.singleton, true);
const MAX_RATE = 2_000;

export const UTS_BULK_OWNER_LANES = 32;

// These bounds are synthetic; PostgreSQL orders them under the indexed text collation.
const cutLanes = new Map<string | null, number>([[null, 0]]);
for (let lane = 1; lane < UTS_BULK_OWNER_LANES; lane++) {
  cutLanes.set((lane * 8).toString(16).padStart(2, '0'), lane);
}
cutLanes.set('g', 0);
cutLanes.set('oauth/github:', 1);
cutLanes.set('oauth/google:', 11);
for (let digit = 1; digit <= 9; digit++) {
  cutLanes.set(`oauth/github:${digit}`, digit + 1);
  cutLanes.set(`oauth/google:10${digit}`, digit + 11);
}

export type UtsBulkRunFence = UtsBulkImportRun & { generation: string; rate: number };
export type UtsBulkPartition = {
  partition: number;
  lane: number;
  lowerId: string | null;
  upperId: string | null;
};
export type UtsBulkOwner = UtsBulkPartition & { ownerId: string };
export type UtsBulkClaim = {
  subjectKey: string;
  userId: string;
  claimId: string;
  attempts: number;
};

type BulkMode = { mode: 'off' } | (UtsBulkImportRun & { startsPerSecond: number });

/** Operator/fixture entry point, not an HTTP mutation. Off never clears work or cooldown. */
export async function setUtsBulkImportMode(input: BulkMode): Promise<void> {
  if (
    input.mode !== 'off' &&
    (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.scan) ||
      !Number.isInteger(input.startsPerSecond) ||
      input.startsPerSecond < 1 ||
      input.startsPerSecond > MAX_RATE)
  )
    throw new Error('Invalid UTS bulk activation');

  const generation = randomUUID();
  if (input.mode === 'off') {
    await db
      .insert(activation)
      .values({ mode: 'off', generation, scan: 'initial', starts_per_second: 1 })
      .onConflictDoUpdate({ target: activation.singleton, set: { mode: 'off', generation } });
    return;
  }
  await db.transaction(async tx => {
    const values = {
      mode: input.mode,
      scan: input.scan,
      generation,
      starts_per_second: input.startsPerSecond,
    };
    await tx
      .insert(activation)
      .values(values)
      .onConflictDoUpdate({ target: activation.singleton, set: values });
    await tx.insert(pacing).values({ singleton: true }).onConflictDoNothing();
    const bounds = sql.join(
      Array.from(cutLanes, ([cut, lane]) => sql`(${cut}::text, ${lane}::integer)`),
      sql`, `
    );
    await tx.execute(sql`
      INSERT INTO ${partitions} (partition)
      SELECT * FROM generate_series(0, ${UTS_BULK_OWNER_LANES - 1})
      ON CONFLICT DO NOTHING
    `);
    await tx.execute(sql`
      INSERT INTO ${ranges} (range_id, owner_partition, lower_id, upper_id)
      SELECT (row_number() OVER ordered_bounds - 1)::integer, lane,
        cut, lead(cut) OVER ordered_bounds
      FROM (VALUES ${bounds}) AS cuts(cut, lane)
      WINDOW ordered_bounds AS (ORDER BY cut NULLS FIRST)
      ON CONFLICT DO NOTHING
    `);
  });
}

function matchesRun(run: UtsBulkRunFence) {
  return and(
    singleton,
    eq(activation.mode, run.mode),
    eq(activation.scan, run.scan),
    eq(activation.generation, run.generation)
  );
}

export async function readUtsBulkRun(run: UtsBulkImportRun): Promise<UtsBulkRunFence | null> {
  const [row] = await db
    .select({ generation: activation.generation, rate: activation.starts_per_second })
    .from(activation)
    .where(and(singleton, eq(activation.mode, run.mode), eq(activation.scan, run.scan)));
  return row === undefined ? null : { ...run, ...row };
}

export async function listUtsBulkPartitions(): Promise<UtsBulkPartition[]> {
  const rows = await db
    .select({
      partition: ranges.range_id,
      lane: ranges.owner_partition,
      lowerId: ranges.lower_id,
      upperId: ranges.upper_id,
    })
    .from(ranges)
    .orderBy(ranges.range_id);
  if (
    rows.length !== cutLanes.size ||
    rows.at(-1)?.upperId !== null ||
    rows.some(
      (row, index) =>
        row.partition !== index ||
        row.lane !== cutLanes.get(row.lowerId) ||
        row.lowerId !== (index === 0 ? null : rows[index - 1].upperId) ||
        (index !== rows.length - 1 && row.upperId === null)
    )
  )
    throw new Error('Invalid Web UTS bulk partition layout');
  return rows;
}

export async function acquireUtsBulkPartition(
  partition: UtsBulkPartition,
  run: UtsBulkRunFence
): Promise<UtsBulkOwner | null> {
  const ownerId = randomUUID();
  const { rowCount } = await db
    .update(partitions)
    .set({ owner_id: ownerId, lease_expires_at: sql`${clock} + ${leaseWindow}` })
    .where(
      and(
        eq(partitions.partition, partition.lane),
        sql`${partitions.lease_expires_at} <= ${clock}`,
        exists(
          db.select({ generation: activation.generation }).from(activation).where(matchesRun(run))
        )
      )
    );
  return rowCount === 1 ? { ...partition, ownerId } : null;
}

export async function releaseUtsBulkPartition(owner: UtsBulkOwner): Promise<void> {
  await db
    .update(partitions)
    .set({ owner_id: null, lease_expires_at: clock })
    .where(and(eq(partitions.partition, owner.lane), eq(partitions.owner_id, owner.ownerId)));
}

function ownerFence(owner: UtsBulkOwner) {
  return and(
    eq(partitions.partition, owner.lane),
    eq(partitions.owner_id, owner.ownerId),
    sql`${partitions.lease_expires_at} > ${clock}`,
    exists(
      db
        .select({ key: ranges.range_id })
        .from(ranges)
        .where(
          and(
            eq(ranges.range_id, owner.partition),
            eq(ranges.owner_partition, owner.lane),
            sql`${ranges.lower_id} IS NOT DISTINCT FROM ${owner.lowerId}::text`,
            sql`${ranges.upper_id} IS NOT DISTINCT FROM ${owner.upperId}::text`
          )
        )
    )
  );
}

export async function lockUtsBulkOwner(
  tx: DrizzleTransaction,
  owner: UtsBulkOwner
): Promise<boolean> {
  const [row] = await tx
    .select({ owner: partitions.owner_id })
    .from(partitions)
    .where(ownerFence(owner))
    .for('update');
  return row !== undefined;
}

// Only lock the activation row near the commit boundary. A stop either follows this commit
// or invalidates it. In repeatable read, a concurrent generation change rolls back the page.
export async function lockUtsBulkRun(
  tx: DrizzleTransaction,
  run: UtsBulkRunFence
): Promise<boolean> {
  const [row] = await tx
    .select({ generation: activation.generation })
    .from(activation)
    .where(matchesRun(run))
    .for('share');
  return row !== undefined;
}

export async function claimUtsBulkAccounts(
  owner: UtsBulkOwner,
  run: UtsBulkRunFence,
  limit: number
): Promise<UtsBulkClaim[]> {
  if (run.mode !== 'all') return [];
  if (!Number.isInteger(limit) || limit < 1 || limit > ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS)
    throw new Error('Invalid bulk claim limit');
  return db.transaction(async tx => {
    if (!(await lockUtsBulkOwner(tx, owner)) || !(await lockUtsBulkRun(tx, run))) return [];
    const claimId = randomUUID();
    const due = tx
      .select({ key: outbox.subject_key })
      .from(outbox)
      .where(
        and(
          pending,
          not(hasUtsBulkDispatch),
          sql`${outbox.available_at} <= statement_timestamp()`,
          owner.lowerId === null ? undefined : gte(outbox.user_id, owner.lowerId),
          owner.upperId === null ? undefined : lt(outbox.user_id, owner.upperId)
        )
      )
      .orderBy(outbox.user_id)
      .limit(limit)
      .for('update', { skipLocked: true });
    const rows = await tx
      .update(outbox)
      .set({
        claim_id: claimId,
        available_at: sql`${clock} + ${leaseWindow}`,
        attempts: sql`${outbox.attempts} + 1`,
        signaled_during_claim: false,
      })
      .where(inArray(outbox.subject_key, due))
      .returning({
        subjectKey: outbox.subject_key,
        userId: outbox.user_id,
        attempts: outbox.attempts,
      });
    return rows.map(row => {
      if (row.userId === null) throw new Error('Pending UTS bulk import has no source');
      return { ...row, userId: row.userId, claimId };
    });
  });
}

export type UtsBulkPermit =
  | { kind: 'granted' }
  | { kind: 'stopped' }
  | { kind: 'fence' }
  | { kind: 'wait'; ms: number };

export async function reserveUtsBulkDispatch(
  owner: UtsBulkOwner,
  run: UtsBulkRunFence,
  claims: readonly UtsBulkClaim[],
  authorityVersions?: readonly (ImportAuthorityFence | undefined)[]
): Promise<UtsBulkPermit> {
  if (
    run.mode !== 'all' ||
    claims.length === 0 ||
    claims.length > run.rate ||
    claims.length > ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS
  )
    return { kind: 'stopped' };
  return db.transaction(async tx => {
    if (!(await lockUtsBulkOwner(tx, owner))) return { kind: 'stopped' };
    // A delete or reclaim before dispatch invalidates this prepared payload. The entirety can
    // be retried with fresh snapshots; never silently send its now-unowned member.
    const expected = sql.join(
      claims.map(
        claim => sql`(
      ${claim.subjectKey}::text, ${claim.userId}::text, ${claim.claimId}::uuid, ${claim.attempts}::integer
    )`
      ),
      sql`, `
    );
    const {
      rows: [{ count }],
    } = await tx.execute<{ count: number }>(sql`
      SELECT count(*)::integer AS count
      FROM (VALUES ${expected}) AS expected(subject_key, user_id, claim_id, attempts)
      JOIN ${outbox} AS q USING (subject_key, user_id, claim_id, attempts)
      WHERE q.status = 'pending' AND q.available_at > ${clock}
        ${owner.lowerId === null ? sql.empty() : sql`AND q.user_id >= ${owner.lowerId}`}
        ${owner.upperId === null ? sql.empty() : sql`AND q.user_id < ${owner.upperId}`}
    `);
    if (count !== claims.length) return { kind: 'stopped' };
    // The fence may wait on mailbox locks and conflict queries, so it runs before the global
    // pacing row is locked. Every authority read and lock is held to this transaction's commit.
    if (
      webAuthorityAdmissionEnabled() &&
      (!authorityVersions ||
        authorityVersions.length !== claims.length ||
        !authorityVersions.every(
          (item, index): item is ImportAuthorityFence => item?.subject === claims[index].userId
        ) ||
        !(await holdsMatchImportVersions(tx, authorityVersions)))
    )
      return { kind: 'fence' };
    if (!(await lockUtsBulkRun(tx, run))) return { kind: 'stopped' };
    const [ready] = await tx
      .select({
        wait: sql<number>`GREATEST(0, CEIL(EXTRACT(epoch FROM
        (GREATEST(${pacing.next_dispatch_at}, ${pacing.cooldown_until}) - ${clock})) * 1000))::float8`,
      })
      .from(pacing)
      .where(eq(pacing.singleton, true))
      .for('update');
    if (!ready) return { kind: 'stopped' };
    if (ready.wait > 0) return { kind: 'wait', ms: ready.wait };
    await tx
      .update(pacing)
      .set({
        next_dispatch_at: sql`${clock} + (${claims.length}::float8 / ${run.rate}) * interval '1 second'`,
      })
      .where(eq(pacing.singleton, true));
    return { kind: 'granted' };
  });
}

/** Confirm the fences and save the exact snapshot before the credential POST. */
export async function recordUtsBulkDispatch(
  owner: UtsBulkOwner,
  run: UtsBulkRunFence,
  claims: readonly UtsBulkClaim[],
  authorityVersions: readonly (ImportAuthorityFence | undefined)[],
  admissions: readonly UtsBulkAdmission[]
): Promise<boolean> {
  return db.transaction(async tx => {
    if (!(await lockUtsBulkOwner(tx, owner))) return false;
    if (
      webAuthorityAdmissionEnabled() &&
      (!authorityVersions.every(
        (item, index): item is ImportAuthorityFence => item?.subject === claims[index].userId
      ) ||
        !(await holdsMatchImportVersions(tx, authorityVersions)))
    )
      return false;
    if (!(await lockUtsBulkRun(tx, run))) return false;
    const expected = sql.join(
      claims.map(
        claim => sql`(
      ${claim.subjectKey}::text, ${claim.userId}::text, ${claim.claimId}::uuid, ${claim.attempts}::integer
    )`
      ),
      sql`, `
    );
    const { rows } = await tx.execute(sql`
      SELECT q.subject_key
      FROM (VALUES ${expected}) AS expected(subject_key, user_id, claim_id, attempts)
      JOIN ${outbox} AS q USING (subject_key, user_id, claim_id, attempts)
      WHERE q.status = 'pending' AND q.available_at > ${clock}
        ${owner.lowerId === null ? sql.empty() : sql`AND q.user_id >= ${owner.lowerId}`}
        ${owner.upperId === null ? sql.empty() : sql`AND q.user_id < ${owner.upperId}`}
      ORDER BY q.subject_key FOR NO KEY UPDATE OF q SKIP LOCKED
    `);
    if (rows.length !== claims.length) return false;
    if (admissions.length > 0) {
      const references = sql.join(
        admissions.map(ref => sql`(${ref.subject}::text, ${encodeUtsBulkDispatch(ref)}::text)`),
        sql`, `
      );
      await tx.execute(sql`
        UPDATE ${outbox} AS q SET last_outcome = refs.dispatch
        FROM (VALUES ${references}) AS refs(subject, dispatch)
        WHERE q.user_id = refs.subject
      `);
    }
    return true;
  });
}

export async function pauseUtsBulkDispatch(ms: number): Promise<void> {
  await db
    .update(pacing)
    .set({
      cooldown_until: sql`GREATEST(${pacing.cooldown_until}, ${clock} + ${ms} * interval '1 millisecond')`,
    })
    .where(eq(pacing.singleton, true));
}

export type UtsBulkSettlement = { claim: UtsBulkClaim; settlement: UtsImportSettlement };

export async function settleUtsBulkAccounts(
  owner: UtsBulkOwner,
  decisions: readonly UtsBulkSettlement[]
) {
  if (decisions.length === 0) return [];
  return db.transaction(async tx => {
    if (!(await lockUtsBulkOwner(tx, owner))) return [];
    const versioned = decisions.filter(
      ({ settlement }) =>
        settlement.status === 'completed' && settlement.sourceVersion !== undefined
    );
    const current =
      versioned.length === 0
        ? undefined
        : await readLockedImportVersions(
            tx,
            versioned.map(({ claim }) => claim.userId)
          );
    const values = sql.join(
      decisions.map(({ claim, settlement: decision }) => {
        const settlement =
          decision.status === 'completed' &&
          decision.sourceVersion !== undefined &&
          (current?.get(claim.userId) ?? 0) > decision.sourceVersion
            ? reconcileUtsImport
            : decision;
        return sql`(
      ${claim.subjectKey}::text, ${claim.userId}::text, ${claim.claimId}::uuid, ${claim.attempts}::integer,
      ${settlement.status}::text, ${settlement.reason}::text, ${settlement.status === 'pending' ? settlement.retryMs : 0}::double precision
    )`;
      }),
      sql`, `
    );
    const { rows } = await tx.execute<{
      status: typeof outbox.$inferSelect.status;
      reason: string;
      readmitted: boolean;
    }>(sql`
      UPDATE ${outbox} AS q SET
        status = CASE WHEN changes.status = 'refused' AND q.signaled_during_claim THEN 'pending' ELSE changes.status END,
        user_id = CASE WHEN changes.status = 'deleted' THEN NULL ELSE q.user_id END,
        available_at = CASE WHEN changes.reason = 'needs_reconciliation' THEN q.available_at
          ELSE ${clock} + changes.retry_ms * interval '1 millisecond' END,
        claim_id = NULL,
        signaled_during_claim = false,
        attempts = CASE WHEN changes.status = 'refused' AND q.signaled_during_claim THEN 0 ELSE q.attempts END,
        enqueued_at = CASE WHEN changes.status = 'refused' AND q.signaled_during_claim THEN ${clock} ELSE q.enqueued_at END,
        last_outcome = CASE WHEN changes.reason = 'needs_reconciliation' THEN q.last_outcome ELSE changes.reason END
      FROM (VALUES ${values}) AS changes(subject_key, user_id, claim_id, attempts, status, reason, retry_ms)
      WHERE q.subject_key = changes.subject_key AND q.user_id = changes.user_id
        AND q.claim_id = changes.claim_id AND q.attempts = changes.attempts
        ${owner.lowerId === null ? sql.empty() : sql`AND q.user_id >= ${owner.lowerId}`}
        ${owner.upperId === null ? sql.empty() : sql`AND q.user_id < ${owner.upperId}`}
      RETURNING q.status, changes.reason, (changes.status = 'refused' AND q.status = 'pending') AS readmitted
    `);
    return rows;
  });
}
