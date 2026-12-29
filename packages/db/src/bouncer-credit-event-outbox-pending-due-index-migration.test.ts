/**
 * Guards the concurrent partial pending-due index on bouncer_credit_event_outbox.
 * Like `migration-journal.test.ts`, this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0640_bouncer_credit_event_outbox_pending_due_index';
const INDEX_NAME = 'IDX_bouncer_credit_event_outbox_pending_due';
const TABLE_NAME = 'bouncer_credit_event_outbox';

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

describe('bouncer_credit_event_outbox pending-due index', () => {
  it('declares the partial pending-due index as concurrent in the schema', () => {
    const indexes = indexDefinitions(schema.bouncer_credit_event_outbox);
    const pendingDue = indexes.get(INDEX_NAME);
    expect(pendingDue).toEqual({
      columns: [
        `coalesce("${TABLE_NAME}"."next_attempt_at", '-infinity'::timestamptz)`,
        'created_at',
        'id',
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"${TABLE_NAME}"."status" = 'pending'`,
        params: [],
      },
    });
  });

  it('keeps the existing pending-claim index unchanged', () => {
    const indexes = indexDefinitions(schema.bouncer_credit_event_outbox);
    expect(indexes.get('IDX_bouncer_credit_event_outbox_pending_claim')).toEqual({
      columns: ['created_at', 'id'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"${TABLE_NAME}"."status" = 'pending'`,
        params: [],
      },
    });
  });

  it('uses a retry-safe concurrent migration matching the schema index', () => {
    const migration = fs.readFileSync(
      path.join(__dirname, 'migrations', `${MIGRATION_TAG}.sql`),
      'utf8'
    );
    expect(migration.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree (coalesce("next_attempt_at", '-infinity'::timestamptz),"created_at","id") WHERE "${TABLE_NAME}"."status" = 'pending';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);
  });

  it('records the migration in the journal and snapshot chain', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(640);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0639_snapshot.json'), 'utf8')
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0640_snapshot.json'), 'utf8')
    ) as {
      id: string;
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: `coalesce("next_attempt_at", '-infinity'::timestamptz)`,
          asc: true,
          isExpression: true,
          nulls: 'last',
        },
        { expression: 'created_at', asc: true, isExpression: false, nulls: 'last' },
        { expression: 'id', asc: true, isExpression: false, nulls: 'last' },
      ],
      isUnique: false,
      where: `"${TABLE_NAME}"."status" = 'pending'`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const currentSnapshot = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '0640_snapshot.json'), 'utf8')
    ) as { id: string };
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument -- drizzle-kit API types
    const currentSchema = generateDrizzleJson(schema, currentSnapshot.id);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- drizzle-kit API types
    const statements = await generateMigration(currentSnapshot, currentSchema);
    expect(statements).toEqual([]);
  }, 30_000);
});
