import {
  buildUsageDailyPartitionDefinition,
  buildUsageHourlyPartitionDefinition,
} from '@kilocode/db';
import type { db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';
import { format } from 'date-fns';

type UsagePartitionDb = Pick<typeof defaultDb, 'execute'>;

export type UsagePartitionProvisioningResult = {
  created: string[];
  errors: Array<{ name: string; error: unknown }>;
};

export type ExaUsageLogPartitionIndexDefinition = {
  name: string;
  statement: string;
};

const POSTGRES_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;
const EXA_USAGE_LOG_PARTITION_PATTERN = /^exa_usage_log_\d{4}_(?:0[1-9]|1[0-2])$/;
const EXA_USAGE_LOG_PARTITION_INDEX_PATTERN =
  /^exa_usage_log_\d{4}_(?:0[1-9]|1[0-2])_charged_(?:org_)?created_at_idx$/;
const POSTGRES_IDENTIFIER_MAX_LENGTH = 63;
export const MICRODOLLAR_USAGE_ORGANIZATION_INDEX_SUFFIX = '_org_numeric_created_at_idx';

function quoteIdentifier(identifier: string): string {
  if (
    identifier.length > POSTGRES_IDENTIFIER_MAX_LENGTH ||
    !POSTGRES_IDENTIFIER_PATTERN.test(identifier)
  ) {
    throw new Error(`Unsafe PostgreSQL identifier: ${identifier}`);
  }
  return `"${identifier}"`;
}

export function buildExaUsageLogPartitionIndexDropStatement(
  schemaName: string,
  indexName: string
): string {
  if (!EXA_USAGE_LOG_PARTITION_INDEX_PATTERN.test(indexName)) {
    throw new Error(`Invalid Exa usage-log partition index name: ${indexName}`);
  }

  return `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(schemaName)}.${quoteIdentifier(indexName)}`;
}

export function buildExaUsageLogPartitionIndexDefinitions(
  schemaName: string,
  partitionName: string,
  concurrently: boolean
): ExaUsageLogPartitionIndexDefinition[] {
  if (!EXA_USAGE_LOG_PARTITION_PATTERN.test(partitionName)) {
    throw new Error(`Invalid Exa usage-log partition name: ${partitionName}`);
  }

  const tableName = `${quoteIdentifier(schemaName)}.${quoteIdentifier(partitionName)}`;
  const concurrentlyClause = concurrently ? ' CONCURRENTLY' : '';
  const definitions = [
    {
      name: `${partitionName}_charged_created_at_idx`,
      columns: '"created_at"',
      predicate: '"charged_to_balance" = true AND "cost_microdollars" > 0',
    },
    {
      name: `${partitionName}_charged_org_created_at_idx`,
      columns: '"organization_id", "created_at"',
      predicate:
        '"organization_id" IS NOT NULL AND "charged_to_balance" = true AND "cost_microdollars" > 0',
    },
  ];

  return definitions.map(definition => ({
    name: definition.name,
    statement: `CREATE INDEX${concurrentlyClause} IF NOT EXISTS ${quoteIdentifier(definition.name)} ON ${tableName} (${definition.columns}) WHERE ${definition.predicate}`,
  }));
}

/**
 * Creates the current month and next two monthly audit-log partitions.
 *
 * The cron endpoint reports all failed partitions, while test setup treats any
 * failed partition as fatal after calling this best-effort helper.
 */
export async function provisionExaUsageLogPartitions(
  fromDb: UsagePartitionDb,
  now: Date = new Date()
): Promise<UsagePartitionProvisioningResult> {
  const created: string[] = [];
  const errors: Array<{ name: string; error: unknown }> = [];

  for (let offset = 0; offset <= 2; offset++) {
    const target = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const nextMonth = new Date(target.getFullYear(), target.getMonth() + 1, 1);
    const name = `exa_usage_log_${format(target, 'yyyy_MM')}`;

    try {
      await fromDb.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."exa_usage_log" FOR VALUES FROM ('${format(target, 'yyyy-MM-dd')}') TO ('${format(nextMonth, 'yyyy-MM-dd')}')`
        )
      );

      // Existing and current partitions require the concurrent operator path. Future
      // partitions are write-free, so regular local index creation is deploy-safe.
      if (offset > 0) {
        const indexDefinitions = buildExaUsageLogPartitionIndexDefinitions('public', name, false);
        for (const definition of indexDefinitions) {
          await fromDb.execute(sql.raw(definition.statement));
        }
      }

      created.push(name);
    } catch (error) {
      errors.push({ name, error });
    }
  }

  return { created, errors };
}

/** Keeps the metered-compute debit ledger writable through the current and next two months. */
export async function provisionComputeUsageChargePartitions(
  fromDb: UsagePartitionDb,
  now: Date = new Date()
): Promise<UsagePartitionProvisioningResult> {
  const created: string[] = [];
  const errors: Array<{ name: string; error: unknown }> = [];

  for (let offset = 0; offset <= 2; offset++) {
    const target = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const nextMonth = new Date(target.getFullYear(), target.getMonth() + 1, 1);
    const name = `compute_usage_charge_${format(target, 'yyyy_MM')}`;
    try {
      await fromDb.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."compute_usage_charge" FOR VALUES FROM ('${format(target, 'yyyy-MM-dd')}') TO ('${format(nextMonth, 'yyyy-MM-dd')}')`
        )
      );
      created.push(name);
    } catch (error) {
      errors.push({ name, error });
    }
  }
  return { created, errors };
}

/**
 * Keeps the Enkrypt guardrail ledger, `enkrypt_usage_v2`, writable through the current and next
 * two months.
 */
export async function provisionEnkryptUsagePartitions(
  fromDb: UsagePartitionDb,
  now: Date = new Date()
): Promise<UsagePartitionProvisioningResult> {
  const created: string[] = [];
  const errors: Array<{ name: string; error: unknown }> = [];

  for (let offset = 0; offset <= 2; offset++) {
    const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    const nextMonth = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 1));
    const name = `enkrypt_usage_v2_${target.toISOString().slice(0, 7).replace('-', '_')}`;
    try {
      await fromDb.execute(
        sql.raw(
          `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."enkrypt_usage_v2" FOR VALUES FROM ('${target.toISOString()}') TO ('${nextMonth.toISOString()}')`
        )
      );
      created.push(name);
    } catch (error) {
      errors.push({ name, error });
    }
  }
  return { created, errors };
}

async function isMicrodollarUsagePartitionAttached(fromDb: UsagePartitionDb, name: string) {
  const { rows } = await fromDb.execute<{ attached: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_inherits
      WHERE inhparent = 'public.microdollar_usage_v2'::regclass
        AND inhrelid = pg_catalog.to_regclass(${`public.${name}`})
        AND NOT inhdetachpending
    ) AS attached
  `);
  return rows[0]?.attached === true;
}

export function buildMicrodollarUsageOrganizationIndexDefinition(
  partitionName: string,
  concurrently: boolean
) {
  if (!/^microdollar_usage_v2_\d{4}_(?:0[1-9]|1[0-2])$/.test(partitionName)) {
    throw new Error(`Invalid microdollar usage partition name: ${partitionName}`);
  }
  const name = `${partitionName}${MICRODOLLAR_USAGE_ORGANIZATION_INDEX_SUFFIX}`;
  const keysAndPredicate =
    'USING btree (organization_numeric_id, created_at) WHERE (organization_numeric_id IS NOT NULL)';
  const create = concurrently ? 'CREATE INDEX CONCURRENTLY IF NOT EXISTS' : 'CREATE INDEX';
  return {
    name,
    statement: `${create} ${quoteIdentifier(name)} ON "public".${quoteIdentifier(partitionName)} ${keysAndPredicate}`,
    // pg_get_indexdef can omit the table schema when it is visible in the search path.
    catalogDefinitions: [
      `CREATE INDEX ${name} ON public.${partitionName} ${keysAndPredicate}`,
      `CREATE INDEX ${name} ON ${partitionName} ${keysAndPredicate}`,
    ],
  };
}

/** Keeps the microdollar usage ledger writable through the current and next two UTC months. */
export async function provisionMicrodollarUsagePartitions(
  fromDb: Pick<typeof defaultDb, 'execute' | 'transaction'>,
  now: Date = new Date()
): Promise<UsagePartitionProvisioningResult> {
  const created: string[] = [];
  const errors: UsagePartitionProvisioningResult['errors'] = [];

  for (let offset = 0; offset <= 2; offset++) {
    const month = now.getUTCMonth() + offset;
    const start = new Date(Date.UTC(now.getUTCFullYear(), month, 1)).toISOString();
    const end = new Date(Date.UTC(now.getUTCFullYear(), month + 1, 1)).toISOString();
    const name = `microdollar_usage_v2_${start.slice(0, 7).replace('-', '_')}`;

    try {
      if (!(await isMicrodollarUsagePartitionAttached(fromDb, name))) {
        await fromDb.transaction(async tx => {
          await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
          // Serialize concurrent provisioners with the same lock ATTACH needs. It permits
          // ordinary reads and writes, unlike CREATE TABLE ... PARTITION OF.
          await tx.execute(sql`
            LOCK TABLE ONLY "public"."microdollar_usage_v2" IN SHARE UPDATE EXCLUSIVE MODE
          `);
          if (await isMicrodollarUsagePartitionAttached(tx, name)) return;

          const leaf = sql`"public".${sql.identifier(name)}`;
          await tx.execute(sql`
            CREATE TABLE ${leaf} (LIKE "public"."microdollar_usage_v2" INCLUDING ALL)
            WITH (
              autovacuum_vacuum_insert_scale_factor = 0,
              autovacuum_vacuum_insert_threshold = 500000,
              autovacuum_freeze_min_age = 0,
              autovacuum_vacuum_cost_delay = 20,
              autovacuum_analyze_scale_factor = 0.01
            )
          `);
          // Only the newly created, empty leaf can be indexed non-concurrently.
          const index = buildMicrodollarUsageOrganizationIndexDefinition(name, false);
          await tx.execute(sql.raw(index.statement));
          // Partition bounds are DDL literals; both values are generated UTC ISO strings.
          await tx.execute(sql`
            ALTER TABLE "public"."microdollar_usage_v2" ATTACH PARTITION ${leaf}
            FOR VALUES FROM (${sql.raw(`'${start}'`)}) TO (${sql.raw(`'${end}'`)})
          `);
        });
      }
      created.push(name);
    } catch (error) {
      errors.push({ name, error });
    }
  }
  return { created, errors };
}

/** Keeps the hourly usage rollup writable through the current and next two months. */
export async function provisionUsageHourlyPartitions(
  fromDb: UsagePartitionDb,
  now: Date = new Date()
): Promise<UsagePartitionProvisioningResult> {
  const created: string[] = [];
  const errors: Array<{ name: string; error: unknown }> = [];

  for (let offset = 0; offset <= 2; offset++) {
    const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    const { name, statement } = buildUsageHourlyPartitionDefinition(target);
    try {
      await fromDb.execute(sql.raw(statement));
      created.push(name);
    } catch (error) {
      errors.push({ name, error });
    }
  }
  return { created, errors };
}

/** Keeps the daily usage rollup writable through the current and next two months. */
export async function provisionUsageDailyPartitions(
  fromDb: UsagePartitionDb,
  now: Date = new Date()
): Promise<UsagePartitionProvisioningResult> {
  const created: string[] = [];
  const errors: Array<{ name: string; error: unknown }> = [];

  for (let offset = 0; offset <= 2; offset++) {
    const target = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
    const { name, statement } = buildUsageDailyPartitionDefinition(target);
    try {
      await fromDb.execute(sql.raw(statement));
      created.push(name);
    } catch (error) {
      errors.push({ name, error });
    }
  }
  return { created, errors };
}

/** Both manual label tables route by the UTC month of the original usage id. */
export async function provisionManualRequestLabelPartitions(
  fromDb: UsagePartitionDb,
  now: Date = new Date()
): Promise<UsagePartitionProvisioningResult> {
  const created: string[] = [];
  const errors: UsagePartitionProvisioningResult['errors'] = [];
  for (let offset = 0; offset <= 2; offset++) {
    const month = now.getUTCMonth() + offset;
    const start = new Date(Date.UTC(now.getUTCFullYear(), month, 1)).toISOString();
    const end = new Date(Date.UTC(now.getUTCFullYear(), month + 1, 1)).toISOString();
    for (const parent of ['manual_request_labels', 'manual_request_label_attempts']) {
      const name = `${parent}_${start.slice(0, 7).replace('-', '_')}`;
      try {
        await fromDb.execute(
          sql.raw(
            `CREATE TABLE IF NOT EXISTS "public"."${name}" PARTITION OF "public"."${parent}" FOR VALUES FROM ('${start}') TO ('${end}')`
          )
        );
        created.push(name);
      } catch (error) {
        errors.push({ name, error });
      }
    }
  }
  return { created, errors };
}
