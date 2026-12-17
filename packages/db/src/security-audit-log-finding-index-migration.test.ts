/**
 * Guards the concurrent partial index used by `getRemediationTimeline`:
 * `IDX_security_audit_log_finding_effective_at` on `security_audit_log`
 * (`finding_id`, `coalesce(occurred_at, created_at)`) where `finding_id` is
 * not null. Like `migration-journal.test.ts` this reads generated files and
 * schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0500_security_audit_log_finding_effective_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_security_audit_log_finding_effective_at';
const EFFECTIVE_AT_SCHEMA_EXPRESSION =
  'coalesce("security_audit_log"."occurred_at", "security_audit_log"."created_at")';
const EFFECTIVE_AT_SNAPSHOT_EXPRESSION = 'coalesce("occurred_at", "created_at")';

type IndexColumn = { name: string };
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

type AuditRow = {
  finding_id: string | null;
  action: string;
  occurred_at: string | null;
  created_at: string;
};

/**
 * Counts the work a planner does for the timeline query: filter by
 * `finding_id`, order by the coalesced effective time. An index that starts
 * with `finding_id` and carries the coalesced expression as its next column
 * serves both the equality predicate and the ordering.
 */
function planTimelineLookup(
  index: { columns: IndexColumn[]; where: string | null } | undefined,
  rows: AuditRow[],
  findingId: string
) {
  const supportsFinding = index?.columns[0]?.name === 'finding_id';
  const predicatesFinding = index?.where?.includes('"finding_id" IS NOT NULL') ?? false;
  const matching = rows.filter(row => row.finding_id === findingId);
  if (!supportsFinding || !predicatesFinding) {
    return {
      indexProbes: 0,
      heapFetches: rows.length,
      sorts: matching.length,
      matched: matching.length,
    };
  }
  const supportsOrder = index?.columns[1]?.name === EFFECTIVE_AT_SCHEMA_EXPRESSION;
  return {
    indexProbes: matching.length,
    heapFetches: matching.length,
    sorts: supportsOrder ? 0 : matching.length,
    matched: matching.length,
  };
}

describe('security audit log finding effective_at index', () => {
  it('declares the concurrent partial index on finding_id and coalesced effective time', () => {
    const indexes = indexDefinitions(schema.security_audit_log);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [
        { name: 'finding_id', order: 'asc', nulls: 'last' },
        { name: EFFECTIVE_AT_SCHEMA_EXPRESSION, order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: '"security_audit_log"."finding_id" IS NOT NULL',
    });
  });

  it('keeps every existing index unchanged', () => {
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
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "security_audit_log" USING btree ("finding_id",${EFFECTIVE_AT_SNAPSHOT_EXPRESSION}) WHERE "security_audit_log"."finding_id" IS NOT NULL;`,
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
    expect(currentSnapshot.tables['public.security_audit_log']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'finding_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: EFFECTIVE_AT_SNAPSHOT_EXPRESSION,
          isExpression: true,
          asc: true,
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

  it('serves finding timelines from the partial index without sorts', () => {
    const rows: AuditRow[] = [];
    for (let finding = 0; finding < 12; finding++) {
      for (let event = 0; event < 50; event++) {
        rows.push({
          finding_id: finding === 11 ? null : `finding-${finding}`,
          action: 'security.finding.analysis_completed',
          occurred_at:
            event % 2 === 0 ? `2026-01-01T00:${String(event).padStart(2, '0')}:00Z` : null,
          created_at: `2026-01-01T00:${String(event).padStart(2, '0')}:30Z`,
        });
      }
    }

    const indexes = indexDefinitions(schema.security_audit_log);
    expect(rows).toHaveLength(600);
    expect(planTimelineLookup(indexes.get(INDEX_NAME), rows, 'finding-3')).toEqual({
      indexProbes: 50,
      heapFetches: 50,
      sorts: 0,
      matched: 50,
    });
    expect(
      planTimelineLookup(indexes.get('IDX_security_audit_log_org_occurred'), rows, 'finding-3')
    ).toEqual({
      indexProbes: 0,
      heapFetches: 600,
      sorts: 50,
      matched: 50,
    });
  });
});
