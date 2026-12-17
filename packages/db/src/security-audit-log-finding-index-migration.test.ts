/**
 * Guards the concurrent partial index for `getRemediationTimeline`:
 * `IDX_security_audit_log_finding_effective_at` on
 * `security_audit_log (finding_id, COALESCE(occurred_at, created_at))
 * WHERE finding_id IS NOT NULL`.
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

const MIGRATION_TAG = '0491_security_audit_log_finding_effective_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_security_audit_log_finding_effective_at';

type IndexColumn = { name: string };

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
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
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

type SyntheticAuditRow = {
  finding_id: string | null;
  action: string;
  occurred_at: string | null;
  created_at: string;
  owned_by_organization_id: string;
};

const REMEDIATION_ACTIONS = new Set(['remediation_started', 'remediation_succeeded']);

/**
 * Counts the work a planner does for the `getRemediationTimeline` query:
 * `WHERE finding_id = $1 AND action IN (...) ORDER BY COALESCE(occurred_at, created_at) ASC`.
 * Only an index leading on `finding_id`, whose second key is the effective
 * timestamp, and whose partial predicate keeps non-finding rows out can serve
 * the query in order without scanning other tenants or sorting.
 */
function planWork(
  index: { columns: IndexColumn[]; where: string | null },
  rows: SyntheticAuditRow[],
  findingId: string
) {
  const [first, second] = index.columns;
  const isPartialOnFinding = index.where?.endsWith('"finding_id" IS NOT NULL') ?? false;
  const matchesQuery =
    first?.name === 'finding_id' &&
    second?.name ===
      'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")' &&
    isPartialOnFinding;

  if (!matchesQuery) {
    const matching = rows.filter(
      row => row.finding_id === findingId && REMEDIATION_ACTIONS.has(row.action)
    );
    const indexEntries = rows.length;
    const sortComparisons = Math.max(0, matching.length - 1);
    return {
      indexEntries,
      sortComparisons,
      total: indexEntries + sortComparisons,
    };
  }

  const matching = rows.filter(
    row => row.finding_id === findingId && REMEDIATION_ACTIONS.has(row.action)
  );
  return {
    indexEntries: matching.length,
    sortComparisons: 0,
    total: matching.length,
  };
}

describe('security audit log finding effective-at index', () => {
  it('declares the concurrent partial expression index on finding_id', () => {
    const indexes = indexDefinitions(schema.security_audit_log);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'finding_id' },
        {
          name: 'COALESCE("security_audit_log"."occurred_at", "security_audit_log"."created_at")',
        },
      ],
      unique: false,
      concurrently: true,
      where: '"security_audit_log"."finding_id" IS NOT NULL',
    });
  });

  it('keeps every existing index and check constraint unchanged', () => {
    const indexes = indexDefinitions(schema.security_audit_log);
    expect([...indexes.keys()]).toEqual([
      'IDX_security_audit_log_org_created',
      'IDX_security_audit_log_user_created',
      'IDX_security_audit_log_resource',
      'IDX_security_audit_log_actor',
      'IDX_security_audit_log_action',
      'UQ_security_audit_log_org_event_key',
      'UQ_security_audit_log_user_event_key',
      'IDX_security_audit_log_org_occurred',
      'IDX_security_audit_log_user_occurred',
      INDEX_NAME,
    ]);
    expect(indexes.get('IDX_security_audit_log_action')).toEqual({
      columns: [{ name: 'action' }, { name: 'created_at' }],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_security_audit_log_user_occurred')).toEqual({
      columns: [{ name: 'owned_by_user_id' }, { name: 'occurred_at' }, { name: 'id' }],
      unique: false,
      concurrently: undefined,
      where:
        '"security_audit_log"."owned_by_user_id" IS NOT NULL AND "security_audit_log"."occurred_at" IS NOT NULL',
    });

    const tableConfig = getTableConfig(schema.security_audit_log);
    expect(tableConfig.checks.map(check => check.name).sort()).toEqual([
      'security_audit_log_action_check',
      'security_audit_log_actor_type_check',
      'security_audit_log_owner_check',
      'security_audit_log_source_context_check',
    ]);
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
    expect(currentSnapshot.tables['public.security_audit_log']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'finding_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'COALESCE("occurred_at", "created_at")',
          asc: true,
          isExpression: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: '"security_audit_log"."finding_id" IS NOT NULL',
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "security_audit_log" USING btree ("finding_id",COALESCE("occurred_at", "created_at")) WHERE "security_audit_log"."finding_id" IS NOT NULL;`,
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

  it('aligns the index with getRemediationTimeline', () => {
    const source = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        '..',
        'apps',
        'web',
        'src',
        'lib',
        'security-agent',
        'router',
        'shared-handlers.ts'
      ),
      'utf-8'
    );
    expect(source).toContain(
      'sql<string>`COALESCE(${security_audit_log.occurred_at}, ${security_audit_log.created_at})`'
    );
    expect(source).toContain('eq(security_audit_log.finding_id, findingId)');
    expect(source).toContain('asc(effectiveAt)');
  });

  it('reduces remediation timeline lookups to matching finding only', () => {
    const rows: SyntheticAuditRow[] = [];
    for (let organization = 0; organization < 10; organization++) {
      for (let finding = 0; finding < 100; finding++) {
        rows.push({
          finding_id: `finding-${organization}-${finding}`,
          action: finding === 99 ? 'remediation_succeeded' : 'remediation_started',
          occurred_at: `2026-01-${((finding % 28) + 1).toString().padStart(2, '0')}T00:00:00Z`,
          created_at: '2026-01-01T00:00:00Z',
          owned_by_organization_id: `org-${organization}`,
        });
      }
      for (let audit = 0; audit < 100; audit++) {
        rows.push({
          finding_id: null,
          action: 'remediation_started',
          occurred_at: null,
          created_at: '2026-01-01T00:00:00Z',
          owned_by_organization_id: `org-${organization}`,
        });
      }
    }

    const indexes = indexDefinitions(schema.security_audit_log);
    const findingIndex = indexes.get(INDEX_NAME);
    const legacyActionIndex = indexes.get('IDX_security_audit_log_action');
    if (!findingIndex || !legacyActionIndex) {
      throw new Error('missing security audit log index');
    }

    expect(rows).toHaveLength(2000);
    expect(planWork(findingIndex, rows, 'finding-3-99')).toEqual({
      indexEntries: 1,
      sortComparisons: 0,
      total: 1,
    });
    expect(planWork(legacyActionIndex, rows, 'finding-3-99')).toEqual({
      indexEntries: 2000,
      sortComparisons: 0,
      total: 2000,
    });

    const best = Math.min(
      ...[...indexes.values()].map(index => planWork(index, rows, 'finding-3-99').total)
    );
    expect(best).toBe(1);
  });
});
