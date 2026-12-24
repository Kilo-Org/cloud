import type { db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';
import { getPostgresErrorCode } from '@/lib/db-errors';

/**
 * Daily partitions of `webhook_events_v2`, and retention for it and
 * `webhook_event_signatures`. The migration creates the first partitions; the
 * `cleanup-webhook-events` cron keeps the window current from then on, and
 * `withWebhookEventPartitions` creates them on demand where no cron runs.
 *
 * There is deliberately no DEFAULT partition: PostgreSQL refuses
 * `DETACH PARTITION ... CONCURRENTLY` while one exists. The cron instead keeps
 * PARTITION_DAYS_AHEAD days provisioned ahead.
 */

type PartitionExecutor = Pick<typeof defaultDb, 'execute'>;

/** Structural, so the schema-less database the test worker setup migrates also fits. */
type PartitionDb = PartitionExecutor & {
  transaction<T>(run: (tx: PartitionExecutor) => Promise<T>): Promise<T>;
};

/** Matches the webhook events R2 bucket's lifecycle rule; change both together. */
export const WEBHOOK_EVENTS_RETENTION_DAYS = 30;
export const PARTITION_DAYS_AHEAD = 7;
export const SIGNATURE_PRUNE_BATCH_SIZE = 5_000;
export const SIGNATURE_PRUNE_MAX_BATCHES = 4;

const PARENT_TABLE = 'webhook_events_v2';
const PARTITION_NAME_PATTERN = /^webhook_events_v2_(\d{4})_(\d{2})_(\d{2})$/;
const BITBUCKET_OBSERVATION_INDEX_SUFFIX = '_bitbucket_pr_observation_idx';
const PARTITION_INDEX_NAME_PATTERN =
  /^webhook_events_v2_\d{4}_\d{2}_\d{2}_bitbucket_pr_observation_idx$/;
const POSTGRES_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;
const POSTGRES_IDENTIFIER_MAX_LENGTH = 63;
const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * Creating a partition takes ACCESS EXCLUSIVE on the parent for a moment. Waiting
 * longer than this behind a long reader would queue every webhook insert behind
 * it, so give up and let the next cron run retry.
 */
const CREATE_PARTITION_LOCK_TIMEOUT = '2s';

/**
 * SQLSTATEs a later run can clear on its own: a lock or statement timeout, or
 * another run's detach still pending. With days of partitions provisioned ahead,
 * one of these is not worth failing a run over.
 */
const TRANSIENT_PARTITION_ERROR_CODES = new Set(['55P03', '57014', '55000']);

type PartitionError = { name: string; error: unknown };

export function isTransientPartitionError(error: unknown): boolean {
  const code = getPostgresErrorCode(error);
  return code !== null && TRANSIENT_PARTITION_ERROR_CODES.has(code);
}

function utcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function isoDay(day: Date): string {
  return day.toISOString().slice(0, 10);
}

export function webhookEventPartitionName(day: Date): string {
  return `${PARENT_TABLE}_${isoDay(day).replaceAll('-', '_')}`;
}

function quoteIdentifier(identifier: string): string {
  if (
    identifier.length > POSTGRES_IDENTIFIER_MAX_LENGTH ||
    !POSTGRES_IDENTIFIER_PATTERN.test(identifier)
  ) {
    throw new Error(`Unsafe PostgreSQL identifier: ${identifier}`);
  }
  return `"${identifier}"`;
}

/** Deterministic, length-bounded local index name for one daily leaf. */
export function webhookEventPartitionIndexName(partitionName: string): string {
  if (
    !PARTITION_NAME_PATTERN.test(partitionName) ||
    webhookEventPartitionDay(partitionName) === null
  ) {
    throw new Error(`Invalid webhook event partition name: ${partitionName}`);
  }
  const name = `${partitionName}${BITBUCKET_OBSERVATION_INDEX_SUFFIX}`;
  if (name.length > POSTGRES_IDENTIFIER_MAX_LENGTH) {
    throw new Error(`Webhook event partition index name is too long: ${name}`);
  }
  return name;
}

export type WebhookEventPartitionIndexDefinition = {
  name: string;
  statement: string;
};

/**
 * The Bitbucket observation lookup index on one daily leaf. `processed` is
 * deliberately excluded so status-only updates stay HOT and stay off the index.
 */
export function buildWebhookEventPartitionIndexDefinition(
  partitionName: string
): WebhookEventPartitionIndexDefinition {
  if (
    !PARTITION_NAME_PATTERN.test(partitionName) ||
    webhookEventPartitionDay(partitionName) === null
  ) {
    throw new Error(`Invalid webhook event partition name: ${partitionName}`);
  }
  const name = webhookEventPartitionIndexName(partitionName);
  const table = `${quoteIdentifier('public')}.${quoteIdentifier(partitionName)}`;
  const payload = quoteIdentifier('payload');
  const columns = [
    quoteIdentifier('owned_by_organization_id'),
    `(${payload} ->> 'integrationId')`,
    `(${payload} ->> 'workspaceUuid')`,
    `(${payload} ->> 'repositoryUuid')`,
    `(${payload} ->> 'pullRequestNumber')`,
    `(${payload} ->> 'updatedOn') DESC`,
  ].join(', ');
  const predicate = `${quoteIdentifier('platform')} = 'bitbucket' AND (${payload} ->> 'updatedOn') IS NOT NULL`;
  const statement =
    `CREATE INDEX CONCURRENTLY ${quoteIdentifier(name)} ON ${table} ` +
    `(${columns}) WHERE ${predicate}`;
  return { name, statement };
}

function buildWebhookEventPartitionIndexDropStatement(indexName: string): string {
  if (!PARTITION_INDEX_NAME_PATTERN.test(indexName)) {
    throw new Error(`Invalid webhook event partition index name: ${indexName}`);
  }
  return `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier('public')}.${quoteIdentifier(indexName)}`;
}

/** The UTC day a partition holds, or null for a name this module did not create. */
export function webhookEventPartitionDay(name: string): Date | null {
  const match = PARTITION_NAME_PATTERN.exec(name);
  if (!match) return null;
  const [, year, month, day] = match;
  const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return isoDay(parsed) === `${year}-${month}-${day}` ? parsed : null;
}

export type PartitionState = 'attached' | 'detach_pending' | 'detached';
export type WebhookEventPartition = { name: string; state: PartitionState };

/**
 * Partitions of the parent, plus tables that carry a partition name but are no
 * longer attached: a run whose detach succeeded and whose drop then failed
 * leaves one behind, and the next run must still drop it.
 */
export async function listWebhookEventPartitions(
  fromDb: PartitionExecutor
): Promise<WebhookEventPartition[]> {
  const { rows } = await fromDb.execute<{ name: string; state: PartitionState }>(sql`
    SELECT c.relname AS name,
      CASE
        WHEN i.inhrelid IS NULL THEN 'detached'
        WHEN i.inhdetachpending THEN 'detach_pending'
        ELSE 'attached'
      END AS state
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    LEFT JOIN pg_inherits i
      ON i.inhrelid = c.oid AND i.inhparent = 'public.webhook_events_v2'::regclass
    WHERE c.relkind = 'r' AND c.relname ~ '^webhook_events_v2_[0-9]{4}_[0-9]{2}_[0-9]{2}$'
    ORDER BY c.relname
  `);
  return rows;
}

export type WebhookEventPartitionProvisioning = {
  created: string[];
  errors: PartitionError[];
  /** Today's or tomorrow's partition, absent after this run: inserts fail soon. */
  missingSoon: string[];
};

/** Ensures today's UTC partition and the next PARTITION_DAYS_AHEAD exist. */
export async function provisionWebhookEventPartitions(
  fromDb: PartitionDb,
  now: Date = new Date(),
  existingPartitions?: WebhookEventPartition[]
): Promise<WebhookEventPartitionProvisioning> {
  const partitions = existingPartitions ?? (await listWebhookEventPartitions(fromDb));
  const states = new Map(partitions.map(partition => [partition.name, partition.state]));
  const created: string[] = [];
  const errors: PartitionError[] = [];
  let hadCreationRace = false;
  const today = utcDay(now);
  const days = Array.from(
    { length: PARTITION_DAYS_AHEAD + 1 },
    (_, offset) => new Date(today.getTime() + offset * DAY_MS)
  );

  for (const day of days) {
    const name = webhookEventPartitionName(day);
    const state = states.get(name);
    if (state === 'attached') continue;
    if (state !== undefined) {
      // The name is taken by a table that is not an attached partition, so this
      // day cannot be created and inserts for it will fail. Needs an operator.
      errors.push({ name, error: new Error(`${name} exists but is not an attached partition`) });
      continue;
    }
    const nextDay = new Date(day.getTime() + DAY_MS);
    try {
      await fromDb.transaction(async tx => {
        await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${CREATE_PARTITION_LOCK_TIMEOUT}'`));
        // Explicit +00 bounds: a bare date would be read in the session time zone.
        // No IF NOT EXISTS: an existing table of this name must not pass as created.
        await tx.execute(
          sql.raw(
            `CREATE TABLE "public"."${name}" PARTITION OF "public"."${PARENT_TABLE}" ` +
              `FOR VALUES FROM ('${isoDay(day)} 00:00:00+00') TO ('${isoDay(nextDay)} 00:00:00+00') ` +
              `WITH (fillfactor = 90)`
          )
        );
      });
      created.push(name);
    } catch (error) {
      // A concurrent run that created the same day first is not an error.
      if (getPostgresErrorCode(error) === '42P07') {
        hadCreationRace = true;
        continue;
      }
      errors.push({ name, error });
    }
  }

  const attachedAfter =
    errors.length === 0 && !hadCreationRace
      ? new Set([
          ...partitions
            .filter(partition => partition.state === 'attached')
            .map(partition => partition.name),
          ...created,
        ])
      : new Set(
          (await listWebhookEventPartitions(fromDb))
            .filter(partition => partition.state === 'attached')
            .map(partition => partition.name)
        );
  const missingSoon = days
    .slice(0, 2)
    .map(webhookEventPartitionName)
    .filter(name => !attachedAfter.has(name));
  // A day another run created is attached now, so it is no longer an error.
  const unresolved = errors.filter(({ name }) => !attachedAfter.has(name));

  return { created, errors: unresolved, missingSoon };
}

export type WebhookEventPartitionRetention = {
  finalized: string[];
  dropped: string[];
  errors: PartitionError[];
};

const RETENTION_ORDER: Record<PartitionState, number> = {
  detach_pending: 0,
  detached: 1,
  attached: 2,
};

/**
 * Detaches and drops every partition whose whole day is older than the
 * retention window.
 *
 * A concurrent detach cancelled partway (for example by the statement timeout)
 * leaves its partition pending, and while any partition is pending PostgreSQL
 * refuses every other concurrent detach on the parent. So pending detaches are
 * finalized first, and once a detach fails no further ones are started.
 *
 * Neither statement can run inside a transaction block; `execute` on the pool
 * runs each in its own implicit transaction.
 */
export async function dropExpiredWebhookEventPartitions(
  fromDb: PartitionDb,
  now: Date = new Date(),
  existingPartitions?: WebhookEventPartition[]
): Promise<WebhookEventPartitionRetention> {
  const finalized: string[] = [];
  const dropped: string[] = [];
  const errors: PartitionError[] = [];
  const cutoff = now.getTime() - WEBHOOK_EVENTS_RETENTION_DAYS * DAY_MS;
  let detachBlocked = false;

  const partitions = [...(existingPartitions ?? (await listWebhookEventPartitions(fromDb)))].sort(
    (left, right) => RETENTION_ORDER[left.state] - RETENTION_ORDER[right.state]
  );

  for (const partition of partitions) {
    const day = webhookEventPartitionDay(partition.name);
    const expired = day !== null && day.getTime() + DAY_MS <= cutoff;
    // Only this function detaches partitions, and only expired ones, so a
    // pending detach is always one to finish. A detached table is dropped only
    // when its day is expired, so a stray table with a current name survives.
    if (partition.state !== 'detach_pending' && !expired) continue;
    if (partition.state !== 'detached' && detachBlocked) continue;

    const qualified = `"public"."${partition.name}"`;
    try {
      if (partition.state === 'detach_pending') {
        await fromDb.execute(
          sql.raw(`ALTER TABLE "public"."${PARENT_TABLE}" DETACH PARTITION ${qualified} FINALIZE`)
        );
        finalized.push(partition.name);
      } else if (partition.state === 'attached') {
        await fromDb.execute(
          sql.raw(
            `ALTER TABLE "public"."${PARENT_TABLE}" DETACH PARTITION ${qualified} CONCURRENTLY`
          )
        );
      }
    } catch (error) {
      detachBlocked = true;
      errors.push({ name: partition.name, error });
      continue;
    }
    try {
      await fromDb.execute(sql.raw(`DROP TABLE IF EXISTS ${qualified}`));
      dropped.push(partition.name);
    } catch (error) {
      errors.push({ name: partition.name, error });
    }
  }

  return { finalized, dropped, errors };
}

/**
 * Deletes signatures older than the event retention window, in bounded batches.
 * A signature goes at the cutoff, while its event's partition is only dropped
 * once the whole day is past it, so a held signature normally still points at
 * a stored event. If pruning falls behind, a redelivery of a signature whose
 * event is gone is rejected as a delivery conflict.
 */
export async function pruneExpiredWebhookEventSignatures(
  fromDb: PartitionDb,
  now: Date = new Date()
): Promise<{ deletedCount: number; hasMore: boolean }> {
  const cutoff = new Date(now.getTime() - WEBHOOK_EVENTS_RETENTION_DAYS * DAY_MS).toISOString();
  let deletedCount = 0;

  for (let batch = 0; batch < SIGNATURE_PRUNE_MAX_BATCHES; batch++) {
    const result = await fromDb.execute(sql`
      DELETE FROM webhook_event_signatures
      WHERE event_signature IN (
        SELECT event_signature FROM webhook_event_signatures
        WHERE created_at < ${cutoff}
        ORDER BY created_at
        LIMIT ${SIGNATURE_PRUNE_BATCH_SIZE}
      )
    `);
    const deleted = result.rowCount ?? 0;
    deletedCount += deleted;
    if (deleted < SIGNATURE_PRUNE_BATCH_SIZE) return { deletedCount, hasMore: false };
  }

  return { deletedCount, hasMore: true };
}

export type WebhookEventPartitionIndexReconciliation = {
  created: string[];
  rebuilt: string[];
  inProgress: string[];
  errors: PartitionError[];
};

type PartitionIndexInspection = {
  target_schema: string;
  target_name: string;
  target_kind: string;
  index_name: string | null;
  index_kind: string | null;
  index_table_schema: string | null;
  index_table_name: string | null;
  is_valid: boolean | null;
  is_ready: boolean | null;
  is_building: boolean;
};

async function inspectPartitionIndex(
  fromDb: PartitionExecutor,
  partitionName: string,
  indexName: string
): Promise<PartitionIndexInspection | null> {
  const { rows } = await fromDb.execute<PartitionIndexInspection>(sql`
    SELECT
      target_namespace.nspname AS target_schema,
      target_class.relname AS target_name,
      target_class.relkind AS target_kind,
      index_class.relname AS index_name,
      index_class.relkind AS index_kind,
      index_table_namespace.nspname AS index_table_schema,
      index_table_class.relname AS index_table_name,
      index_catalog.indisvalid AS is_valid,
      index_catalog.indisready AS is_ready,
      CASE
        WHEN index_class.oid IS NULL THEN false
        ELSE EXISTS (
          SELECT 1
          FROM pg_catalog.pg_stat_progress_create_index AS progress
          WHERE progress.index_relid = index_class.oid
        )
      END AS is_building
    FROM pg_catalog.pg_class AS target_class
    INNER JOIN pg_catalog.pg_namespace AS target_namespace
      ON target_namespace.oid = target_class.relnamespace
    LEFT JOIN pg_catalog.pg_class AS index_class
      ON index_class.relnamespace = target_namespace.oid
      AND index_class.relname = ${indexName}
    LEFT JOIN pg_catalog.pg_index AS index_catalog
      ON index_catalog.indexrelid = index_class.oid
    LEFT JOIN pg_catalog.pg_class AS index_table_class
      ON index_table_class.oid = index_catalog.indrelid
    LEFT JOIN pg_catalog.pg_namespace AS index_table_namespace
      ON index_table_namespace.oid = index_table_class.relnamespace
    WHERE target_namespace.nspname = 'public'
      AND target_class.relname = ${partitionName}
      AND target_class.relkind = 'r'
    LIMIT 1
  `);
  return rows[0] ?? null;
}

async function inspectPartitionIndexes(
  fromDb: PartitionExecutor,
  candidates: { partitionName: string; indexName: string }[]
): Promise<Map<string, PartitionIndexInspection>> {
  const { rows } = await fromDb.execute<PartitionIndexInspection & { partition_name: string }>(sql`
    SELECT
      candidate.partition_name AS partition_name,
      target_namespace.nspname AS target_schema,
      target_class.relname AS target_name,
      target_class.relkind AS target_kind,
      index_class.relname AS index_name,
      index_class.relkind AS index_kind,
      index_table_namespace.nspname AS index_table_schema,
      index_table_class.relname AS index_table_name,
      index_catalog.indisvalid AS is_valid,
      index_catalog.indisready AS is_ready,
      progress.index_relid IS NOT NULL AS is_building
    FROM unnest(
      ${sql.param(candidates.map(candidate => candidate.partitionName))}::text[],
      ${sql.param(candidates.map(candidate => candidate.indexName))}::text[]
    ) AS candidate(partition_name, index_name)
    INNER JOIN pg_catalog.pg_namespace AS target_namespace
      ON target_namespace.nspname = 'public'
    INNER JOIN pg_catalog.pg_class AS target_class
      ON target_class.relnamespace = target_namespace.oid
      AND target_class.relname = candidate.partition_name
      AND target_class.relkind = 'r'
    LEFT JOIN pg_catalog.pg_class AS index_class
      ON index_class.relnamespace = target_namespace.oid
      AND index_class.relname = candidate.index_name
    LEFT JOIN pg_catalog.pg_index AS index_catalog
      ON index_catalog.indexrelid = index_class.oid
    LEFT JOIN pg_catalog.pg_class AS index_table_class
      ON index_table_class.oid = index_catalog.indrelid
    LEFT JOIN pg_catalog.pg_namespace AS index_table_namespace
      ON index_table_namespace.oid = index_table_class.relnamespace
    LEFT JOIN (
      SELECT DISTINCT index_relid
      FROM pg_catalog.pg_stat_progress_create_index
    ) AS progress
      ON progress.index_relid = index_class.oid
  `);
  return new Map(rows.map(row => [row.partition_name, row]));
}

function assertManagedIndexTarget(
  inspection: PartitionIndexInspection,
  partitionName: string,
  indexName: string
): void {
  if (inspection.index_kind !== 'i') {
    throw new Error(
      `${indexName} collides with public.${inspection.index_name} (kind ${inspection.index_kind ?? 'missing'})`
    );
  }
  if (inspection.index_table_schema !== 'public' || inspection.index_table_name !== partitionName) {
    throw new Error(
      `${indexName} targets ${inspection.index_table_schema}.${inspection.index_table_name}, expected public.${partitionName}`
    );
  }
}

type PartitionIndexExecutor = PartitionExecutor & Pick<typeof defaultDb, '$client'>;

const PARTITION_INDEX_LOCK_SQL =
  "SELECT pg_try_advisory_xact_lock(hashtext('webhook_events_v2_partition_indexes')) AS locked";

/**
 * Reconciles at most one local Bitbucket observation index per run, preferring
 * current/upcoming leaves and then retained history. Uses the caller's partition
 * snapshot so a maintenance pass performs no second partition catalog scan.
 *
 * Overlapping runs serialize on a transaction-scoped advisory lock held by an
 * open transaction. Transaction-mode pooling pins that transaction to one
 * backend, so the lock, the concurrent index work on other connections, and
 * the rollback that releases it all agree on the same lock holder. A run that
 * cannot take the lock skips index maintenance rather than racing another
 * run's concurrent build or dropping an index that run just rebuilt. While a
 * build is already active on a leaf the pass stops, so it never starts a
 * second concurrent build.
 */
export async function reconcileWebhookEventPartitionIndexes(
  fromDb: PartitionIndexExecutor,
  now: Date = new Date(),
  existingPartitions?: WebhookEventPartition[]
): Promise<WebhookEventPartitionIndexReconciliation> {
  const created: string[] = [];
  const rebuilt: string[] = [];
  const inProgress: string[] = [];
  const errors: PartitionError[] = [];

  const client = await fromDb.$client.connect();
  try {
    await client.query('BEGIN');
    const lock = await client.query<{ locked: boolean }>(PARTITION_INDEX_LOCK_SQL);
    if (lock.rows[0]?.locked !== true) return { created, rebuilt, inProgress, errors };

    const partitions = existingPartitions ?? (await listWebhookEventPartitions(fromDb));
    const today = utcDay(now);
    const cutoff = now.getTime() - WEBHOOK_EVENTS_RETENTION_DAYS * DAY_MS;
    const candidates = partitions
      .filter(partition => partition.state === 'attached')
      .map(partition => ({ partition, day: webhookEventPartitionDay(partition.name) }))
      .filter((entry): entry is { partition: WebhookEventPartition; day: Date } => {
        if (entry.day === null) return false;
        return entry.day.getTime() + DAY_MS > cutoff;
      })
      .sort((left, right) => {
        const leftUpcoming = left.day.getTime() >= today.getTime();
        const rightUpcoming = right.day.getTime() >= today.getTime();
        if (leftUpcoming !== rightUpcoming) return leftUpcoming ? -1 : 1;
        const dayOrder = leftUpcoming
          ? left.day.getTime() - right.day.getTime()
          : right.day.getTime() - left.day.getTime();
        if (dayOrder !== 0) return dayOrder;
        return left.partition.name.localeCompare(right.partition.name);
      });

    if (candidates.length === 0) return { created, rebuilt, inProgress, errors };

    const inspections = await inspectPartitionIndexes(
      fromDb,
      candidates.map(({ partition }) => ({
        partitionName: partition.name,
        indexName: webhookEventPartitionIndexName(partition.name),
      }))
    );

    for (const { partition } of candidates) {
      const indexName = webhookEventPartitionIndexName(partition.name);
      const inspection = inspections.get(partition.name);
      if (!inspection) continue;

      let action: 'create' | 'rebuild' | null = null;
      if (inspection.index_name === null) {
        action = 'create';
      } else {
        try {
          assertManagedIndexTarget(inspection, partition.name, indexName);
        } catch (error) {
          errors.push({ name: indexName, error });
          return { created, rebuilt, inProgress, errors };
        }
        if (inspection.is_building) {
          inProgress.push(indexName);
          return { created, rebuilt, inProgress, errors };
        }
        if (inspection.is_valid && inspection.is_ready) continue;
        action = 'rebuild';
      }

      try {
        if (action === 'rebuild') {
          // Re-check under the advisory lock before dropping: an index built by
          // another path may have become valid since the first inspection.
          const current = await inspectPartitionIndex(fromDb, partition.name, indexName);
          if (current?.index_name === indexName) {
            assertManagedIndexTarget(current, partition.name, indexName);
            if (current.is_building) {
              inProgress.push(indexName);
              return { created, rebuilt, inProgress, errors };
            }
            if (current.is_valid && current.is_ready) {
              return { created, rebuilt, inProgress, errors };
            }
          }
          await fromDb.execute(sql.raw(buildWebhookEventPartitionIndexDropStatement(indexName)));
        }
        const definition = buildWebhookEventPartitionIndexDefinition(partition.name);
        await fromDb.execute(sql.raw(definition.statement));

        const after = await inspectPartitionIndex(fromDb, partition.name, indexName);
        if (!after || after.index_name !== indexName) {
          throw new Error(`Index public.${indexName} was not found after provisioning`);
        }
        assertManagedIndexTarget(after, partition.name, indexName);
        if (!after.is_valid || !after.is_ready) {
          throw new Error(
            `Index public.${indexName} is not valid and ready after provisioning ` +
              `(indisvalid=${after.is_valid}, indisready=${after.is_ready})`
          );
        }
        if (action === 'rebuild') rebuilt.push(indexName);
        else created.push(indexName);
      } catch (error) {
        if (getPostgresErrorCode(error) === '42P07') {
          const raced = await inspectPartitionIndex(fromDb, partition.name, indexName);
          if (raced && raced.index_name === indexName) {
            try {
              assertManagedIndexTarget(raced, partition.name, indexName);
              if (raced.is_building) {
                inProgress.push(indexName);
                return { created, rebuilt, inProgress, errors };
              }
              if (raced.is_valid && raced.is_ready) {
                return { created, rebuilt, inProgress, errors };
              }
            } catch (collisionError) {
              errors.push({ name: indexName, error: collisionError });
              return { created, rebuilt, inProgress, errors };
            }
          }
        }
        errors.push({ name: indexName, error });
      }
      return { created, rebuilt, inProgress, errors };
    }

    return { created, rebuilt, inProgress, errors };
  } finally {
    let rollbackFailed = false;
    try {
      await client.query('ROLLBACK');
    } catch {
      rollbackFailed = true;
    }
    client.release(rollbackFailed);
  }
}

function isMissingPartitionError(error: unknown): boolean {
  // 23514 is also a check violation, so match the routing failure's message too.
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (
      getPostgresErrorCode(current) === '23514' &&
      current.message.includes(`no partition of relation "${PARENT_TABLE}"`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Runs a webhook event write, and if its day has no partition yet, creates the
 * partitions and runs it once more. The cron normally keeps them provisioned;
 * this keeps writes working where it does not run, such as local development,
 * and after it has stalled for longer than its look-ahead.
 *
 * `write` must be safe to rerun: a whole transaction that rolled back.
 */
export async function withWebhookEventPartitions<T>(
  fromDb: PartitionDb,
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!isMissingPartitionError(error)) throw error;
    await provisionWebhookEventPartitions(fromDb);
    return write();
  }
}
