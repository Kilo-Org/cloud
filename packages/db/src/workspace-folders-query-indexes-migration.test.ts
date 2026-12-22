/**
 * Guards the concurrent partial indexes added for workspace folder queries:
 * - `IDX_cli_sessions_v2_user_session_scope_ungrouped` on `cli_sessions_v2`
 *   for ungrouped owner-scoped descendant session updates.
 * - `IDX_operation_ledgers_create_cloud_session_id` on `operation_ledgers`
 *   for runtime-location lookups by canonical Cloud Agent session id.
 * Reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0548_workspace_folders_query_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const SESSION_INDEX = 'IDX_cli_sessions_v2_user_session_scope_ungrouped';
const SESSION_WHERE =
  '"cli_sessions_v2"."cloud_agent_worktree_id" IS NULL AND "cli_sessions_v2"."cloud_agent_session_scope_id" IS NOT NULL';
const LEDGER_INDEX = 'IDX_operation_ledgers_create_cloud_session_id';
const LEDGER_SCHEMA_EXPRESSION =
  '("operation_ledgers"."canonical_result"->>\'cloudAgentSessionId\')';
const LEDGER_SNAPSHOT_EXPRESSION = '("canonical_result"->>\'cloudAgentSessionId\')';
const LEDGER_WHERE =
  '"operation_ledgers"."domain" = \'session\' AND "operation_ledgers"."intent" = \'create_cloud\' AND "operation_ledgers"."resource_key" IS NULL AND "operation_ledgers"."canonical_result"->>\'cloudAgentSessionId\' IS NOT NULL';

type IndexColumn = { name: string; order: string; nulls: string };
type DeclaredIndex = {
  columns: IndexColumn[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const entries: [string, DeclaredIndex][] = [];
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) throw new Error('index is missing a name');
    const where = index.config.where;
    entries.push([
      name,
      {
        columns: index.config.columns.map(column => {
          const columnName = (column as { name?: unknown }).name;
          const indexConfig = (column as { indexConfig?: { order?: string; nulls?: string } })
            .indexConfig;
          return {
            name:
              typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
            order: indexConfig?.order ?? 'asc',
            nulls: indexConfig?.nulls ?? 'last',
          };
        }),
        unique: index.config.unique,
        concurrently: index.config.concurrently,
        where: where ? (dialect.sqlToQuery(where) as { sql: string; params: unknown[] }) : null,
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

type SessionRow = {
  kilo_user_id: string;
  cloud_agent_worktree_id: string | null;
  cloud_agent_session_scope_id: string | null;
  parent_session_id: string | null;
};

type LedgerRow = {
  kilo_user_id: string;
  domain: string;
  intent: string;
  resource_key: string | null;
  canonical_result: { cloudAgentSessionId?: string } | null;
};

/**
 * Deterministic structural work model. The partial indexes restrict both
 * lookups to the matching rows: ungrouped owner-scoped sessions for folder
 * moves, and `create_cloud` session ledgers with a canonical session id for
 * runtime locations. Without them every owner row is visited.
 */
function sessionScopeWork(
  indexes: Map<string, DeclaredIndex>,
  rows: SessionRow[],
  kiloUserId: string
): number {
  const index = indexes.get(SESSION_INDEX);
  const hasPartialIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === SESSION_WHERE &&
    index.columns.length === 2 &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[1]?.name === 'cloud_agent_session_scope_id';
  if (!hasPartialIndex) {
    return rows.filter(row => row.kilo_user_id === kiloUserId).length;
  }
  return rows.filter(
    row =>
      row.kilo_user_id === kiloUserId &&
      row.cloud_agent_worktree_id === null &&
      row.cloud_agent_session_scope_id !== null
  ).length;
}

function runtimeLocationWork(
  indexes: Map<string, DeclaredIndex>,
  rows: LedgerRow[],
  kiloUserId: string,
  cloudAgentSessionId: string
): number {
  const index = indexes.get(LEDGER_INDEX);
  const hasPartialIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === LEDGER_WHERE &&
    index.columns.length === 2 &&
    index.columns[0]?.name === 'kilo_user_id' &&
    index.columns[1]?.name === LEDGER_SCHEMA_EXPRESSION;
  if (!hasPartialIndex) {
    return rows.filter(row => row.kilo_user_id === kiloUserId).length;
  }
  return rows.filter(
    row =>
      row.kilo_user_id === kiloUserId &&
      row.domain === 'session' &&
      row.intent === 'create_cloud' &&
      row.resource_key === null &&
      row.canonical_result?.cloudAgentSessionId === cloudAgentSessionId
  ).length;
}

describe('workspace folder query indexes', () => {
  it('declares the concurrent partial indexes in the schema', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    expect(sessionIndexes.get(SESSION_INDEX)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: 'cloud_agent_session_scope_id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: SESSION_WHERE, params: [] },
    });

    const ledgerIndexes = indexDefinitions(schema.operation_ledgers);
    expect(ledgerIndexes.get(LEDGER_INDEX)).toEqual({
      columns: [
        { name: 'kilo_user_id', order: 'asc', nulls: 'last' },
        { name: LEDGER_SCHEMA_EXPRESSION, order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: LEDGER_WHERE, params: [] },
    });
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(548);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0547_admin_factory_access');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    expect(currentSnapshot.tables['public.cli_sessions_v2']?.indexes[SESSION_INDEX]).toEqual({
      name: SESSION_INDEX,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        {
          expression: 'cloud_agent_session_scope_id',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: SESSION_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(currentSnapshot.tables['public.operation_ledgers']?.indexes[LEDGER_INDEX]).toEqual({
      name: LEDGER_INDEX,
      columns: [
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: LEDGER_SNAPSHOT_EXPRESSION, isExpression: true, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: LEDGER_WHERE,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${SESSION_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${SESSION_INDEX}" ON "cli_sessions_v2" USING btree ("kilo_user_id","cloud_agent_session_scope_id") WHERE ${SESSION_WHERE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${LEDGER_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${LEDGER_INDEX}" ON "operation_ledgers" USING btree ("kilo_user_id",${LEDGER_SNAPSHOT_EXPRESSION}) WHERE ${LEDGER_WHERE};`,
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('limits folder move and runtime-location scans to matching rows', () => {
    const sessionIndexes = indexDefinitions(schema.cli_sessions_v2);
    const otherSessions: SessionRow[] = Array.from({ length: 2000 }, (_, index) => ({
      kilo_user_id: 'user-a',
      cloud_agent_worktree_id: `worktree-${index}`,
      cloud_agent_session_scope_id: `scope-${index}`,
      parent_session_id: index % 4 === 0 ? 'parent' : null,
    }));
    const candidates: SessionRow[] = [
      {
        kilo_user_id: 'user-a',
        cloud_agent_worktree_id: null,
        cloud_agent_session_scope_id: 'scope-match',
        parent_session_id: 'parent',
      },
      {
        kilo_user_id: 'user-a',
        cloud_agent_worktree_id: null,
        cloud_agent_session_scope_id: 'scope-match-2',
        parent_session_id: null,
      },
    ];
    const unscoped: SessionRow = {
      kilo_user_id: 'user-a',
      cloud_agent_worktree_id: null,
      cloud_agent_session_scope_id: null,
      parent_session_id: null,
    };
    const sessions = [...otherSessions, unscoped, ...candidates];
    expect(sessionScopeWork(sessionIndexes, sessions, 'user-a')).toBe(2);

    const ledgerIndexes = indexDefinitions(schema.operation_ledgers);
    const otherLedgers: LedgerRow[] = Array.from({ length: 2000 }, (_, index) => ({
      kilo_user_id: 'user-a',
      domain: index % 2 === 0 ? 'sandbox_v1' : 'session',
      intent: index % 3 === 0 ? 'create_cloud' : 'delete_hosted_session',
      resource_key: index % 5 === 0 ? 'key' : null,
      canonical_result: index % 2 === 0 ? { cloudAgentSessionId: `workspace-${index}` } : null,
    }));
    const matchingLedgers: LedgerRow[] = [
      {
        kilo_user_id: 'user-a',
        domain: 'session',
        intent: 'create_cloud',
        resource_key: null,
        canonical_result: { cloudAgentSessionId: 'workspace-match' },
      },
    ];
    const ledgers = [...otherLedgers, ...matchingLedgers];
    expect(runtimeLocationWork(ledgerIndexes, ledgers, 'user-a', 'workspace-match')).toBe(1);
  });
});
