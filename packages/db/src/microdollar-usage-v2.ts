import { GATEWAY_HEADER_VALUE_MAX_LENGTH } from '@kilocode/usage-contracts';
import { getTableColumns, sql, type SQL } from 'drizzle-orm';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { LOOKUP_VALUE_MAX_LENGTH } from './lookup-ids';
import { kilocode_users, microdollar_usage_metadata, microdollar_usage_v2 } from './schema';
import { goneOrDeletingBlockedReasonSql } from './user-soft-delete';
import {
  resolveUsageDimensions,
  usageV2DimensionValues,
  type UsageDimensionConnection,
  type UsageV2DimensionSourceRow,
} from './usage-dimension-resolver';

type Executor = Pick<PgDatabase<NodePgQueryResultHKT>, 'execute'>;
type MirrorExecutor = Pick<UsageDimensionConnection, 'execute' | 'select' | 'insert'>;

// Both session fields and the machine id come from bounded gateway headers. Bound again for
// other writers so even a four-byte character string fits the dictionary's unique index.
const headerKey = (column: SQL) =>
  sql`nullif(left(${column}, ${GATEWAY_HEADER_VALUE_MAX_LENGTH}), '')`;
const dimension = (column: SQL) => sql`left(${column}, ${LOOKUP_VALUE_MAX_LENGTH})`;

// Read known ids without advancing the sequence or writing a new tuple. Callers resolve dictionary
// values before this statement; the insert stays ON CONFLICT DO NOTHING so a concurrent insert
// never updates an existing row or takes its row lock. Deduplicate before inserting: both sides
// of a pair and multiple rows of a batch can share a key.
function lookup(table: string, id: string, value: string, keys: SQL, previous: string[] = []) {
  const dict = sql.identifier(table);
  const key = sql.identifier(value);
  const numericId = sql.identifier(id);
  const wanted = sql.identifier(`${table}_wanted`);
  const existing = sql.identifier(`${table}_existing`);
  const inserted = sql.identifier(`${table}_inserted`);
  const resolved = sql.identifier(`${table}_resolved`);
  // A warm or empty dictionary may never evaluate its own dependency. Before taking a new
  // lock, drain every earlier INSERT directly, in the order shared with rollups and Enkrypt.
  const dependencies = sql.join(
    previous.map(
      name => sql`AND (SELECT count(*) FROM ${sql.identifier(`${name}_inserted`)}) >= 0`
    ),
    sql` `
  );
  return sql`
    ${wanted} AS (SELECT DISTINCT v FROM (${keys}) AS keys(v) WHERE v IS NOT NULL),
    ${existing} AS (
      SELECT ${numericId} AS id, ${key} AS value FROM ${dict} JOIN ${wanted} ON ${key} = v
    ),
    ${inserted} AS (
      INSERT INTO ${dict} (${key})
      SELECT v FROM ${wanted} WHERE NOT EXISTS (SELECT 1 FROM ${existing} WHERE value = v)
      ${dependencies}
      ORDER BY v
      ON CONFLICT (${key}) DO NOTHING
      RETURNING ${numericId} AS id, ${key} AS value
    ),
    ${resolved} AS (SELECT * FROM ${existing} UNION ALL SELECT * FROM ${inserted})`;
}

// Keep the legacy metadata lookup results verbatim. Only the core row owns id and created_at;
// do not carry routing JSON through the gateway's RETURNING tuple.
const v2Columns = getTableColumns(microdollar_usage_v2);
const metadataColumns = Object.keys(getTableColumns(microdollar_usage_metadata))
  .filter(name => name !== 'id' && name !== 'created_at' && Object.hasOwn(v2Columns, name))
  .map(name => sql.identifier(name));
export const usageMetadataReturning = sql`id, machine_id, session_id, parent_session_id, ${sql.join(metadataColumns, sql`, `)}`;

/** Append to a WITH list containing microdollar_usage_ins and metadata_ins (legacy RETURNING
 * rows). Never re-read those tables in the same statement: its snapshot predates both inserts. */
const usageV2Projection = sql`
  ${lookup(
    'usage_model',
    'usage_model_id',
    'usage_model',
    sql`
    SELECT ${dimension(sql`model`)} FROM microdollar_usage_ins UNION ALL
    SELECT ${dimension(sql`requested_model`)} FROM microdollar_usage_ins`
  )},
  ${lookup(
    'usage_provider',
    'usage_provider_id',
    'usage_provider',
    sql`
    SELECT ${dimension(sql`provider`)} FROM microdollar_usage_ins UNION ALL
    SELECT ${dimension(sql`inference_provider`)} FROM microdollar_usage_ins`,
    ['usage_model']
  )},
  ${lookup(
    'usage_project',
    'usage_project_id',
    'usage_project',
    sql`
    SELECT ${dimension(sql`project_id`)} FROM microdollar_usage_ins`,
    ['usage_model', 'usage_provider']
  )},
  ${lookup(
    'usage_session',
    'session_numeric_id',
    'session_id',
    sql`
    SELECT ${headerKey(sql`session_id`)} FROM metadata_ins UNION ALL
    SELECT ${headerKey(sql`parent_session_id`)} FROM metadata_ins`,
    ['usage_model', 'usage_provider', 'usage_project']
  )},
  ${lookup(
    'usage_machine',
    'machine_numeric_id',
    'machine_id',
    sql`
    SELECT ${headerKey(sql`machine_id`)} FROM metadata_ins`,
    ['usage_model', 'usage_provider', 'usage_project', 'usage_session']
  )},
  usage_v2_ins AS (
    INSERT INTO microdollar_usage_v2 (
      id, created_at, cost, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
      has_error, user_numeric_id, organization_numeric_id, model_id, requested_model_id, provider_id,
      inference_provider_id, project_id, session_numeric_id, parent_session_numeric_id,
      machine_numeric_id, ${sql.join(metadataColumns, sql`, `)}
    )
    SELECT u.id, u.created_at, u.cost, u.input_tokens, u.output_tokens, u.cache_write_tokens,
      u.cache_hit_tokens, u.has_error, kilocode_users.user_numeric_id,
      -- organizationBotUsageUserId identifies the organization itself, not a missing person.
      CASE WHEN kilocode_users.user_numeric_id IS NOT NULL
             OR u.kilo_user_id = 'org-bot-key:' || org.id::text THEN org.organization_numeric_id END,
      model.id, requested.id, provider.id, inference.id, project.id, session.id, parent.id,
      machine.id, ${sql.join(
        metadataColumns.map(column => sql`m.${column}`),
        sql`, `
      )}
    FROM microdollar_usage_ins u
    LEFT JOIN metadata_ins m ON m.id = u.id
    LEFT JOIN organizations org ON org.id = u.organization_id AND org.deleted_at IS NULL
    LEFT JOIN kilocode_users ON kilocode_users.id = u.kilo_user_id
      AND u.kilo_user_id NOT LIKE 'anon:%'
      AND u.kilo_user_id NOT LIKE 'org-bot-key:%'
      AND (u.organization_id IS NULL OR org.id IS NOT NULL)
      AND ${goneOrDeletingBlockedReasonSql(kilocode_users.blocked_reason)} IS NOT TRUE
    LEFT JOIN usage_model_resolved model ON model.value = ${dimension(sql`u.model`)}
    LEFT JOIN usage_model_resolved requested ON requested.value = ${dimension(sql`u.requested_model`)}
    LEFT JOIN usage_provider_resolved provider ON provider.value = ${dimension(sql`u.provider`)}
    LEFT JOIN usage_provider_resolved inference ON inference.value = ${dimension(sql`u.inference_provider`)}
    LEFT JOIN usage_project_resolved project ON project.value = ${dimension(sql`u.project_id`)}
    LEFT JOIN usage_session_resolved session ON session.value = ${headerKey(sql`m.session_id`)}
    LEFT JOIN usage_session_resolved parent ON parent.value = ${headerKey(sql`m.parent_session_id`)}
    LEFT JOIN usage_machine_resolved machine ON machine.value = ${headerKey(sql`m.machine_id`)}`;

export const microdollarUsageV2CTEs = sql`${usageV2Projection} RETURNING id)`;

// Only the historical copy can legitimately encounter already mirrored rows. Never replace
// their account attribution with the result of looking up the account again today.
export const backfillUsageV2CTEs = sql`${usageV2Projection}
  ORDER BY u.created_at, u.id ON CONFLICT (id, created_at) DO NOTHING RETURNING id)`;

export const microdollarUsageV2Insert = sql`${microdollarUsageV2CTEs} SELECT count(*) FROM usage_v2_ins`;

/** For fixture writers that insert with Drizzle, in the same transaction as both legacy writes. */
export async function mirrorInsertedUsage(tx: MirrorExecutor, ids: string[]) {
  if (!ids.length) return;
  const { rows: dimensionRows } = await tx.execute<UsageV2DimensionSourceRow>(sql`
    SELECT u.model, u.requested_model, u.provider, u.inference_provider, u.project_id,
      m.session_id, m.parent_session_id, m.machine_id
    FROM microdollar_usage u
    LEFT JOIN microdollar_usage_metadata m ON m.id = u.id
    WHERE u.id = ANY(${sql.param(ids)}::uuid[])
  `);
  await resolveUsageDimensions(tx, usageV2DimensionValues(dimensionRows), { remember: false });
  await tx.execute(sql`
    WITH microdollar_usage_ins AS (SELECT * FROM microdollar_usage WHERE id = ANY(${sql.param(ids)}::uuid[])),
    metadata_ins AS (SELECT ${usageMetadataReturning} FROM microdollar_usage_metadata WHERE id = ANY(${sql.param(ids)}::uuid[])),
    ${microdollarUsageV2Insert}
  `);
}

// A reset's DELETE must take its snapshot after any in-flight copy commits, and vice versa.
// Locking billions of source tuples instead would dirty the entire legacy ledger. Resets can
// run concurrently with each other; only the backfill takes the exclusive (try) lock.
const resetKey = sql`hashtextextended('microdollar_usage_v2_backfill', 0)`;
export const tryUsageBackfillLock = sql`pg_try_advisory_xact_lock(${resetKey})`;

export async function deleteUsageRows(
  db: { transaction<T>(run: (tx: Executor) => Promise<T>): Promise<T> },
  where: SQL
) {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(${resetKey})`);
    // Scope resets by the authoritative rows, including anonymized usage.
    const result = await tx.execute<{ deleted: number }>(sql`
      WITH removed AS (
        DELETE FROM microdollar_usage WHERE ${where} RETURNING id, created_at
      ), removed_metadata AS (
        DELETE FROM microdollar_usage_metadata USING removed WHERE microdollar_usage_metadata.id = removed.id
      ), removed_v2 AS (
        DELETE FROM microdollar_usage_v2 v USING removed
        WHERE v.id = removed.id AND v.created_at = removed.created_at
      )
      SELECT count(*)::integer AS deleted FROM removed
    `);
    return result.rows[0];
  });
}
