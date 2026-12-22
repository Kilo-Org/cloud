import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  buildMicrodollarUsageOrganizationIndexDefinition,
  MICRODOLLAR_USAGE_ORGANIZATION_INDEX_SUFFIX,
} from '@/lib/usage-partitions';

type IndexDb = Pick<typeof db, 'execute'>;
type Options = { execute: boolean; maxPartitions: number; sleepMs: number };

type LeafIndex = {
  partition_schema: string;
  partition_name: string;
  partition_kind: string;
  index_kind: string | null;
  index_definition: string | null;
  targets_partition: boolean | null;
  is_attached_index: boolean | null;
  is_valid: boolean | null;
  is_ready: boolean | null;
  is_live: boolean | null;
};

const USAGE = [
  'pnpm --filter web script:run db usage-v2-organization-indexes [--max-partitions <count>] [--sleep-ms <ms>] [--execute]',
  'Default: dry-run; at most one missing partition per run, newest first; 1000 ms between builds.',
].join('\n');

function parseInteger(flag: string, value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`--${flag} must be an integer between ${min} and ${max}.\n${USAGE}`);
  }
  return parsed;
}

export function parseUsageV2OrganizationIndexArgs(args: string[]): Options {
  const { values, tokens } = parseArgs({
    args,
    options: {
      execute: { type: 'boolean', default: false },
      'max-partitions': { type: 'string', default: '1' },
      'sleep-ms': { type: 'string', default: '1000' },
    },
    tokens: true,
  });
  const flags = tokens.flatMap(token => (token.kind === 'option' ? [token.name] : []));
  if (new Set(flags).size !== flags.length) throw new Error(`Duplicate options.\n${USAGE}`);

  return {
    execute: values.execute,
    maxPartitions: parseInteger(
      'max-partitions',
      values['max-partitions'],
      1,
      Number.MAX_SAFE_INTEGER
    ),
    sleepMs: parseInteger('sleep-ms', values['sleep-ms'], 0, 2_147_483_647),
  };
}

async function inspectLeafIndexes(fromDb: IndexDb, partitionName?: string): Promise<LeafIndex[]> {
  const { rows } = await fromDb.execute<LeafIndex>(sql`
    SELECT
      leaf_schema.nspname AS partition_schema,
      leaf.relname AS partition_name,
      leaf.relkind AS partition_kind,
      named.relkind AS index_kind,
      pg_catalog.pg_get_indexdef(idx.indexrelid) AS index_definition,
      idx.indrelid = leaf.oid AS targets_partition,
      named.relispartition AS is_attached_index,
      idx.indisvalid AS is_valid,
      idx.indisready AS is_ready,
      idx.indislive AS is_live
    FROM pg_catalog.pg_inherits AS attachment
    JOIN pg_catalog.pg_class AS leaf ON leaf.oid = attachment.inhrelid
    JOIN pg_catalog.pg_namespace AS leaf_schema ON leaf_schema.oid = leaf.relnamespace
    LEFT JOIN pg_catalog.pg_class AS named ON named.relnamespace = leaf.relnamespace
      AND named.relname = leaf.relname::text || ${MICRODOLLAR_USAGE_ORGANIZATION_INDEX_SUFFIX}
    LEFT JOIN pg_catalog.pg_index AS idx ON idx.indexrelid = named.oid
    WHERE attachment.inhparent = 'public.microdollar_usage_v2'::regclass
      AND NOT attachment.inhdetachpending
      ${partitionName === undefined ? sql.empty() : sql`AND leaf.relname = ${partitionName}`}
    ORDER BY (leaf.relname ~ '^microdollar_usage_v2_[0-9]{4}_[0-9]{2}$') DESC, leaf.relname DESC
  `);
  return rows;
}

function inspectLeaf(leaf: LeafIndex) {
  const partitionName = leaf.partition_name;
  if (leaf.partition_schema !== 'public' || leaf.partition_kind !== 'r') {
    throw new Error(`Expected a public table leaf, got ${leaf.partition_schema}.${partitionName}.`);
  }

  const index = buildMicrodollarUsageOrganizationIndexDefinition(partitionName, true);
  if (leaf.index_kind === null) return { partitionName, index, missing: true };

  if (
    leaf.index_kind !== 'i' ||
    !leaf.targets_partition ||
    leaf.is_attached_index ||
    !leaf.index_definition ||
    !index.catalogDefinitions.includes(leaf.index_definition)
  ) {
    throw new Error(
      `public.${index.name} conflicts with the expected standalone index on public.${partitionName} ` +
        `(found ${leaf.index_definition ?? `relation kind ${leaf.index_kind}`}). Inspect the conflicting object before rerunning.`
    );
  }

  if (!leaf.is_valid || !leaf.is_ready || !leaf.is_live) {
    throw new Error(
      `public.${index.name} is not valid, ready and live ` +
        `(indisvalid=${leaf.is_valid}, indisready=${leaf.is_ready}, indislive=${leaf.is_live}). ` +
        `Check pg_stat_progress_create_index and pg_stat_activity for an active build or drop on public.${partitionName}. ` +
        `Once no index DDL is active, recheck that this is the expected invalid index, then run ` +
        `DROP INDEX CONCURRENTLY "public"."${index.name}" outside a transaction and rerun.`
    );
  }

  return { partitionName, index, missing: false };
}

async function inspectCurrentLeaf(fromDb: IndexDb, partitionName: string) {
  const [leaf] = await inspectLeafIndexes(fromDb, partitionName);
  if (!leaf)
    throw new Error(`public.${partitionName} is no longer attached; rerun to refresh the plan.`);
  return inspectLeaf(leaf);
}

export async function provisionUsageV2OrganizationIndexes(
  fromDb: IndexDb,
  { execute, maxPartitions, sleepMs }: Options
): Promise<void> {
  const leaves = await inspectLeafIndexes(fromDb);
  if (leaves.length === 0) throw new Error('No attached microdollar_usage_v2 leaves found.');
  const missing = leaves.map(inspectLeaf).filter(leaf => leaf.missing);
  const selected = missing.slice(0, maxPartitions);
  console.log(
    JSON.stringify({
      mode: execute ? 'execute' : 'dry-run',
      discoveredPartitionCount: leaves.length,
      missingPartitionCount: missing.length,
      selectedPartitionCount: selected.length,
      sleepMs,
    })
  );

  for (const [position, { partitionName, index }] of selected.entries()) {
    if (!execute) {
      console.log(JSON.stringify({ partitionName, statement: index.statement }));
      continue;
    }

    const current = await inspectCurrentLeaf(fromDb, partitionName);
    if (!current.missing) continue;
    console.log(JSON.stringify({ action: 'create', partitionName, indexName: index.name }));
    // Execute each concurrent build as its own statement outside a transaction. IF NOT EXISTS
    // covers a competing build since inspection; the catalog check below also verifies that case.
    try {
      await fromDb.execute(sql.raw(index.statement));
    } catch (error) {
      throw new Error(
        `Build failed for public.${index.name}; rerun dry-run to inspect its catalog state.`,
        {
          cause: error,
        }
      );
    }
    if ((await inspectCurrentLeaf(fromDb, partitionName)).missing) {
      throw new Error(`public.${index.name} was not found after provisioning.`);
    }
    console.log(JSON.stringify({ action: 'verified', partitionName, indexName: index.name }));
    if (sleepMs > 0 && position < selected.length - 1) await sleep(sleepMs);
  }
}

export async function run(...args: string[]): Promise<void> {
  const options = parseUsageV2OrganizationIndexArgs(args);
  if (!options.execute) return provisionUsageV2OrganizationIndexes(db, options);

  // A concurrent build can wait for unrelated old snapshots. Use a direct or session-mode
  // connection so the timeouts apply to every build, then discard it with its settings.
  const client = await pool.connect();
  try {
    await client.query('SET statement_timeout = 0; SET lock_timeout = 0');
    await provisionUsageV2OrganizationIndexes(drizzle(client), options);
  } finally {
    client.release(true);
  }
}
