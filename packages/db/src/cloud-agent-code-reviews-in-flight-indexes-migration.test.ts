/**
 * Guards the concurrent partial in-flight owner indexes on
 * `cloud_agent_code_reviews`:
 * `idx_cloud_agent_code_reviews_org_in_flight` and
 * `idx_cloud_agent_code_reviews_user_in_flight`. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0489_cloud_agent_code_reviews_in_flight_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX = 'idx_cloud_agent_code_reviews_org_in_flight';
const USER_INDEX = 'idx_cloud_agent_code_reviews_user_in_flight';
const IN_FLIGHT_STATUSES = ['pending', 'queued', 'running'];

type WhereQuery = { sql: string; params: unknown[] };

type SyntheticCodeReview = {
  id: string;
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
  status: string;
  created_at: string;
};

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
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readDispatchConstants(): string {
  return fs.readFileSync(
    path.join(__dirname, '../../../apps/web/src/lib/code-reviews/dispatch/dispatch-constants.ts'),
    'utf-8'
  );
}

function readDispatchQuery(): string {
  return fs.readFileSync(
    path.join(
      __dirname,
      '../../../apps/web/src/lib/code-reviews/dispatch/dispatch-pending-reviews.ts'
    ),
    'utf-8'
  );
}

function matchesDeclaredPredicate(whereSql: string | null, row: SyntheticCodeReview) {
  if (!whereSql) return true;
  return whereSql.split(' AND ').every(clause => {
    const trimmed = clause.trim();
    if (trimmed === '"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL') {
      return row.owned_by_organization_id !== null;
    }
    if (trimmed === '"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL') {
      return row.owned_by_user_id !== null;
    }
    if (trimmed === `"cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`) {
      return IN_FLIGHT_STATUSES.includes(row.status);
    }
    throw new Error(`Unsupported index predicate clause: ${trimmed}`);
  });
}

function indexWorkCount(
  index: { where: WhereQuery | null; columns: string[] },
  rows: SyntheticCodeReview[],
  owner: { type: 'org'; id: string } | { type: 'user'; id: string }
) {
  const indexedRows = rows
    .filter(row => matchesDeclaredPredicate(index.where?.sql ?? null, row))
    .filter(row =>
      owner.type === 'org'
        ? row.owned_by_organization_id === owner.id
        : row.owned_by_user_id === owner.id
    );
  const ownerColumn = owner.type === 'org' ? 'owned_by_organization_id' : 'owned_by_user_id';
  const sorted = [...indexedRows].sort((left, right) => {
    const leftKey = index.columns.map(column =>
      String(left[column as keyof SyntheticCodeReview] ?? '')
    );
    const rightKey = index.columns.map(column =>
      String(right[column as keyof SyntheticCodeReview] ?? '')
    );
    for (let position = 0; position < leftKey.length; position++) {
      const comparison = (leftKey[position] ?? '').localeCompare(rightKey[position] ?? '');
      if (comparison !== 0) return comparison;
    }
    return 0;
  });
  expect(index.columns[0]).toBe(ownerColumn);
  return sorted.length;
}

describe('cloud_agent_code_reviews in-flight owner indexes', () => {
  it('declares both partial in-flight owner indexes as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);
    expect(indexes.get(ORG_INDEX)).toEqual({
      columns: ['owned_by_organization_id', 'status', 'created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN (\'pending\', \'queued\', \'running\')',
        params: [],
      },
    });
    expect(indexes.get(USER_INDEX)).toEqual({
      columns: ['owned_by_user_id', 'status', 'created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN (\'pending\', \'queued\', \'running\')',
        params: [],
      },
    });
  });

  it('keeps existing owner indexes and check constraints unchanged', () => {
    const tableConfig = getTableConfig(schema.cloud_agent_code_reviews);
    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_org_id')).toEqual({
      columns: ['owned_by_organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_user_id')).toEqual({
      columns: ['owned_by_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(tableConfig.checks.map(check => check.name)).toContain(
      'cloud_agent_code_reviews_owner_check'
    );
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(489);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0488_credit_transactions_refund_principal_indexes');
    for (const earlier of journal.entries.filter(candidate => candidate.idx < entry.idx)) {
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
    const indexes = Object.keys(
      currentSnapshot.tables['public.cloud_agent_code_reviews']?.indexes ?? {}
    );
    expect(indexes).toContain(ORG_INDEX);
    expect(indexes).toContain(USER_INDEX);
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX}" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","status","created_at") WHERE "cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX}" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","status","created_at") WHERE "cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running');`,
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

  it('aligns both index predicates with dispatch in-flight work conditions', () => {
    const source = readDispatchConstants();
    const statuses = [
      ...source.matchAll(/_CODE_REVIEW_STATUS = '(pending|queued|running)' as const/g),
    ]
      .map(match => match[1])
      .sort();
    expect(statuses).toEqual([...IN_FLIGHT_STATUSES].sort());
    expect(source).toContain('inFlightCodeReviewStatusSql(PENDING_CODE_REVIEW_STATUS)');
    expect(source).toContain('inFlightCodeReviewStatusSql(QUEUED_CODE_REVIEW_STATUS)');
    expect(source).toContain('inFlightCodeReviewStatusSql(RUNNING_CODE_REVIEW_STATUS)');
    const query = readDispatchQuery();
    expect(query).toContain('eq(cloud_agent_code_reviews.owned_by_organization_id, owner.id)');
    expect(query).toContain('eq(cloud_agent_code_reviews.owned_by_user_id, owner.id)');
  });

  it('prunes terminal history and opposite-branch owners from both partial indexes', () => {
    const rows: SyntheticCodeReview[] = [];
    const terminalStatuses = ['completed', 'failed', 'cancelled', 'interrupted'];
    for (let index = 0; index < 1200; index++) {
      rows.push({
        id: `user-terminal-${index.toString().padStart(5, '0')}`,
        owned_by_organization_id: null,
        owned_by_user_id: 'user-1',
        status: terminalStatuses[index % terminalStatuses.length] ?? 'completed',
        created_at: `2026-01-01T00:00:${index.toString().padStart(5, '0')}Z`,
      });
    }
    rows.push({
      id: 'user-pending-1',
      owned_by_organization_id: null,
      owned_by_user_id: 'user-1',
      status: 'pending',
      created_at: '2026-01-02T00:00:00000Z',
    });
    rows.push({
      id: 'user-queued-1',
      owned_by_organization_id: null,
      owned_by_user_id: 'user-1',
      status: 'queued',
      created_at: '2026-01-03T00:00:00000Z',
    });
    rows.push({
      id: 'user-running-1',
      owned_by_organization_id: null,
      owned_by_user_id: 'user-1',
      status: 'running',
      created_at: '2026-01-04T00:00:00000Z',
    });
    for (let index = 0; index < 500; index++) {
      rows.push({
        id: `org-terminal-${index.toString().padStart(5, '0')}`,
        owned_by_organization_id: 'org-1',
        owned_by_user_id: null,
        status: terminalStatuses[index % terminalStatuses.length] ?? 'completed',
        created_at: `2026-02-01T00:00:${index.toString().padStart(5, '0')}Z`,
      });
    }
    rows.push({
      id: 'org-pending-1',
      owned_by_organization_id: 'org-1',
      owned_by_user_id: null,
      status: 'pending',
      created_at: '2026-02-02T00:00:00000Z',
    });

    const indexes = indexDefinitions(schema.cloud_agent_code_reviews);
    const userIndex = indexes.get(USER_INDEX);
    const orgIndex = indexes.get(ORG_INDEX);
    if (!userIndex || !orgIndex) throw new Error('missing in-flight owner index');

    const userWorkCount = indexWorkCount(userIndex, rows, { type: 'user', id: 'user-1' });
    const orgWorkCount = indexWorkCount(orgIndex, rows, { type: 'org', id: 'org-1' });

    expect(rows).toHaveLength(1704);
    expect(userWorkCount).toBe(3);
    expect(orgWorkCount).toBe(1);
  });
});
