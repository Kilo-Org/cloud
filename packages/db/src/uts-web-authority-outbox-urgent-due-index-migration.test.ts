/**
 * Guards the concurrent partial index on urgent security revokes in
 * web_uts_authority.uts_web_authority_outbox. Like `migration-journal.test.ts`
 * this reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0543_uts_web_authority_outbox_urgent_due_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'uts_web_authority_outbox_urgent_due_idx';

const URGENT_PREDICATE =
  `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL AND ` +
  `"web_uts_authority"."uts_web_authority_outbox"."kind" = 'revoke' AND ` +
  `coalesce("web_uts_authority"."uts_web_authority_outbox"."body"->>'reason' IN ('account_deleted', 'access_block'), false)`;

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string, DeclaredIndex> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name ?? '',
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

type OutboxRow = {
  kind: string;
  body: Record<string, unknown>;
  dead_reason: string | null;
};

function isUrgentRevoke(row: OutboxRow): boolean {
  if (row.dead_reason !== null || row.kind !== 'revoke') return false;
  const reason = row.body.reason;
  return reason === 'account_deleted' || reason === 'access_block';
}

/**
 * Deterministic structural work model. The urgent claim scans only rows
 * matching its partial index predicate when the matching concurrent index is
 * declared; without it every row in the outbox is visited.
 */
function urgentScanRows(indexes: Map<string, DeclaredIndex>, rows: OutboxRow[]): number {
  const urgentIndex = indexes.get(INDEX_NAME);
  const hasUrgentIndex =
    urgentIndex?.concurrently === true &&
    urgentIndex.unique === false &&
    urgentIndex.where?.sql === URGENT_PREDICATE &&
    urgentIndex.columns.length === 2 &&
    urgentIndex.columns[0] === 'due_at' &&
    urgentIndex.columns[1] === 'operation_id';
  return hasUrgentIndex ? rows.filter(isUrgentRevoke).length : rows.length;
}

describe('uts_web_authority_outbox urgent due index', () => {
  it('declares the urgent due index as a concurrent partial index on due_at and operation_id', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: true,
      where: { sql: URGENT_PREDICATE, params: [] },
    });
  });

  it('keeps the existing due index unchanged', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL`,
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
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(543);
    expect(entry.when).toBeGreaterThan(previous.when);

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
      tables: Record<
        string,
        { indexes: Record<string, { where?: string; concurrently?: boolean }> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const outboxIndexes =
      currentSnapshot.tables['web_uts_authority.uts_web_authority_outbox']?.indexes ?? {};
    expect(Object.keys(outboxIndexes)).toEqual(
      expect.arrayContaining(['uts_web_authority_outbox_due_idx', INDEX_NAME])
    );
    expect(outboxIndexes[INDEX_NAME]?.concurrently).toBe(true);
    expect(outboxIndexes[INDEX_NAME]?.where).toBe(URGENT_PREDICATE);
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("due_at","operation_id") WHERE ${URGENT_PREDICATE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"\."[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('scans only urgent revokes matching the partial index predicate', () => {
    const normalRows: OutboxRow[] = Array.from({ length: 50_000 }, () => ({
      kind: 'email',
      body: {},
      dead_reason: null,
    }));
    const rows: OutboxRow[] = [
      ...normalRows,
      { kind: 'revoke', body: { reason: 'account_deleted' }, dead_reason: null },
      { kind: 'revoke', body: { reason: 'access_block' }, dead_reason: null },
      { kind: 'revoke', body: { reason: 'account_reset' }, dead_reason: null },
      { kind: 'revoke', body: { reason: 'account_deleted' }, dead_reason: 'invalid_event' },
    ];

    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    const indexed = urgentScanRows(indexes, rows);
    const unindexed = urgentScanRows(new Map(), rows);

    expect(indexed).toBe(2);
    expect(unindexed).toBe(rows.length);
    expect(indexed).toBeLessThan(unindexed / 1000);
    expect(urgentScanRows(indexes, normalRows)).toBe(0);
  });
});
