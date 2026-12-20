/**
 * Guards the concurrent partial expression index added to `operation_ledgers`
 * for cloud session allocation lookups. `readSessionAllocations` and
 * `readWorktreeRuntimeLocations` filter a user's session-domain ledger rows by
 * `intent = 'create_cloud'` and `canonical_result->>'cloudAgentSessionId'`; the
 * index turns that scan with per-row JSONB extraction into targeted probes.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0541_operation_ledgers_session_create_cloud_session_id_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_operation_ledgers_session_create_cloud_session_id';

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean;
  concurrently: boolean;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      const name = index.config.name;
      if (!name) throw new Error('index name missing');
      return [
        name,
        {
          columns: index.config.columns.map(column => {
            const columnName = (column as { name?: unknown }).name;
            return typeof columnName === 'string'
              ? columnName
              : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently ?? false,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<
    string,
    { indexes: Record<string, { columns: { expression: string; isExpression: boolean }[] }> }
  >;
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

function readSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, relativePath), 'utf-8');
}

type LedgerRow = {
  kiloUserId: string;
  domain: string;
  intent: string;
  cloudAgentSessionId: string | null;
};

/**
 * Deterministic structural work model for a cloud session allocation lookup.
 * Without the partial expression index PostgreSQL scans every row for the user
 * (or every session-domain row via the unique index) and extracts the JSONB
 * field per row. With the index it probes only the matching rows.
 */
function allocationLookupWork(
  indexes: Map<string, DeclaredIndex>,
  rows: LedgerRow[],
  kiloUserId: string,
  cloudAgentSessionId: string
): number {
  const matches = rows.filter(
    row =>
      row.kiloUserId === kiloUserId &&
      row.domain === 'session' &&
      row.intent === 'create_cloud' &&
      row.cloudAgentSessionId === cloudAgentSessionId
  ).length;
  const index = indexes.get(INDEX_NAME);
  const covered =
    index?.concurrently === true &&
    index.columns.length === 2 &&
    index.columns[0] === 'kilo_user_id' &&
    index.columns[1] === `("canonical_result"->>'cloudAgentSessionId')` &&
    index.where?.sql ===
      `"operation_ledgers"."domain" = 'session' AND "operation_ledgers"."intent" = 'create_cloud' AND "operation_ledgers"."canonical_result"->>'cloudAgentSessionId' IS NOT NULL`;
  if (covered) return matches + 1;
  return rows.length;
}

describe('operation_ledgers cloud session allocation index', () => {
  it('declares the partial expression index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    const allocation = indexes.get(INDEX_NAME);

    expect(allocation?.columns).toEqual([
      'kilo_user_id',
      `("canonical_result"->>'cloudAgentSessionId')`,
    ]);
    expect(allocation?.unique).toBe(false);
    expect(allocation?.concurrently).toBe(true);
    expect(allocation?.where?.params).toEqual([]);
    expect(allocation?.where?.sql).toBe(
      `"operation_ledgers"."domain" = 'session' AND "operation_ledgers"."intent" = 'create_cloud' AND "operation_ledgers"."canonical_result"->>'cloudAgentSessionId' IS NOT NULL`
    );
  });

  it('keeps every existing index on operation_ledgers unchanged', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect(indexes.get('UQ_operation_ledgers_kilo_user_id_domain_operation_key')?.columns).toEqual([
      'kilo_user_id',
      'domain',
      'operation_key',
    ]);
    expect(indexes.get('IDX_operation_ledgers_status_expires_at')?.columns).toEqual([
      'status',
      'expires_at',
    ]);
    expect(indexes.get('IDX_operation_ledgers_sandbox_v1_expires_at')?.columns).toEqual([
      'expires_at',
    ]);
    expect(indexes.get('IDX_operation_ledgers_admin_renewal_batch')?.columns).toEqual([
      'intent',
      'resource_key',
      'status',
    ]);
    expect(indexes.get('IDX_operation_ledgers_provider_ref')?.columns).toEqual(['provider_ref']);
    expect(indexes.get('IDX_operation_ledgers_code_review_operation_key')?.columns).toEqual([
      'operation_key',
    ]);
    expect([...indexes.keys()]).toEqual([
      'UQ_operation_ledgers_kilo_user_id_domain_operation_key',
      'IDX_operation_ledgers_status_expires_at',
      'IDX_operation_ledgers_sandbox_v1_expires_at',
      'IDX_operation_ledgers_admin_renewal_batch',
      'IDX_operation_ledgers_provider_ref',
      'IDX_operation_ledgers_code_review_operation_key',
      INDEX_NAME,
    ]);
  });

  it('turns allocation lookups into targeted index probes', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    const rows: LedgerRow[] = [];
    for (let i = 0; i < 1000; i++) {
      rows.push({
        kiloUserId: i % 2 === 0 ? 'user-a' : 'user-b',
        domain: 'session',
        intent: i % 4 === 0 ? 'create_cloud' : 'archive',
        cloudAgentSessionId: `session-${i}`,
      });
    }
    // A few matching allocations for the queried session.
    rows.push({
      kiloUserId: 'user-a',
      domain: 'session',
      intent: 'create_cloud',
      cloudAgentSessionId: 'target-session',
    });
    rows.push({
      kiloUserId: 'user-a',
      domain: 'session',
      intent: 'create_cloud',
      cloudAgentSessionId: 'target-session',
    });

    const work = allocationLookupWork(indexes, rows, 'user-a', 'target-session');
    expect(work).toBeLessThan(rows.length);
    expect(work).toBe(3);
  });

  it('links the generated snapshot to 0540 and records the index', () => {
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
    expect(
      currentSnapshot.tables['public.operation_ledgers']?.indexes[INDEX_NAME]?.columns
    ).toEqual([
      { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
      {
        expression: `("canonical_result"->>'cloudAgentSessionId')`,
        isExpression: true,
        asc: true,
        nulls: 'last',
      },
    ]);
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "operation_ledgers" USING btree ("kilo_user_id",("canonical_result"->>'cloudAgentSessionId')) WHERE "operation_ledgers"."domain" = 'session' AND "operation_ledgers"."intent" = 'create_cloud' AND "operation_ledgers"."canonical_result"->>'cloudAgentSessionId' IS NOT NULL;`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('matches the allocation lookup predicates without query changes', () => {
    const sessionAllocations = readSource(
      '../../../services/session-ingest/src/services/worktree-allocation.ts'
    );
    expect(sessionAllocations).toContain('eq(operation_ledgers.kilo_user_id, kiloUserId)');
    expect(sessionAllocations).toContain("eq(operation_ledgers.domain, 'session')");
    expect(sessionAllocations).toContain("eq(operation_ledgers.intent, 'create_cloud')");
    expect(sessionAllocations).toContain(
      "${operation_ledgers.canonical_result}->>'cloudAgentSessionId'"
    );

    const workspaceFolders = readSource(
      '../../../apps/web/src/routers/workspace-folders-router.ts'
    );
    expect(workspaceFolders).toContain('eq(operation_ledgers.kilo_user_id, scope.userId)');
    expect(workspaceFolders).toContain("eq(operation_ledgers.domain, 'session')");
    expect(workspaceFolders).toContain("eq(operation_ledgers.intent, 'create_cloud')");
    expect(workspaceFolders).toContain(
      "${operation_ledgers.canonical_result}->>'cloudAgentSessionId'"
    );
  });
});
