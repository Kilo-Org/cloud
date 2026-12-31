import { sql, type SQL } from 'drizzle-orm';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import type { NodePgDatabase, NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH, type GatewayApiKind } from '@kilocode/usage-contracts';
import { LOOKUP_VALUE_MAX_LENGTH } from './lookup-ids';
import type * as schema from './schema';
import {
  api_kind,
  auto_model,
  editor_name,
  feature,
  finish_reason,
  http_ip,
  http_user_agent,
  inference_region,
  ja4_digest,
  microdollar_usage,
  mode,
  reasoning_setting,
  routing_model,
  routing_table_version,
  routing_variant,
  system_prompt_kind,
  usage_machine,
  usage_model,
  usage_project,
  usage_provider,
  usage_session,
  vercel_ip_city,
  vercel_ip_country,
} from './schema';

export type UsageDimensionTransaction = PgTransaction<
  NodePgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

export type UsageDimensionConnection = NodePgDatabase<typeof schema> | UsageDimensionTransaction;

type UsageDimensionExecutor = Pick<UsageDimensionConnection, 'select' | 'insert'>;

export const USAGE_DIMENSION_TABLE_ORDER = [
  'http_user_agent',
  'http_ip',
  'vercel_ip_country',
  'vercel_ip_city',
  'ja4_digest',
  'finish_reason',
  'editor_name',
  'api_kind',
  'feature',
  'mode',
  'auto_model',
  'reasoning_setting',
  'inference_region',
  'system_prompt_kind',
  'routing_model',
  'routing_variant',
  'routing_table_version',
  'usage_model',
  'usage_provider',
  'usage_project',
  'usage_session',
  'usage_machine',
] as const;

export type UsageDimensionTable = (typeof USAGE_DIMENSION_TABLE_ORDER)[number];
export type UsageDimensionValues = {
  [K in UsageDimensionTable]?: readonly (string | null | undefined)[];
};

const VALUE_COLUMNS: Record<UsageDimensionTable, string> = {
  http_user_agent: 'http_user_agent',
  http_ip: 'http_ip',
  vercel_ip_country: 'vercel_ip_country',
  vercel_ip_city: 'vercel_ip_city',
  ja4_digest: 'ja4_digest',
  finish_reason: 'finish_reason',
  editor_name: 'editor_name',
  api_kind: 'api_kind',
  feature: 'feature',
  mode: 'mode',
  auto_model: 'auto_model',
  reasoning_setting: 'reasoning_setting',
  inference_region: 'inference_region',
  system_prompt_kind: 'system_prompt_kind',
  routing_model: 'routing_model',
  routing_variant: 'routing_variant',
  routing_table_version: 'routing_table_version',
  usage_model: 'usage_model',
  usage_provider: 'usage_provider',
  usage_project: 'usage_project',
  usage_session: 'session_id',
  usage_machine: 'machine_id',
};

type DimensionInserter = (
  executor: UsageDimensionExecutor,
  keys: string[]
) => PromiseLike<Array<{ value: string }>>;

const DIMENSION_INSERTERS: Record<UsageDimensionTable, DimensionInserter> = {
  http_user_agent: (executor, keys) =>
    executor
      .insert(http_user_agent)
      .values(keys.map(http_user_agent => ({ http_user_agent })))
      .onConflictDoNothing()
      .returning({ value: http_user_agent.http_user_agent }),
  http_ip: (executor, keys) =>
    executor
      .insert(http_ip)
      .values(keys.map(http_ip => ({ http_ip })))
      .onConflictDoNothing()
      .returning({ value: http_ip.http_ip }),
  vercel_ip_country: (executor, keys) =>
    executor
      .insert(vercel_ip_country)
      .values(keys.map(vercel_ip_country => ({ vercel_ip_country })))
      .onConflictDoNothing()
      .returning({ value: vercel_ip_country.vercel_ip_country }),
  vercel_ip_city: (executor, keys) =>
    executor
      .insert(vercel_ip_city)
      .values(keys.map(vercel_ip_city => ({ vercel_ip_city })))
      .onConflictDoNothing()
      .returning({ value: vercel_ip_city.vercel_ip_city }),
  ja4_digest: (executor, keys) =>
    executor
      .insert(ja4_digest)
      .values(keys.map(ja4_digest => ({ ja4_digest })))
      .onConflictDoNothing()
      .returning({ value: ja4_digest.ja4_digest }),
  finish_reason: (executor, keys) =>
    executor
      .insert(finish_reason)
      .values(keys.map(finish_reason => ({ finish_reason })))
      .onConflictDoNothing()
      .returning({ value: finish_reason.finish_reason }),
  editor_name: (executor, keys) =>
    executor
      .insert(editor_name)
      .values(keys.map(editor_name => ({ editor_name })))
      .onConflictDoNothing()
      .returning({ value: editor_name.editor_name }),
  api_kind: (executor, keys) =>
    executor
      .insert(api_kind)
      // Callers carry the gateway's validated api kind; the resolver works with text keys.
      .values(keys.map(value => ({ api_kind: value as GatewayApiKind })))
      .onConflictDoNothing()
      .returning({ value: api_kind.api_kind }),
  feature: (executor, keys) =>
    executor
      .insert(feature)
      .values(keys.map(feature => ({ feature })))
      .onConflictDoNothing()
      .returning({ value: feature.feature }),
  mode: (executor, keys) =>
    executor
      .insert(mode)
      .values(keys.map(mode => ({ mode })))
      .onConflictDoNothing()
      .returning({ value: mode.mode }),
  auto_model: (executor, keys) =>
    executor
      .insert(auto_model)
      .values(keys.map(auto_model => ({ auto_model })))
      .onConflictDoNothing()
      .returning({ value: auto_model.auto_model }),
  reasoning_setting: (executor, keys) =>
    executor
      .insert(reasoning_setting)
      .values(keys.map(reasoning_setting => ({ reasoning_setting })))
      .onConflictDoNothing()
      .returning({ value: reasoning_setting.reasoning_setting }),
  inference_region: (executor, keys) =>
    executor
      .insert(inference_region)
      .values(keys.map(inference_region => ({ inference_region })))
      .onConflictDoNothing()
      .returning({ value: inference_region.inference_region }),
  system_prompt_kind: (executor, keys) =>
    executor
      .insert(system_prompt_kind)
      .values(keys.map(system_prompt_kind => ({ system_prompt_kind })))
      .onConflictDoNothing()
      .returning({ value: system_prompt_kind.system_prompt_kind }),
  routing_model: (executor, keys) =>
    executor
      .insert(routing_model)
      .values(keys.map(routing_model => ({ routing_model })))
      .onConflictDoNothing()
      .returning({ value: routing_model.routing_model }),
  routing_variant: (executor, keys) =>
    executor
      .insert(routing_variant)
      .values(keys.map(routing_variant => ({ routing_variant })))
      .onConflictDoNothing()
      .returning({ value: routing_variant.routing_variant }),
  routing_table_version: (executor, keys) =>
    executor
      .insert(routing_table_version)
      .values(keys.map(routing_table_version => ({ routing_table_version })))
      .onConflictDoNothing()
      .returning({ value: routing_table_version.routing_table_version }),
  usage_model: (executor, keys) =>
    executor
      .insert(usage_model)
      .values(keys.map(usage_model => ({ usage_model })))
      .onConflictDoNothing()
      .returning({ value: usage_model.usage_model }),
  usage_provider: (executor, keys) =>
    executor
      .insert(usage_provider)
      .values(keys.map(usage_provider => ({ usage_provider })))
      .onConflictDoNothing()
      .returning({ value: usage_provider.usage_provider }),
  usage_project: (executor, keys) =>
    executor
      .insert(usage_project)
      .values(keys.map(usage_project => ({ usage_project })))
      .onConflictDoNothing()
      .returning({ value: usage_project.usage_project }),
  usage_session: (executor, keys) =>
    executor
      .insert(usage_session)
      .values(keys.map(session_id => ({ session_id })))
      .onConflictDoNothing()
      .returning({ value: usage_session.session_id }),
  usage_machine: (executor, keys) =>
    executor
      .insert(usage_machine)
      .values(keys.map(machine_id => ({ machine_id })))
      .onConflictDoNothing()
      .returning({ value: usage_machine.machine_id }),
};

function truncateCodePoints(value: string, maxLength: number): string {
  const characters = Array.from(value);
  return characters.length > maxLength ? characters.slice(0, maxLength).join('') : value;
}

const CANONICALIZERS: Record<UsageDimensionTable, (value: string) => string | null> = {
  http_user_agent: value => value,
  http_ip: value => value,
  vercel_ip_country: value => value,
  vercel_ip_city: value => value,
  ja4_digest: value => value,
  finish_reason: value => value,
  editor_name: value => value,
  api_kind: value => value,
  feature: value => value,
  mode: value => value,
  auto_model: value => value,
  reasoning_setting: value => value,
  inference_region: value => value,
  system_prompt_kind: value => value,
  routing_model: value => value,
  routing_variant: value => value,
  routing_table_version: value => value,
  usage_model: value => truncateCodePoints(value, LOOKUP_VALUE_MAX_LENGTH),
  usage_provider: value => truncateCodePoints(value, LOOKUP_VALUE_MAX_LENGTH),
  usage_project: value => truncateCodePoints(value, LOOKUP_VALUE_MAX_LENGTH),
  usage_session: value => {
    const truncated = truncateCodePoints(value, GATEWAY_HEADER_VALUE_MAX_LENGTH);
    return truncated === '' ? null : truncated;
  },
  usage_machine: value => {
    const truncated = truncateCodePoints(value, GATEWAY_HEADER_VALUE_MAX_LENGTH);
    return truncated === '' ? null : truncated;
  },
};

const encoder = new TextEncoder();

function compareUtf8(left: string, right: string): number {
  if (left === right) return 0;
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  const sharedLength = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < sharedLength; index++) {
    if (leftBytes[index] !== rightBytes[index]) return leftBytes[index] - rightBytes[index];
  }
  return leftBytes.length - rightBytes.length;
}

const CACHE_LIMIT_PER_TABLE = 1_024;
const knownDimensionKeys = new Map<UsageDimensionTable, Map<string, true>>();

function cacheFor(table: UsageDimensionTable): Map<string, true> {
  let entries = knownDimensionKeys.get(table);
  if (!entries) {
    entries = new Map();
    knownDimensionKeys.set(table, entries);
  }
  return entries;
}

function isKnownDimensionKey(table: UsageDimensionTable, value: string): boolean {
  const entries = cacheFor(table);
  if (!entries.has(value)) return false;
  entries.delete(value);
  entries.set(value, true);
  return true;
}

function rememberDimensionKey(table: UsageDimensionTable, value: string): void {
  const entries = cacheFor(table);
  entries.delete(value);
  entries.set(value, true);
  if (entries.size > CACHE_LIMIT_PER_TABLE) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
}

export function clearUsageDimensionCacheForTests(): void {
  knownDimensionKeys.clear();
}

/**
 * Resolves all dictionary keys for a usage write before the main statement.
 *
 * Existing values are read first; each dictionary's missing values are inserted with
 * `ON CONFLICT DO NOTHING`, and a key lost to a concurrent insert is read again in a
 * follow-up statement. No dimension row is ever updated, so concurrent writers never
 * take row-level `ExclusiveLock`s on an existing dictionary entry. Keys confirmed to
 * exist are remembered per process so warm writes skip the dictionary round trip.
 */
export async function resolveUsageDimensions(
  executor: UsageDimensionExecutor,
  values: UsageDimensionValues,
  options: { usageId?: string; remember?: boolean } = {}
): Promise<void> {
  const requested = new Map<UsageDimensionTable, string[]>();
  for (const table of USAGE_DIMENSION_TABLE_ORDER) {
    const rawValues = values[table];
    if (!rawValues || rawValues.length === 0) continue;
    const canonicalize = CANONICALIZERS[table];
    const missingFromCache = new Set<string>();
    for (const rawValue of rawValues) {
      if (rawValue === null || rawValue === undefined) continue;
      // PostgreSQL UTF-8 encoding replaces lone UTF-16 surrogates with U+FFFD;
      // canonicalize the same way so cache and lookup keys match stored rows.
      const value = canonicalize(rawValue.toWellFormed());
      if (value === null) continue;
      if (!isKnownDimensionKey(table, value)) missingFromCache.add(value);
    }
    if (missingFromCache.size > 0) {
      requested.set(table, [...missingFromCache].sort(compareUtf8));
    }
  }
  if (requested.size === 0) return;

  const initial = await selectExistingDimensions(executor, requested, options.usageId);
  const resolved = initial.resolved;
  if (!initial.usageExists) {
    const unresolved = new Map<UsageDimensionTable, string[]>();
    for (const [table, keys] of requested) {
      const missing = keys.filter(key => !resolved.get(table)?.has(key));
      if (missing.length > 0) unresolved.set(table, missing);
    }
    for (const table of USAGE_DIMENSION_TABLE_ORDER) {
      const keys = unresolved.get(table);
      if (!keys) continue;
      const inserted = await DIMENSION_INSERTERS[table](executor, keys);
      if (inserted.length === 0) continue;
      let known = resolved.get(table);
      if (!known) {
        known = new Set();
        resolved.set(table, known);
      }
      for (const row of inserted) known.add(row.value);
    }
    const stillMissing = new Map<UsageDimensionTable, string[]>();
    for (const [table, keys] of requested) {
      const missing = keys.filter(key => !resolved.get(table)?.has(key));
      if (missing.length > 0) stillMissing.set(table, missing);
    }
    if (stillMissing.size > 0) {
      const fallback = await selectExistingDimensions(executor, stillMissing);
      for (const [table, keys] of fallback.resolved) {
        if (!stillMissing.has(table)) continue;
        let known = resolved.get(table);
        if (!known) {
          known = new Set();
          resolved.set(table, known);
        }
        for (const key of keys) known.add(key);
      }
      for (const [table, keys] of stillMissing) {
        if (keys.some(key => !resolved.get(table)?.has(key))) {
          throw new Error('Usage dimension lookup resolution failed');
        }
      }
    }
  }

  if (options.remember === false) return;
  for (const [table, keys] of requested) {
    const known = resolved.get(table);
    if (!known) continue;
    for (const key of keys) {
      if (known.has(key)) rememberDimensionKey(table, key);
    }
  }
}

async function selectExistingDimensions(
  executor: UsageDimensionExecutor,
  requested: Map<UsageDimensionTable, string[]>,
  usageId?: string
): Promise<{ resolved: Map<UsageDimensionTable, Set<string>>; usageExists: boolean }> {
  const branches: SQL[] = [];
  for (const table of USAGE_DIMENSION_TABLE_ORDER) {
    const keys = requested.get(table);
    if (!keys || keys.length === 0) continue;
    const column = sql.identifier(VALUE_COLUMNS[table]);
    branches.push(
      sql`SELECT ${table}::text AS lookup_kind, ${column}::text AS lookup_key FROM ${sql.identifier(table)} WHERE ${column} = ANY(${sql.param(keys)}::text[])`
    );
  }
  if (usageId !== undefined) {
    branches.push(
      sql`SELECT 'usage_exists'::text AS lookup_kind, CASE WHEN EXISTS (SELECT 1 FROM ${microdollar_usage} WHERE ${microdollar_usage.id} = ${usageId}::uuid) THEN '1' ELSE '0' END AS lookup_key`
    );
  }
  const resolved = new Map<UsageDimensionTable, Set<string>>();
  if (branches.length === 0) return { resolved, usageExists: false };
  const rows = await executor
    .select({
      kind: sql<string>`lookup.lookup_kind`,
      key: sql<string>`lookup.lookup_key`,
    })
    .from(sql`(${sql.join(branches, sql` UNION ALL `)}) as lookup`);
  let usageExists = false;
  const tableNames = new Set<string>(USAGE_DIMENSION_TABLE_ORDER);
  for (const row of rows) {
    if (row.kind === 'usage_exists') {
      usageExists = row.key === '1';
      continue;
    }
    if (!tableNames.has(row.kind)) continue;
    const table = row.kind as UsageDimensionTable;
    let keys = resolved.get(table);
    if (!keys) {
      keys = new Set();
      resolved.set(table, keys);
    }
    keys.add(row.key);
  }
  return { resolved, usageExists };
}

export type UsageV2DimensionSourceRow = {
  model?: string | null;
  requested_model?: string | null;
  provider?: string | null;
  inference_provider?: string | null;
  project_id?: string | null;
  session_id?: string | null;
  parent_session_id?: string | null;
  machine_id?: string | null;
};

export function usageV2DimensionValues(
  rows: readonly UsageV2DimensionSourceRow[]
): UsageDimensionValues {
  return {
    usage_model: rows.flatMap(row => [row.model, row.requested_model]),
    usage_provider: rows.flatMap(row => [row.provider, row.inference_provider]),
    usage_project: rows.map(row => row.project_id),
    usage_session: rows.flatMap(row => [row.session_id, row.parent_session_id]),
    usage_machine: rows.map(row => row.machine_id),
  };
}
