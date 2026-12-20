/**
 * Guards the partial composite SLA-due indexes on `security_findings`:
 * `idx_security_findings_org_open_sla_due_at` on `(owned_by_organization_id, sla_due_at)` and
 * `idx_security_findings_user_open_sla_due_at` on `(owned_by_user_id, sla_due_at)`, both limited
 * to open findings owned by an organization or user with a non-null SLA due date.
 * Like `migration-journal.test.ts` this reads generated files and schema definitions only,
 * so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0541_security_findings_open_sla_due_at_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_security_findings_org_open_sla_due_at';
const USER_INDEX_NAME = 'idx_security_findings_user_open_sla_due_at';

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  method: string | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    const method = (index.config as { method?: string }).method;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const name = (column as { name?: unknown }).name;
          return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently ?? false,
        method,
        where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
      },
    ]);
  }
  return new Map(entries);
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

type FindingRow = {
  owned_by_organization_id: string | null;
  owned_by_user_id: string | null;
  status: string;
  sla_due_at: string | null;
};

function hasOpenSlaDueIndex(
  indexes: Map<string, DeclaredIndex>,
  ownerColumn: 'owned_by_organization_id' | 'owned_by_user_id'
): boolean {
  const name = ownerColumn === 'owned_by_organization_id' ? ORG_INDEX_NAME : USER_INDEX_NAME;
  const index = indexes.get(name);
  if (!index || index.concurrently !== true || index.unique !== false || index.method !== 'btree')
    return false;
  if (
    index.columns.length !== 2 ||
    index.columns[0] !== ownerColumn ||
    index.columns[1] !== 'sla_due_at'
  )
    return false;
  if (!index.where) return false;
  const where = index.where.sql;
  return (
    where.includes(`"security_findings"."${ownerColumn}" IS NOT NULL`) &&
    where.includes(`"security_findings"."status" = 'open'`) &&
    where.includes(`"security_findings"."sla_due_at" IS NOT NULL`)
  );
}

/**
 * Deterministic structural planner model for hourly SLA candidate discovery: equality on the
 * owner column and a bounded `sla_due_at` range over open findings. Without the matching partial
 * composite index (or with one that is not constrained to open rows with a due date), unrelated
 * terminal and owner-less rows are scanned.
 */
function slaCandidateWork(
  indexes: Map<string, DeclaredIndex>,
  rows: FindingRow[],
  ownerColumn: 'owned_by_organization_id' | 'owned_by_user_id',
  ownerId: string
): number {
  const matched = rows.filter(
    row => row[ownerColumn] === ownerId && row.status === 'open' && row.sla_due_at !== null
  ).length;
  return hasOpenSlaDueIndex(indexes, ownerColumn) ? matched + 1 : rows.length + matched;
}

describe('security_findings open SLA due partial composite indexes migration', () => {
  it('declares the concurrent partial composite indexes for organizations and users', () => {
    const indexes = indexDefinitions(schema.security_findings);
    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: ['owned_by_organization_id', 'sla_due_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: '"security_findings"."owned_by_organization_id" IS NOT NULL AND "security_findings"."status" = \'open\' AND "security_findings"."sla_due_at" IS NOT NULL',
        params: [],
      },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: ['owned_by_user_id', 'sla_due_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: {
        sql: '"security_findings"."owned_by_user_id" IS NOT NULL AND "security_findings"."status" = \'open\' AND "security_findings"."sla_due_at" IS NOT NULL',
        params: [],
      },
    });
  });

  it('keeps the existing security_findings indexes unchanged', () => {
    const indexes = indexDefinitions(schema.security_findings);
    expect(indexes.get('uq_security_findings_user_source')).toBeDefined();
    expect(indexes.get('uq_security_findings_org_source')).toBeDefined();
    expect(indexes.get('uq_security_findings_user_repository_source')?.concurrently).toBe(true);
    expect(indexes.get('uq_security_findings_org_repository_source')?.concurrently).toBe(true);
    expect(indexes.get('idx_security_findings_sla_due_at')).toBeDefined();
    expect(indexes.get('idx_security_findings_org_id')).toBeDefined();
    expect(indexes.get('idx_security_findings_user_id')).toBeDefined();
    expect(indexes.get('idx_security_findings_org_analysis_in_flight')).toBeDefined();
    expect(indexes.get('idx_security_findings_user_analysis_in_flight')).toBeDefined();
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(541);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0540_github_branch_prs_tenant_url_branch_indexes');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const indexes = currentSnapshot.tables['public.security_findings']?.indexes;
    expect(indexes?.[ORG_INDEX_NAME]).toEqual({
      name: ORG_INDEX_NAME,
      columns: [
        { expression: 'owned_by_organization_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'sla_due_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where:
        '"security_findings"."owned_by_organization_id" IS NOT NULL AND "security_findings"."status" = \'open\' AND "security_findings"."sla_due_at" IS NOT NULL',
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(indexes?.[USER_INDEX_NAME]).toEqual({
      name: USER_INDEX_NAME,
      columns: [
        { expression: 'owned_by_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'sla_due_at', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where:
        '"security_findings"."owned_by_user_id" IS NOT NULL AND "security_findings"."status" = \'open\' AND "security_findings"."sla_due_at" IS NOT NULL',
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "security_findings" USING btree ("owned_by_organization_id","sla_due_at") WHERE "security_findings"."owned_by_organization_id" IS NOT NULL AND "security_findings"."status" = 'open' AND "security_findings"."sla_due_at" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "security_findings" USING btree ("owned_by_user_id","sla_due_at") WHERE "security_findings"."owned_by_user_id" IS NOT NULL AND "security_findings"."status" = 'open' AND "security_findings"."sla_due_at" IS NOT NULL;`,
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

  it('looks up open SLA candidates without scanning terminal or other-owner findings', () => {
    const rows: FindingRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      owned_by_organization_id: index % 2 === 0 ? `org-${index % 100}` : null,
      owned_by_user_id: index % 2 === 1 ? `user-${index % 100}` : null,
      status: index % 3 === 0 ? 'fixed' : 'open',
      sla_due_at: index % 5 === 0 ? null : '2026-06-08T10:00:00.000Z',
    }));
    rows.push(
      {
        owned_by_organization_id: 'org-target',
        owned_by_user_id: null,
        status: 'open',
        sla_due_at: '2026-06-08T10:00:00.000Z',
      },
      {
        owned_by_user_id: 'user-target',
        owned_by_organization_id: null,
        status: 'open',
        sla_due_at: '2026-06-08T10:00:00.000Z',
      }
    );

    const indexes = indexDefinitions(schema.security_findings);
    const indexedOrg = slaCandidateWork(indexes, rows, 'owned_by_organization_id', 'org-target');
    const indexedUser = slaCandidateWork(indexes, rows, 'owned_by_user_id', 'user-target');
    const unindexed = slaCandidateWork(new Map(), rows, 'owned_by_organization_id', 'org-target');

    expect(indexedOrg).toBe(2);
    expect(indexedUser).toBe(2);
    expect(unindexed).toBe(rows.length + 1);
    expect(indexedOrg).toBeLessThan(unindexed / 1000);
    expect(indexedUser).toBeLessThan(unindexed / 1000);
  });
});
