/**
 * Guards the concurrent partial index for code-review settlement lookups:
 * `IDX_operation_ledgers_code_review_operation_key` on
 * `operation_ledgers (operation_key) WHERE domain = 'code_review'`.
 * Like `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0491_operation_ledgers_code_review_operation_key_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_operation_ledgers_code_review_operation_key';
const CODE_REVIEW_WHERE = `"operation_ledgers"."domain" = 'code_review'`;

type ColumnIndexConfig = { order?: string; nulls?: string };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type OperationLedgerRow = {
  domain: string;
  operation_key: string;
};

/**
 * Counts the work a planner does for
 * `WHERE domain = 'code_review' AND operation_key = $1`.
 * Only a partial index whose leading column is `operation_key` and whose
 * predicate matches the `code_review` domain can serve the query without a
 * sequential scan across all domains.
 */
function planCodeReviewLookup(
  index: { columns: { name: string }[]; where: string | null; concurrently?: boolean },
  rows: OperationLedgerRow[],
  operationKey: string
) {
  if (
    index.columns[0]?.name !== 'operation_key' ||
    index.where !== CODE_REVIEW_WHERE ||
    index.concurrently !== true
  ) {
    return { indexProbes: 0, heapFetches: rows.length, total: rows.length };
  }
  const matching = rows.filter(
    row => row.domain === 'code_review' && row.operation_key === operationKey
  );
  return { indexProbes: matching.length, heapFetches: matching.length, total: matching.length };
}

describe('operation_ledgers code_review operation_key index', () => {
  it('declares the concurrent partial index on operation_key for code_review rows', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [{ name: 'operation_key', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: CODE_REVIEW_WHERE,
    });
  });

  it('keeps every existing operation_ledgers index unchanged', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect([...indexes.keys()]).toEqual([
      'UQ_operation_ledgers_kilo_user_id_domain_operation_key',
      'IDX_operation_ledgers_status_expires_at',
      'IDX_operation_ledgers_sandbox_v1_expires_at',
      'IDX_operation_ledgers_admin_renewal_batch',
      'IDX_operation_ledgers_provider_ref',
      INDEX_NAME,
    ]);

    expect(indexes.get('UQ_operation_ledgers_kilo_user_id_domain_operation_key')).toMatchObject({
      columns: [{ name: 'kilo_user_id' }, { name: 'domain' }, { name: 'operation_key' }],
      unique: true,
    });
    expect(indexes.get('IDX_operation_ledgers_sandbox_v1_expires_at')).toEqual({
      columns: [{ name: 'expires_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: `"operation_ledgers"."domain" = 'sandbox_v1'`,
    });
    expect(indexes.get('IDX_operation_ledgers_admin_renewal_batch')).toEqual({
      columns: [
        { name: 'intent', order: 'asc', nulls: 'last' },
        { name: 'resource_key', order: 'asc', nulls: 'last' },
        { name: 'status', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: `"operation_ledgers"."domain" = 'admin_kiloclaw_stripe_renewals'`,
    });
    expect(indexes.get('IDX_operation_ledgers_provider_ref')).toEqual({
      columns: [{ name: 'provider_ref', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: undefined,
      where: `"operation_ledgers"."provider_ref" IS NOT NULL`,
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(491);
    expect(entry.tag).toBe(MIGRATION_TAG);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0490_coding_plan_subscriptions_user_id_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(
          migrationsDir,
          'meta',
          `${previous.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.operation_ledgers']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [{ expression: 'operation_key', isExpression: false, asc: true, nulls: 'last' }],
      isUnique: false,
      where: CODE_REVIEW_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');

    const snapshotPath = path.join(
      migrationsDir,
      'meta',
      `${latest.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-redundant-type-constituents -- drizzle-kit API types
    const latestSnapshot: Parameters<typeof generateMigration>[0] & { id: string } = JSON.parse(
      fs.readFileSync(snapshotPath, 'utf-8')
    );
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, latestSnapshot.id);
    const pending = await generateMigration(latestSnapshot, currentSchema);

    expect(pending).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "operation_ledgers" USING btree ("operation_key") WHERE "operation_ledgers"."domain" = 'code_review';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('serves code_review settlement lookups via the partial index, not a full-table scan', () => {
    const rows: OperationLedgerRow[] = [];
    for (let domain = 0; domain < 10; domain++) {
      for (let index = 0; index < 500; index++) {
        rows.push({
          domain: domain === 0 ? 'code_review' : `other_${domain}`,
          operation_key: `review:${index}`,
        });
      }
    }

    const indexes = indexDefinitions(schema.operation_ledgers);
    const partial = indexes.get(INDEX_NAME);
    if (!partial) throw new Error('missing operation_ledgers code_review index');

    const lookupKey = 'review:250';
    expect(rows).toHaveLength(5000);
    expect(planCodeReviewLookup(partial, rows, lookupKey)).toEqual({
      indexProbes: 1,
      heapFetches: 1,
      total: 1,
    });

    const usableIndexes = [...indexes.entries()].filter(
      ([, index]) => index.columns[0]?.name === 'operation_key' && index.where === CODE_REVIEW_WHERE
    );
    const best = Math.min(
      ...[...indexes.values()].map(index => planCodeReviewLookup(index, rows, lookupKey).total)
    );
    expect(usableIndexes.map(([name]) => name)).toEqual([INDEX_NAME]);
    expect(best).toBeLessThan(rows.length / 100);
  });
});
