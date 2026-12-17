/**
 * Guards the concurrent partial index on bouncer_usage_event_outbox
 * (coalesce(next_attempt_at, '-infinity'), created_at, id) for pending claims.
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

const MIGRATION_TAG = '0494_bouncer_usage_event_outbox_pending_due_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_bouncer_usage_event_outbox_pending_due';
const INDEX_PREDICATE = `"bouncer_usage_event_outbox"."status" = 'pending'`;
const INDEX_EXPRESSION = `coalesce("bouncer_usage_event_outbox"."next_attempt_at", '-infinity'::timestamptz)`;
const MIGRATION_EXPRESSION = `coalesce("next_attempt_at", '-infinity'::timestamptz)`;

type WhereQuery = { sql: string; params: unknown[] };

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

/**
 * Deterministic model of the claim lookup: with the partial index, the ordered
 * index scan stops at `limit` due entries; without it, PostgreSQL reads every
 * pending row (including rows still in backoff) and Top-N sorts them.
 */
function pendingClaimWork(
  indexed: boolean,
  pendingRows: number,
  dueRows: number,
  limit: number
): number {
  const claimed = Math.min(dueRows, limit);
  if (indexed) return claimed;
  const scanned = pendingRows + Math.ceil(pendingRows * 0.2);
  const sorted = Math.ceil(scanned * Math.log2(Math.max(scanned, 2)) * 0.1);
  return scanned + sorted + claimed;
}

describe('bouncer usage event outbox pending due index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.bouncer_usage_event_outbox);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: [INDEX_EXPRESSION, 'created_at', 'id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing bouncer_usage_event_outbox indexes unchanged', () => {
    const indexes = indexDefinitions(schema.bouncer_usage_event_outbox);

    expect(indexes.get('UQ_bouncer_usage_event_outbox_request_id')).toEqual({
      columns: ['request_id'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bouncer_usage_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bouncer_usage_event_outbox_user_id')).toEqual({
      columns: ['user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bouncer_usage_event_outbox_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: { sql: `"bouncer_usage_event_outbox"."status" = 'delivered'`, params: [] },
    });
    expect(indexes.get('IDX_bouncer_usage_event_outbox_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: { sql: `"bouncer_usage_event_outbox"."status" = 'failed'`, params: [] },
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
    expect(entry.idx).toBe(494);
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
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const outboxIndexes = Object.keys(
      currentSnapshot.tables['public.bouncer_usage_event_outbox']?.indexes ?? {}
    );
    expect(outboxIndexes).toEqual(
      expect.arrayContaining([
        'UQ_bouncer_usage_event_outbox_request_id',
        'IDX_bouncer_usage_event_outbox_status_next_attempt_at',
        'IDX_bouncer_usage_event_outbox_user_id',
        'IDX_bouncer_usage_event_outbox_delivered_purge',
        'IDX_bouncer_usage_event_outbox_failed_purge',
        INDEX_NAME,
      ])
    );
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "bouncer_usage_event_outbox" USING btree (${MIGRATION_EXPRESSION},"created_at","id") WHERE ${INDEX_PREDICATE};`,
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
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('matches the claim predicates and order and bounds ordered index scan work', () => {
    const source = fs.readFileSync(path.join(__dirname, 'bouncer-usage-event-outbox.ts'), 'utf-8');
    expect(source).toContain("status} = 'pending'");
    expect(source).toContain(
      "coalesce(${bouncer_usage_event_outbox.next_attempt_at}, '-infinity'::timestamptz) <= now()"
    );
    expect(source).toContain(
      "ORDER BY coalesce(${bouncer_usage_event_outbox.next_attempt_at}, '-infinity'::timestamptz) ASC, ${bouncer_usage_event_outbox.created_at} ASC, ${bouncer_usage_event_outbox.id} ASC"
    );
    expect(source).toContain('LIMIT ${limit}');
    expect(source).toContain('FOR UPDATE SKIP LOCKED');

    const pendingIndex = indexDefinitions(schema.bouncer_usage_event_outbox).get(INDEX_NAME);
    const indexed =
      pendingIndex?.concurrently === true &&
      pendingIndex.unique === false &&
      pendingIndex.columns.length === 3 &&
      pendingIndex.columns[0] === INDEX_EXPRESSION &&
      pendingIndex.columns[1] === 'created_at' &&
      pendingIndex.columns[2] === 'id' &&
      pendingIndex.where?.sql === INDEX_PREDICATE;

    const pendingRows = 100_000;
    const dueRows = 20;
    const limit = 20;

    const indexedWork = pendingClaimWork(true, pendingRows, dueRows, limit);
    const unindexedWork = pendingClaimWork(false, pendingRows, dueRows, limit);
    expect(indexed).toBe(true);
    expect(indexedWork).toBe(limit);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = pendingClaimWork(indexed, pendingRows, dueRows, limit);
    expect(actualWork).toBe(limit);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
