import type { db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';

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

type ObservationIndexDb = PartitionExecutor & Pick<typeof defaultDb, '$client'>;

/** Structural, so the schema-less database the test worker setup migrates also fits. */
type PartitionDb = PartitionExecutor & {
  transaction<T>(run: (tx: PartitionExecutor) => Promise<T>): Promise<T>;
};

/** Matches the webhook events R2 bucket's lifecycle rule; change both together. */
export const WEBHOOK_EVENTS_RETENTION_DAYS = 30;
export const PARTITION_DAYS_AHEAD = 7;
export const SIGNATURE_PRUNE_BATCH_SIZE = 5_000;
export const SIGNATURE_PRUNE_MAX_BATCHES = 4;
export const WEBHOOK_EVENT_OBSERVATION_INDEX_MAX_BUILDS = 2;

const PARENT_TABLE = 'webhook_events_v2';
const PARTITION_NAME_PATTERN = /^webhook_events_v2_(\d{4})_(\d{2})_(\d{2})$/;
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

function postgresErrorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  // Drizzle wraps driver errors, so the code may be on the error or its cause.
  const candidate = 'code' in error ? error.code : undefined;
  if (typeof candidate === 'string') return candidate;
  return 'cause' in error ? postgresErrorCode(error.cause) : null;
}

export function isTransientPartitionError(error: unknown): boolean {
  const code = postgresErrorCode(error);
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

/** The UTC day a partition holds, or null for a name this module did not create. */
export function webhookEventPartitionDay(name: string): Date | null {
  const match = PARTITION_NAME_PATTERN.exec(name);
  if (!match) return null;
  const [, year, month, day] = match;
  const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  return isoDay(parsed) === `${year}-${month}-${day}` ? parsed : null;
}

export type WebhookEventObservationIndexDefinition = {
  name: string;
  statement: string;
};

function assertPartitionName(partitionName: string): void {
  if (
    !PARTITION_NAME_PATTERN.test(partitionName) ||
    webhookEventPartitionDay(partitionName) === null
  ) {
    throw new Error(`Invalid webhook event partition name: ${partitionName}`);
  }
}

/** Deterministic leaf-local name; short enough for PostgreSQL's 63-byte identifier limit. */
export function webhookEventObservationIndexName(partitionName: string): string {
  assertPartitionName(partitionName);
  const name = `${partitionName}_bb_obs_idx`;
  if (name.length > 63) {
    throw new Error(`Webhook event observation index name is too long: ${name}`);
  }
  return name;
}

/** Serializes observation index maintenance on one leaf across overlapping cron runs. */
export function webhookEventObservationIndexLockKey(partitionName: string): string {
  assertPartitionName(partitionName);
  return `webhook_events_v2_observation_index:${partitionName}`;
}

/**
 * Ordered lookup for the processed Bitbucket observation maximum on one day.
 * Local to a leaf so it can be built concurrently without locking the parent.
 */
export function buildWebhookEventObservationIndexDefinition(
  partitionName: string
): WebhookEventObservationIndexDefinition {
  const name = webhookEventObservationIndexName(partitionName);
  const statement =
    `CREATE INDEX CONCURRENTLY "${name}" ON "public"."${partitionName}" USING btree (` +
    `"owned_by_organization_id", ("payload" ->> 'integrationId'), ` +
    `("payload" ->> 'workspaceUuid'), ("payload" ->> 'repositoryUuid'), ` +
    `("payload" ->> 'pullRequestNumber'), ("payload" ->> 'updatedOn') DESC` +
    `) WHERE "platform" = 'bitbucket' AND "processed" = true`;
  return { name, statement };
}

type PartitionState = 'attached' | 'detach_pending' | 'detached';

/**
 * Partitions of the parent, plus tables that carry a partition name but are no
 * longer attached: a run whose detach succeeded and whose drop then failed
 * leaves one behind, and the next run must still drop it.
 */
async function listPartitions(
  fromDb: PartitionExecutor
): Promise<Array<{ name: string; state: PartitionState }>> {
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

type ObservationIndexCatalogRow = {
  leaf_relkind: string | null;
  leaf_is_attached: boolean | null;
  index_relkind: string | null;
  targets_leaf: boolean | null;
  is_valid: boolean | null;
  is_ready: boolean | null;
  is_unique: boolean | null;
  is_primary: boolean | null;
  is_exclusion: boolean | null;
  access_method: string | null;
  key_count: number | null;
  total_attributes: number | null;
  key_vector: string | null;
  option_vector: string | null;
  expressions: string | null;
  predicate: string | null;
  is_inherited: boolean | null;
  is_building: boolean | null;
  owner_attnum: number | null;
};

type ObservationIndexState =
  | { kind: 'missing' }
  | { kind: 'ready' }
  | { kind: 'repair' }
  | { kind: 'in_progress' }
  | { kind: 'not_attached' }
  | { kind: 'collision'; reason: string };

function parseNumberVector(value: string | null): number[] {
  if (!value) return [];
  return value.trim().split(/\s+/).filter(Boolean).map(Number);
}

function normalizeIndexExpression(value: string): string {
  return value.replace(/::text/g, '').replace(/["()\s]/g, '');
}

const OBSERVATION_INDEX_EXPRESSIONS = [
  "payload ->> 'integrationId'",
  "payload ->> 'workspaceUuid'",
  "payload ->> 'repositoryUuid'",
  "payload ->> 'pullRequestNumber'",
  "payload ->> 'updatedOn'",
]
  .map(normalizeIndexExpression)
  .join(',');

function matchesObservationIndexDefinition(row: ObservationIndexCatalogRow): boolean {
  if (
    row.access_method !== 'btree' ||
    row.is_unique !== false ||
    row.is_primary !== false ||
    row.is_exclusion !== false ||
    row.key_count !== 6 ||
    row.total_attributes !== 6
  ) {
    return false;
  }

  const keys = parseNumberVector(row.key_vector);
  if (keys.length !== 6 || keys[0] !== row.owner_attnum || keys.slice(1).some(key => key !== 0)) {
    return false;
  }

  const options = parseNumberVector(row.option_vector);
  const lastOption = options[5];
  if (
    options.length !== 6 ||
    lastOption === undefined ||
    options.slice(0, 5).some(option => (option & 1) !== 0) ||
    (lastOption & 1) !== 1
  ) {
    return false;
  }

  if (
    !row.expressions ||
    normalizeIndexExpression(row.expressions) !== OBSERVATION_INDEX_EXPRESSIONS
  ) {
    return false;
  }

  if (!row.predicate) return false;
  const predicateTerms = row.predicate
    .toLowerCase()
    .replace(/::text/g, '')
    .replace(/["()\s]/g, '')
    .split('and')
    .filter(Boolean);
  return (
    predicateTerms.length === 2 &&
    predicateTerms.includes("platform='bitbucket'") &&
    (predicateTerms.includes('processed=true') || predicateTerms.includes('processed'))
  );
}

async function inspectObservationIndex(
  fromDb: PartitionExecutor,
  partitionName: string,
  indexName: string
): Promise<ObservationIndexState> {
  const { rows } = await fromDb.execute<ObservationIndexCatalogRow>(sql`
    SELECT
      leaf.relkind AS leaf_relkind,
      EXISTS (
        SELECT 1 FROM pg_inherits inh
        WHERE inh.inhrelid = leaf.oid
          AND inh.inhparent = 'public.webhook_events_v2'::regclass
          AND NOT inh.inhdetachpending
      ) AS leaf_is_attached,
      idx.relkind AS index_relkind,
      i.indrelid IS NOT NULL AND i.indrelid = leaf.oid AS targets_leaf,
      i.indisvalid AS is_valid,
      i.indisready AS is_ready,
      i.indisunique AS is_unique,
      i.indisprimary AS is_primary,
      i.indisexclusion AS is_exclusion,
      am.amname AS access_method,
      i.indnkeyatts AS key_count,
      i.indnatts AS total_attributes,
      i.indkey::text AS key_vector,
      i.indoption::text AS option_vector,
      CASE WHEN i.indexrelid IS NULL THEN NULL ELSE pg_get_expr(i.indexprs, i.indrelid) END
        AS expressions,
      CASE WHEN i.indexrelid IS NULL THEN NULL ELSE pg_get_expr(i.indpred, i.indrelid) END
        AS predicate,
      EXISTS (SELECT 1 FROM pg_inherits inh WHERE inh.inhrelid = idx.oid) AS is_inherited,
      EXISTS (
        SELECT 1 FROM pg_stat_progress_create_index progress
        WHERE progress.index_relid = idx.oid
      ) AS is_building,
      (
        SELECT attribute.attnum
        FROM pg_attribute attribute
        WHERE attribute.attrelid = leaf.oid
          AND attribute.attname = 'owned_by_organization_id'
          AND NOT attribute.attisdropped
      ) AS owner_attnum
    FROM pg_class leaf
    JOIN pg_namespace n ON n.oid = leaf.relnamespace AND n.nspname = 'public'
    LEFT JOIN pg_class idx ON idx.relnamespace = n.oid AND idx.relname = ${indexName}
    LEFT JOIN pg_index i ON i.indexrelid = idx.oid
    LEFT JOIN pg_am am ON am.oid = idx.relam
    WHERE leaf.relname = ${partitionName} AND leaf.relkind = 'r'
  `);

  const [row] = rows;
  if (!row || row.leaf_relkind !== 'r' || !row.leaf_is_attached) {
    return { kind: 'not_attached' };
  }
  if (row.index_relkind === null) return { kind: 'missing' };
  if (row.index_relkind !== 'i') {
    return { kind: 'collision', reason: `${indexName} exists but is not an index` };
  }
  if (!row.targets_leaf) {
    return {
      kind: 'collision',
      reason: `${indexName} does not target partition ${partitionName}`,
    };
  }
  if (row.is_inherited) {
    return { kind: 'collision', reason: `${indexName} is an inherited index` };
  }
  if (!matchesObservationIndexDefinition(row)) {
    return { kind: 'collision', reason: `${indexName} exists with a different definition` };
  }
  if (row.is_building) return { kind: 'in_progress' };
  if (row.is_valid && row.is_ready) return { kind: 'ready' };
  // An invalid, non-building index with this name on its intended leaf is an
  // interrupted local build, not a collision: replace it below.
  return { kind: 'repair' };
}

export type WebhookEventObservationIndexMaintenance = {
  created: string[];
  repaired: string[];
  errors: PartitionError[];
  hasMore: boolean;
};

/**
 * Ensures each attached daily leaf has the processed Bitbucket observation
 * lookup index. Runs concurrently on one leaf at a time outside any transaction,
 * skips work another run already did, and builds at most
 * WEBHOOK_EVENT_OBSERVATION_INDEX_MAX_BUILDS indexes per call. The current UTC
 * day comes first, then older backlog days, so a later run keeps making progress.
 */
export async function ensureWebhookEventObservationIndexes(
  fromDb: ObservationIndexDb,
  now: Date = new Date()
): Promise<WebhookEventObservationIndexMaintenance> {
  const created: string[] = [];
  const repaired: string[] = [];
  const errors: PartitionError[] = [];
  let hasMore = false;
  let builds = 0;
  const currentName = webhookEventPartitionName(utcDay(now));

  const candidates = (await listPartitions(fromDb))
    .filter(partition => partition.state === 'attached')
    .flatMap(partition => {
      const day = webhookEventPartitionDay(partition.name);
      return day ? [{ name: partition.name, day }] : [];
    })
    .sort((left, right) => {
      if (left.name === currentName) return -1;
      if (right.name === currentName) return 1;
      return left.day.getTime() - right.day.getTime();
    });

  for (const { name } of candidates) {
    const indexName = webhookEventObservationIndexName(name);
    const state = await inspectObservationIndex(fromDb, name, indexName);
    if (state.kind === 'collision') {
      errors.push({ name, error: new Error(state.reason) });
      continue;
    }
    if (state.kind === 'ready' || state.kind === 'in_progress' || state.kind === 'not_attached') {
      continue;
    }
    if (builds >= WEBHOOK_EVENT_OBSERVATION_INDEX_MAX_BUILDS) {
      hasMore = true;
      continue;
    }

    const lockKey = webhookEventObservationIndexLockKey(name);
    let client: PoolClient | null = null;
    let locked = false;
    try {
      client = await fromDb.$client.connect();
      const lock = await client.query(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',
        [lockKey]
      );
      locked = lock.rows[0]?.locked === true;
      if (!locked) continue;

      // Re-read the catalog while holding the leaf lock so a concurrent run's
      // work or a detach that finished after listing is not overwritten.
      const confirmed = await inspectObservationIndex(fromDb, name, indexName);
      if (confirmed.kind === 'collision') {
        errors.push({ name, error: new Error(confirmed.reason) });
        continue;
      }
      if (confirmed.kind !== 'missing' && confirmed.kind !== 'repair') continue;

      const isRepair = confirmed.kind === 'repair';
      const qualifiedIndex = `"public"."${indexName}"`;
      builds++;
      if (isRepair) {
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${qualifiedIndex}`);
        const afterDrop = await inspectObservationIndex(fromDb, name, indexName);
        if (afterDrop.kind === 'collision') {
          errors.push({ name, error: new Error(afterDrop.reason) });
          continue;
        }
        if (afterDrop.kind === 'repair') {
          errors.push({
            name,
            error: new Error(`Observation index ${indexName} on ${name} still exists after drop`),
          });
          continue;
        }
        if (afterDrop.kind !== 'missing') continue;
      }

      const definition = buildWebhookEventObservationIndexDefinition(name);
      await client.query(definition.statement);
      const finalState = await inspectObservationIndex(fromDb, name, indexName);
      if (finalState.kind !== 'ready') {
        throw new Error(
          `Observation index ${indexName} on ${name} is ${finalState.kind} after creation`
        );
      }
      if (isRepair) repaired.push(name);
      else created.push(name);
    } catch (error) {
      // A concurrent run may have built or started the same index first; a
      // ready or in-progress index is settled, not a failure.
      let afterFailure: ObservationIndexState | null = null;
      try {
        afterFailure = await inspectObservationIndex(fromDb, name, indexName);
      } catch {
        // Surface the original failure below.
      }
      if (afterFailure?.kind === 'ready' || afterFailure?.kind === 'in_progress') continue;
      if (afterFailure?.kind === 'not_attached') continue;
      errors.push({ name, error });
    } finally {
      if (client) {
        let releaseError: Error | undefined;
        if (locked) {
          try {
            await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
          } catch (error) {
            releaseError = error instanceof Error ? error : new Error(String(error));
          }
        }
        client.release(releaseError);
      }
    }
  }

  return { created, repaired, errors, hasMore };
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
  now: Date = new Date()
): Promise<WebhookEventPartitionProvisioning> {
  const states = new Map(
    (await listPartitions(fromDb)).map(partition => [partition.name, partition.state])
  );
  const created: string[] = [];
  const errors: PartitionError[] = [];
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
      if (postgresErrorCode(error) === '42P07') continue;
      errors.push({ name, error });
    }
  }

  const attachedAfter = new Set(
    (await listPartitions(fromDb))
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
  now: Date = new Date()
): Promise<WebhookEventPartitionRetention> {
  const finalized: string[] = [];
  const dropped: string[] = [];
  const errors: PartitionError[] = [];
  const cutoff = now.getTime() - WEBHOOK_EVENTS_RETENTION_DAYS * DAY_MS;
  let detachBlocked = false;

  const partitions = (await listPartitions(fromDb)).sort(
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
    const { rows } = await fromDb.execute<{ event_signature: string }>(sql`
      DELETE FROM webhook_event_signatures
      WHERE event_signature IN (
        SELECT event_signature FROM webhook_event_signatures
        WHERE created_at < ${cutoff}
        ORDER BY created_at
        LIMIT ${SIGNATURE_PRUNE_BATCH_SIZE}
      )
      RETURNING event_signature
    `);
    deletedCount += rows.length;
    if (rows.length < SIGNATURE_PRUNE_BATCH_SIZE) return { deletedCount, hasMore: false };
  }

  return { deletedCount, hasMore: true };
}

function isMissingPartitionError(error: unknown): boolean {
  // 23514 is also a check violation, so match the routing failure's message too.
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (
      postgresErrorCode(current) === '23514' &&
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
