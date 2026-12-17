/**
 * Guards the concurrent partial lookup index for terminal code-review
 * settlement: `IDX_operation_ledgers_code_review_operation_key` on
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

const MIGRATION_TAG = '0500_operation_ledgers_code_review_operation_key_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_operation_ledgers_code_review_operation_key';
const CODE_REVIEW_DOMAIN = 'code_review';

type WhereQuery = { sql: string; params: unknown[] };
type IndexDefinition = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const definitions: [string, IndexDefinition][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    definitions.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          return typeof columnName === 'string'
            ? columnName
            : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
      },
    ]);
  }
  return new Map<string, IndexDefinition>(definitions);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SyntheticLedgerRow = {
  domain: string;
  operation_key: string;
};

/**
 * Deterministic model of the settlement lookup predicate:
 * `domain = 'code_review' AND operation_key = 'review:<id>'`. The partial index
 * probes only matching code-review keys; without it PostgreSQL scans every
 * ledger row across all domains.
 */
function planWork(index: IndexDefinition | undefined, rows: SyntheticLedgerRow[], key: string) {
  const matchesCodeReviewDomain =
    index?.where?.sql === `"operation_ledgers"."domain" = 'code_review'` &&
    index.where.params.length === 0;
  const indexesKey = index?.columns.length === 1 && index.columns[0] === 'operation_key';

  if (indexesKey && matchesCodeReviewDomain) {
    const matching = rows.filter(
      row => row.domain === CODE_REVIEW_DOMAIN && row.operation_key === key
    );
    return {
      indexEntries: Math.min(1, matching.length),
      heapFetches: Math.min(1, matching.length),
      fullTableScans: 0,
      total: Math.min(1, matching.length) * 2,
    };
  }

  const fullTableScans = rows.length;
  const matching = rows.filter(
    row => row.domain === CODE_REVIEW_DOMAIN && row.operation_key === key
  );
  return {
    indexEntries: 0,
    heapFetches: matching.length,
    fullTableScans,
    total: fullTableScans + matching.length * 2,
  };
}

describe('operation ledgers code review operation key index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['operation_key'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'code_review'`,
        params: [],
      },
    });
  });

  it('keeps every existing index and unique constraint unchanged', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect(indexes.get('UQ_operation_ledgers_kilo_user_id_domain_operation_key')).toEqual({
      columns: ['kilo_user_id', 'domain', 'operation_key'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_operation_ledgers_status_expires_at')).toEqual({
      columns: ['status', 'expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_operation_ledgers_sandbox_v1_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'sandbox_v1'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_operation_ledgers_admin_renewal_batch')).toEqual({
      columns: ['intent', 'resource_key', 'status'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'admin_kiloclaw_stripe_renewals'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_operation_ledgers_provider_ref')).toEqual({
      columns: ['provider_ref'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"operation_ledgers"."provider_ref" IS NOT NULL`,
        params: [],
      },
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
    expect(entry.idx).toBe(500);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0499_github_signing_kms');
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
      where: `"operation_ledgers"."domain" = 'code_review'`,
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

  it('aligns the index predicate with the code-review settlement lookup', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '../../../apps/web/src/lib/code-reviews/code-review-ledger.ts'),
      'utf-8'
    );
    expect(source).toContain('settleCodeReviewLedgerRowOn');
    expect(source).toContain("eq(operation_ledgers.domain, 'code_review')");
    expect(source).toContain('eq(operation_ledgers.operation_key, `review:${params.reviewId}`)');
    expect(source).toContain('limit(1)');
  });

  it('reduces the settlement lookup to a bounded partial-index probe', () => {
    const rows: SyntheticLedgerRow[] = [];
    const domains = [
      'code_review',
      'sandbox_v1',
      'admin_kiloclaw_stripe_renewals',
      'security',
      'credits',
      'agent',
      'workspace',
      'deployment',
    ];
    for (const domain of domains) {
      for (let index = 0; index < 125; index++) {
        rows.push({ domain, operation_key: `review:legacy-${index}` });
      }
    }
    const targetKey = 'review:target-review';
    rows.push({ domain: CODE_REVIEW_DOMAIN, operation_key: targetKey });

    const indexes = indexDefinitions(schema.operation_ledgers);
    const codeReviewIndex = indexes.get(INDEX_NAME);
    if (!codeReviewIndex) throw new Error('missing code review operation key index');

    expect(rows).toHaveLength(1001);
    expect(planWork(codeReviewIndex, rows, targetKey)).toEqual({
      indexEntries: 1,
      heapFetches: 1,
      fullTableScans: 0,
      total: 2,
    });

    const withoutIndex = Math.min(
      ...[...indexes.entries()]
        .filter(([name]) => name !== INDEX_NAME)
        .map(([, index]) => planWork(index, rows, targetKey).total)
    );
    expect(withoutIndex).toBeGreaterThan(planWork(codeReviewIndex, rows, targetKey).total * 100);
  });
});
