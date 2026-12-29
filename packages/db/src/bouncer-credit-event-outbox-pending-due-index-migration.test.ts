/**
 * Guards the concurrent partial due-claim index on bouncer_credit_event_outbox.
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

const MIGRATION_TAG = '0619_bouncer_credit_event_outbox_pending_due_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_bouncer_credit_event_outbox_pending_due';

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

function readOutboxSource(): string {
  return fs.readFileSync(path.join(__dirname, 'bouncer-credit-event-outbox.ts'), 'utf-8');
}

/**
 * Deterministic model of the due-claim query: a matching partial index serves
 * both the due range predicate and the ordering, so an ordered index scan
 * visits only the claimed due rows. Without it, the heap scan fetches every
 * pending row (backed-off rows included) and Top-N sorts them.
 */
function claimDueWork(
  indexed: boolean,
  backedOffPendingRows: number,
  duePendingRows: number,
  limit: number
): number {
  const claimed = Math.min(duePendingRows, limit);
  if (indexed) return claimed;
  const pendingRows = backedOffPendingRows + duePendingRows;
  return pendingRows + claimed + Math.ceil(pendingRows * 2);
}

describe('bouncer_credit_event_outbox pending due index', () => {
  it('declares the partial due-claim index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.bouncer_credit_event_outbox);

    const pendingDue = indexes.get(INDEX_NAME);
    expect(pendingDue?.columns).toEqual([
      `coalesce("bouncer_credit_event_outbox"."next_attempt_at", '-infinity'::timestamptz)`,
      'created_at',
      'id',
    ]);
    expect(pendingDue?.unique).toBe(false);
    expect(pendingDue?.concurrently).toBe(true);
    expect(pendingDue?.where).toEqual({
      sql: `"bouncer_credit_event_outbox"."status" = 'pending'`,
      params: [],
    });
  });

  it('keeps the existing indexes unchanged', () => {
    const indexes = indexDefinitions(schema.bouncer_credit_event_outbox);

    expect(indexes.get('UQ_bouncer_credit_event_outbox_event_id_type')).toEqual({
      columns: ['event_id', 'event_type'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bouncer_credit_event_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bouncer_credit_event_outbox_user_id')).toEqual({
      columns: ['user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_bouncer_credit_event_outbox_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_credit_event_outbox"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_bouncer_credit_event_outbox_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_credit_event_outbox"."status" = 'failed'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_bouncer_credit_event_outbox_pending_claim')).toEqual({
      columns: ['created_at', 'id'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_credit_event_outbox"."status" = 'pending'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_bouncer_credit_event_outbox_sending_reclaim')).toEqual({
      columns: ['claimed_at', 'id'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"bouncer_credit_event_outbox"."status" = 'sending'`,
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
    expect(entry.idx).toBe(619);
    expect(entry.when).toBeGreaterThan(1798471464954);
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
      currentSnapshot.tables['public.bouncer_credit_event_outbox']?.indexes ?? {}
    );
    expect(outboxIndexes).toEqual(
      expect.arrayContaining([
        'UQ_bouncer_credit_event_outbox_event_id_type',
        'IDX_bouncer_credit_event_outbox_status_next_attempt_at',
        'IDX_bouncer_credit_event_outbox_user_id',
        'IDX_bouncer_credit_event_outbox_delivered_purge',
        'IDX_bouncer_credit_event_outbox_failed_purge',
        'IDX_bouncer_credit_event_outbox_pending_claim',
        'IDX_bouncer_credit_event_outbox_sending_reclaim',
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "bouncer_credit_event_outbox" USING btree (coalesce("next_attempt_at", '-infinity'::timestamptz),"created_at","id") WHERE "bouncer_credit_event_outbox"."status" = 'pending';`,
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

  it('documents the due-claim ordering that the index serves', () => {
    const source = readOutboxSource();
    const match = source.match(
      /\/\*\*(?:(?!\*\/)[\s\S])*\*\/\s*export async function claimDueBouncerCreditEvents/
    );
    expect(match).not.toBeNull();
    const doc = match?.[0] ?? '';
    expect(doc).not.toContain('ordered oldest-first');
    expect(doc).toContain('First-attempt rows');
    expect(doc).toContain('ordered by `next_attempt_at`');
    expect(doc).toContain('`created_at` and `id` as tie-breakers');
  });

  it('aligns the due-claim query with the partial index and bounds ordered scan work', () => {
    const source = readOutboxSource();
    expect(source).toContain(
      `coalesce(\${bouncer_credit_event_outbox.next_attempt_at}, '-infinity'::timestamptz) <= now()`
    );
    expect(source).toContain(
      `ORDER BY coalesce(\${bouncer_credit_event_outbox.next_attempt_at}, '-infinity'::timestamptz) ASC, \${bouncer_credit_event_outbox.created_at} ASC, \${bouncer_credit_event_outbox.id} ASC`
    );
    expect(source).toContain('FOR UPDATE SKIP LOCKED');
    expect(source).toContain('LIMIT ${limit}');
    expect(source).toContain(`WHERE \${bouncer_credit_event_outbox.status} = 'pending'`);

    const indexes = indexDefinitions(schema.bouncer_credit_event_outbox);
    const pendingDue = indexes.get(INDEX_NAME);
    const pendingDueIndexed =
      pendingDue?.concurrently === true &&
      pendingDue.columns.length === 3 &&
      pendingDue.columns[0] ===
        `coalesce("bouncer_credit_event_outbox"."next_attempt_at", '-infinity'::timestamptz)` &&
      pendingDue.columns[1] === 'created_at' &&
      pendingDue.columns[2] === 'id' &&
      pendingDue.where?.sql === `"bouncer_credit_event_outbox"."status" = 'pending'`;

    const backedOffRows = 50_000;
    const dueRows = 500;
    const limit = 100;

    const indexedWork = claimDueWork(true, backedOffRows, dueRows, limit);
    const unindexedWork = claimDueWork(false, backedOffRows, dueRows, limit);
    expect(pendingDueIndexed).toBe(true);
    expect(indexedWork).toBe(limit);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = claimDueWork(pendingDueIndexed, backedOffRows, dueRows, limit);
    expect(actualWork).toBe(limit);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
