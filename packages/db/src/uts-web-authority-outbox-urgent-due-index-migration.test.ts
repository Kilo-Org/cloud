/**
 * Guards the concurrent partial urgent-due index on web_uts_authority.uts_web_authority_outbox
 * and the bounded cron candidate windows in web-authority-drain that use it and the existing
 * due index. Like `migration-journal.test.ts` this reads generated files and schema/source
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0562_uts_web_authority_outbox_urgent_due_idx';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const URGENT_INDEX = 'uts_web_authority_outbox_urgent_due_idx';
const DUE_INDEX = 'uts_web_authority_outbox_due_idx';

const URGENT_PREDICATE =
  `NOT ("web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR ` +
  `"web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')) AND ` +
  `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL AND ` +
  `"web_uts_authority"."uts_web_authority_outbox"."kind" = 'revoke' AND ` +
  `"web_uts_authority"."uts_web_authority_outbox"."body"->>'reason' IN ('account_deleted', 'access_block')`;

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

function readDrainSource(): string {
  return fs.readFileSync(
    path.resolve(__dirname, '../../web-shared/src/lib/uts-bff/web-authority-drain.ts'),
    'utf-8'
  );
}

type OutboxRow = {
  stream: string;
  kind: string;
  dead_reason: string | null;
  urgentReason: string | null;
};

function isRetired(row: OutboxRow): boolean {
  return (
    row.stream === 'organization' || row.kind === 'membership' || row.kind === 'sso-organization'
  );
}

function isUrgentDue(row: OutboxRow): boolean {
  return (
    !isRetired(row) &&
    row.dead_reason === null &&
    row.kind === 'revoke' &&
    (row.urgentReason === 'account_deleted' || row.urgentReason === 'access_block')
  );
}

/**
 * Deterministic structural work model for one cron candidate scan. With the
 * urgent partial index and ordered due index, each lane visits at most one
 * bounded window before per-subject ordering and locking. Without the urgent
 * index, urgent preemption has to scan the whole due/non-urgent backlog.
 */
function cronCandidateWork(
  indexes: Map<string, DeclaredIndex>,
  rows: OutboxRow[],
  windowSize: number,
  batchSize: number
): { urgentWindow: number; dueWindow: number; unboundedSort: number } {
  const urgentIndex = indexes.get(URGENT_INDEX);
  const hasUrgentIndex =
    urgentIndex?.concurrently === true &&
    urgentIndex.where?.sql === URGENT_PREDICATE &&
    urgentIndex.columns.length === 2 &&
    urgentIndex.columns[0] === 'due_at' &&
    urgentIndex.columns[1] === 'operation_id';
  const urgentDue = rows.filter(isUrgentDue).length;
  const due = rows.filter(row => !isRetired(row) && row.dead_reason === null).length;
  return {
    urgentWindow: hasUrgentIndex ? Math.min(urgentDue, windowSize) : due,
    dueWindow: Math.min(due, windowSize),
    unboundedSort: due + batchSize,
  };
}

describe('uts_web_authority_outbox urgent due index', () => {
  it('declares the urgent due index as concurrent and keeps the existing due index', () => {
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);

    expect(indexes.get(URGENT_INDEX)).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: true,
      where: { sql: URGENT_PREDICATE, params: [] },
    });
    expect(indexes.get(DUE_INDEX)).toEqual({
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
    expect(entry.idx).toBe(562);
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0561_snapshot.json'), 'utf-8')
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0562_snapshot.json'), 'utf-8')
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
    expect(outboxIndexes[URGENT_INDEX]?.concurrently).toBe(true);
    expect(outboxIndexes[URGENT_INDEX]?.where).toBe(URGENT_PREDICATE);
    expect(outboxIndexes[DUE_INDEX]).toBeDefined();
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

  it('breaks out the retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${URGENT_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${URGENT_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("due_at","operation_id") WHERE ${URGENT_PREDICATE};`,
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

  it('bounds urgent preemption when non-urgent due rows exceed the candidate window', () => {
    const rows: OutboxRow[] = [
      ...Array.from({ length: 50_000 }, () => ({
        stream: 'user',
        kind: 'email',
        dead_reason: null,
        urgentReason: null,
      })),
      ...Array.from({ length: 5 }, () => ({
        stream: 'user',
        kind: 'revoke',
        dead_reason: null,
        urgentReason: 'access_block',
      })),
    ];
    const windowSize = 128;
    const batchSize = 16;
    const indexes = indexDefinitions(schema.uts_web_authority_outbox);
    const indexed = cronCandidateWork(indexes, rows, windowSize, batchSize);
    const unindexed = cronCandidateWork(new Map(), rows, windowSize, batchSize);

    expect(indexed.urgentWindow).toBe(5);
    expect(indexed.dueWindow).toBe(windowSize);
    expect(indexed.urgentWindow + indexed.dueWindow).toBeLessThan(unindexed.unboundedSort / 100);
    expect(unindexed.urgentWindow).toBe(rows.length);
  });

  it('aligns the cron claim with bounded windows, urgent preemption and keyset pagination', () => {
    const source = readDrainSource();
    expect(source).toContain('WEB_AUTHORITY_CANDIDATE_WINDOW_SIZE');
    expect(source).toContain('urgent_window AS MATERIALIZED');
    expect(source).toContain('due_window AS MATERIALIZED');
    expect(source).toContain('preselected AS MATERIALIZED');
    expect(source).toContain(`q.body->>'reason' IN ('account_deleted', 'access_block')`);
    expect(source).toContain('ORDER BY q.due_at, q.operation_id');
    expect(source).toContain('LIMIT ${WEB_AUTHORITY_CANDIDATE_WINDOW_SIZE}');
    expect(source).toContain(
      `authorityCandidates(sql\`(q.stream, q.subject) IN (SELECT stream, subject FROM preselected)\`)`
    );
    expect(source).toContain(
      `(q.due_at, q.operation_id) > (\${urgentCursor.dueAt}::timestamptz, \${urgentCursor.operationId}::uuid)`
    );
    expect(source).toContain(
      `(q.due_at, q.operation_id) > (\${dueCursor.dueAt}::timestamptz, \${dueCursor.operationId}::uuid)`
    );
    expect(source).toContain('due_at::text FROM urgent_window');
    expect(source).toContain('operation_id::text FROM urgent_window');
    expect(source).toContain('due_at::text FROM due_window');
    expect(source).toContain('operation_id::text FROM due_window');
    expect(source).toContain('operation_id NOT IN (${sql.join(');
    // Explicit operation_id-scoped pushes keep their direct path.
    expect(source).toContain(
      'SELECT candidate.operation_id FROM (${authorityCandidates(subjects)}) candidate'
    );
    expect(source).toContain('LIMIT ${WEB_AUTHORITY_BATCH_SIZE} FOR UPDATE OF v SKIP LOCKED');
  });
});
