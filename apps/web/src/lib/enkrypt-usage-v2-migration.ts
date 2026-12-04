import { asc, gt, sql } from 'drizzle-orm';
import {
  ENKRYPT_USAGE_NO_DIMENSION_ID,
  enkrypt_usage,
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  kilocode_users,
  microdollar_usage,
  organizations,
  usage_model,
  usage_project,
  usage_session,
} from '@kilocode/db/schema';
import type { db as defaultDb, readDb as defaultReadDb } from '@kilocode/web-shared/lib/drizzle';

/**
 * Moves the legacy `enkrypt_usage` ledger into `enkrypt_usage_v2`, one batch at a time, in id
 * order. Each batch commits its `enkrypt_usage_v2` rows and deletes exactly the legacy rows that
 * `enkrypt_usage_v2` then holds, so a row is never lost and a repeated or overlapping run moves
 * nothing twice. A legacy row whose organization or user no longer resolves stays behind and is
 * counted as skipped.
 *
 * The requested model and project are read from the request's `microdollar_usage` row on the read
 * replica: the lookups miss the primary's cache, and the rows are days old, so replica lag does not
 * matter. A request the guardrail blocked has no such row and is moved without them.
 */

export const ENKRYPT_USAGE_MIGRATION_BATCH_SIZE = 2_000;

/** Values longer than the dictionaries hold are capped like the gateway writer caps them. */
const USAGE_DIMENSION_MAX_LENGTH = 256;
const USAGE_SESSION_MAX_LENGTH = 500;

/** Stands in for a legacy row without a request id; production has none. */
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

type MigrationDb = Pick<typeof defaultDb, 'select' | 'transaction'>;
type MigrationReadDb = Pick<typeof defaultReadDb, 'select'>;

export type EnkryptUsageMigrationBatch = {
  /** Legacy rows read in this batch. */
  read: number;
  /** Legacy rows moved into `enkrypt_usage_v2` and deleted. */
  moved: number;
  /** The highest legacy id read, where the next batch continues; null when none was read. */
  lastId: string | null;
};

function sortedDistinct(values: Iterable<string | null>): string[] {
  return [...new Set([...values].filter((value): value is string => Boolean(value)))].sort();
}

export async function migrateEnkryptUsageBatch(params: {
  db: MigrationDb;
  readDb: MigrationReadDb;
  afterId: string | null;
  batchSize?: number;
}): Promise<EnkryptUsageMigrationBatch> {
  const { db, readDb, afterId, batchSize = ENKRYPT_USAGE_MIGRATION_BATCH_SIZE } = params;
  const candidates = await db
    .select({
      id: enkrypt_usage.id,
      microdollarUsageId: enkrypt_usage.microdollar_usage_id,
      sessionId: enkrypt_usage.session_id,
    })
    .from(enkrypt_usage)
    .where(afterId === null ? undefined : gt(enkrypt_usage.id, afterId))
    .orderBy(asc(enkrypt_usage.id))
    .limit(batchSize);
  const lastId = candidates.at(-1)?.id ?? null;
  if (candidates.length === 0) return { read: 0, moved: 0, lastId };

  const requestIds = sortedDistinct(candidates.map(row => row.microdollarUsageId));
  const requests =
    requestIds.length === 0
      ? []
      : await readDb
          .select({
            id: microdollar_usage.id,
            requestedModel: sql<
              string | null
            >`left(${microdollar_usage.requested_model}, ${USAGE_DIMENSION_MAX_LENGTH})`,
            projectId: sql<
              string | null
            >`left(${microdollar_usage.project_id}, ${USAGE_DIMENSION_MAX_LENGTH})`,
          })
          .from(microdollar_usage)
          .where(sql`${microdollar_usage.id} = ANY(${sql.param(requestIds)}::uuid[])`);
  const models = sortedDistinct(requests.map(request => request.requestedModel));
  const projects = sortedDistinct(requests.map(request => request.projectId));
  const sessions = sortedDistinct(
    candidates.map(row => row.sessionId?.slice(0, USAGE_SESSION_MAX_LENGTH) ?? null)
  );
  const candidateIds = candidates.map(row => row.id);

  const moved = await db.transaction(async tx => {
    // Serializes overlapping runs, so their inserts cannot wait on each other's unique keys.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('enkrypt_usage_v2_migration'))`);

    // The same dictionary order as the gateway writer (guardrail, model, project, session), with
    // each insert's values sorted, so concurrent inserts of the same values cannot deadlock.
    // Legacy rows without a guardrail predate the output guardrail and are input scans.
    await tx
      .insert(enkrypt_usage_guardrail)
      .values({ guardrail: 'input' })
      .onConflictDoNothing({ target: enkrypt_usage_guardrail.guardrail });
    if (models.length > 0) {
      await tx
        .insert(usage_model)
        .values(models.map(usage_model => ({ usage_model })))
        .onConflictDoNothing({ target: usage_model.usage_model });
    }
    if (projects.length > 0) {
      await tx
        .insert(usage_project)
        .values(projects.map(usage_project => ({ usage_project })))
        .onConflictDoNothing({ target: usage_project.usage_project });
    }
    if (sessions.length > 0) {
      await tx
        .insert(usage_session)
        .values(sessions.map(session_id => ({ session_id })))
        .onConflictDoNothing({ target: usage_session.session_id });
    }

    await tx.execute(sql`
      INSERT INTO ${enkrypt_usage_v2} (
        "created_at", "charged_microdollars", "session_numeric_id", "id", "microdollar_usage_id",
        "organization_numeric_id", "user_numeric_id", "requested_model_id", "project_id",
        "enkrypt_credits_cost", "latency_ms", "scanned_characters", "decision_id", "guardrail_id",
        "fired_detector_ids"
      )
      SELECT
        u.created_at,
        u.charged_microdollars,
        coalesce(s.session_numeric_id, ${ENKRYPT_USAGE_NO_DIMENSION_ID}),
        u.id,
        coalesce(u.microdollar_usage_id, ${NIL_UUID}::uuid),
        o.organization_numeric_id,
        k.user_numeric_id,
        coalesce(m.usage_model_id, ${ENKRYPT_USAGE_NO_DIMENSION_ID}),
        coalesce(p.usage_project_id, ${ENKRYPT_USAGE_NO_DIMENSION_ID}),
        coalesce(u.enkrypt_credits_cost, 0),
        coalesce(u.added_latency_ms, 0),
        coalesce(u.scanned_characters, 0),
        u.decision_id,
        coalesce(
          u.guardrail_id,
          (SELECT g.guardrail_id FROM ${enkrypt_usage_guardrail} g WHERE g.guardrail = 'input')
        ),
        coalesce(u.fired_detector_ids, '{}')::smallint[]
      FROM ${enkrypt_usage} u
      JOIN ${organizations} o ON o.id = u.organization_id
      JOIN ${kilocode_users} k ON k.id = u.kilo_user_id
      LEFT JOIN unnest(
        ${sql.param(requests.map(request => request.id))}::uuid[],
        ${sql.param(requests.map(request => request.requestedModel))}::text[],
        ${sql.param(requests.map(request => request.projectId))}::text[]
      ) AS r(id, requested_model, project_id) ON r.id = u.microdollar_usage_id
      LEFT JOIN ${usage_model} m ON m.usage_model = r.requested_model
      LEFT JOIN ${usage_project} p ON p.usage_project = r.project_id
      LEFT JOIN ${usage_session} s ON s.session_id = left(u.session_id, ${USAGE_SESSION_MAX_LENGTH})
      WHERE u.id = ANY(${sql.param(candidateIds)}::uuid[])
      ON CONFLICT ("id", "created_at") DO NOTHING
    `);

    const deleted = await tx.execute(sql`
      DELETE FROM ${enkrypt_usage} u
      USING ${enkrypt_usage_v2} v
      WHERE u.id = ANY(${sql.param(candidateIds)}::uuid[])
        AND v.id = u.id
        AND v.created_at = u.created_at
    `);
    return deleted.rowCount ?? 0;
  });

  return { read: candidates.length, moved, lastId };
}

export type EnkryptUsageMigrationRun = {
  moved: number;
  /** Legacy rows read but left behind because their organization or user did not resolve. */
  skipped: number;
  batches: number;
  /** Whether legacy rows past the last one read may remain, because the deadline stopped the run. */
  remaining: boolean;
};

/**
 * Moves batches until the legacy table is read to its end or `deadline` passes. Each run starts
 * again from the lowest legacy id, so rows a failed batch left behind are retried.
 */
export async function migrateEnkryptUsage(params: {
  db: MigrationDb;
  readDb: MigrationReadDb;
  deadline: number;
  batchSize?: number;
}): Promise<EnkryptUsageMigrationRun> {
  const batchSize = params.batchSize ?? ENKRYPT_USAGE_MIGRATION_BATCH_SIZE;
  const run: EnkryptUsageMigrationRun = { moved: 0, skipped: 0, batches: 0, remaining: true };
  let afterId: string | null = null;
  while (Date.now() < params.deadline) {
    const batch = await migrateEnkryptUsageBatch({ ...params, afterId, batchSize });
    run.batches += 1;
    run.moved += batch.moved;
    run.skipped += batch.read - batch.moved;
    if (batch.read < batchSize) {
      run.remaining = false;
      break;
    }
    afterId = batch.lastId;
  }
  return run;
}
