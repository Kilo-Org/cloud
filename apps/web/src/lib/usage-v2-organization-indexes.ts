import { sql } from 'drizzle-orm';
import type { DrizzleConnection, DrizzleDatabase } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { usageBackfillIndexAttemptKey } from '@kilocode/web-shared/lib/redis-keys';
import type { BackfillTelemetry } from '@/lib/usage-backfill-telemetry';
import {
  buildMicrodollarUsageOrganizationIndexDefinition,
  MICRODOLLAR_USAGE_ORGANIZATION_INDEX_SUFFIX,
} from '@/lib/usage-partitions';

type Leaf = {
  partition_name: string;
  index_oid: string | null;
  definition: string | null;
  standalone: boolean | null;
  usable: boolean | null;
  building: boolean;
};

async function readIndexCatalog(db: DrizzleConnection, includeBuildProgress: boolean) {
  const building = includeBuildProgress
    ? sql`EXISTS (SELECT FROM pg_stat_progress_create_index p WHERE p.relid = leaf.oid
        AND p.datid = (SELECT oid FROM pg_database WHERE datname = current_database()))`
    : sql`false`;
  const { rows } = await db.execute<Leaf>(sql`
    SELECT leaf.relname AS partition_name, named.oid::text AS index_oid,
      pg_get_indexdef(idx.indexrelid) AS definition,
      named.relkind = 'i' AND NOT named.relispartition AND idx.indrelid = leaf.oid AS standalone,
      idx.indisvalid AND idx.indisready AND idx.indislive AS usable,
      ${building} AS building
    FROM pg_inherits attachment
    JOIN pg_class leaf ON leaf.oid = attachment.inhrelid
    LEFT JOIN pg_class named ON named.relnamespace = leaf.relnamespace
      AND named.relname = leaf.relname::text || ${MICRODOLLAR_USAGE_ORGANIZATION_INDEX_SUFFIX}
    LEFT JOIN pg_index idx ON idx.indexrelid = named.oid
    WHERE attachment.inhparent = 'public.microdollar_usage_v2'::regclass
      AND leaf.relnamespace = 'public'::regnamespace AND NOT attachment.inhdetachpending
    ORDER BY leaf.relname DESC
  `);
  return rows;
}

function expectedIndex(leaf: Leaf) {
  const index = buildMicrodollarUsageOrganizationIndexDefinition(leaf.partition_name, true);
  if (
    leaf.index_oid !== null &&
    (!leaf.standalone || !leaf.definition || !index.catalogDefinitions.includes(leaf.definition))
  ) {
    throw new Error(`Unexpected object at public.${index.name}`);
  }
  return index;
}

/** Counts readiness from the catalogs without changing indexes or inspecting running builds. */
export async function getUsageOrganizationIndexProgress(db: DrizzleConnection) {
  const leaves = await readIndexCatalog(db, false);
  let indexesReady = 0;
  let indexConflict = leaves.length === 0;
  for (const leaf of leaves) {
    try {
      expectedIndex(leaf);
      if (leaf.usable) indexesReady++;
    } catch {
      // Keep pause available even when the index builder would reject the catalog.
      indexConflict = true;
    }
  }
  return { indexesReady, indexesTotal: leaves.length, indexConflict };
}

async function inspectIndexes(db: DrizzleDatabase) {
  const leaves = await readIndexCatalog(db, true);
  if (!leaves.length) throw new Error('Missing v2 usage partitions');
  return leaves.map(leaf => ({ ...leaf, index: expectedIndex(leaf) }));
}

// Each tick does one concurrent build OR one invalid-index cleanup, never both. The
// transaction pins an advisory lock even behind a transaction pool; the DDL itself must
// run outside it, on the primary pool, as in webhook-event partition maintenance.
export async function prepareUsageOrganizationIndex(
  db: DrizzleDatabase,
  telemetry?: BackfillTelemetry
) {
  return db.transaction(async lock => {
    const {
      rows: [lease],
    } = await lock.execute<{ locked: boolean }>(sql`
      SELECT pg_try_advisory_xact_lock(hashtextextended('usage_v2_organization_indexes', 0)) AS locked
    `);
    if (!lease.locked) return { status: 'busy' } as const;
    // Outlive the primary's 120s statement budget and the cron's 180s deadline. A
    // session lock or session SET would leak across transaction-pooled connections.
    await lock.execute(sql`SET LOCAL idle_in_transaction_session_timeout = '200s'`);
    const leaves = await inspectIndexes(db);
    if (leaves.some(leaf => leaf.building)) return { status: 'busy' } as const;
    const missing = leaves.filter(leaf => !leaf.usable);
    const next = missing[0];
    if (!next) return null;
    const partition = next.partition_name;
    const action = next.index_oid === null ? 'create' : 'discard_invalid';
    // Rate-limit repeated DDL even if the function dies during a build. Cleanup of
    // an invalid index and work on other leaves have independent retry windows.
    const redis = await getRedisClient();
    const attempt = await redis.set(usageBackfillIndexAttemptKey(partition, action), '1', {
      nx: true,
      ex: 10 * 60,
    });
    if (!attempt) return { status: 'index_cooldown', partition, action } as const;
    if (next.index_oid !== null) {
      // A cancelled concurrent build can leave its name behind. Do not drop a live
      // replacement, an active build, or an object with another definition.
      const current = (await inspectIndexes(db)).find(leaf => leaf.partition_name === partition);
      if (!current || current.building || current.usable || current.index_oid !== next.index_oid) {
        return { status: 'busy' } as const;
      }
    }
    // Honor pauses committed during probes, catalog discovery or the cooldown
    // request without locking the checkpoint through the build.
    const {
      rows: [checkpoint],
    } = await lock.execute<{ paused: boolean; complete: boolean }>(sql`
      SELECT paused, cursor_at = end_at AS complete FROM microdollar_usage_v2_backfill WHERE singleton
    `);
    if (!checkpoint) return { status: 'unconfigured' } as const;
    if (checkpoint.complete) return { status: 'complete' } as const;
    if (checkpoint.paused) return { status: 'paused' } as const;
    telemetry?.log('index_start', { partition, action, remaining: missing.length });
    if (action === 'discard_invalid') {
      await db.execute(
        sql`DROP INDEX CONCURRENTLY IF EXISTS "public".${sql.identifier(next.index.name)}`
      );
      return {
        status: 'indexing',
        action,
        partition,
        remaining: missing.length,
      } as const;
    }
    await db.execute(sql.raw(next.index.statement));
    const built = (await inspectIndexes(db)).find(leaf => leaf.partition_name === partition);
    if (!built?.usable) throw new Error(`Unusable organization index on public.${partition}`);
    return {
      status: 'indexing',
      action,
      partition,
      remaining: missing.length - 1,
    } as const;
  });
}
