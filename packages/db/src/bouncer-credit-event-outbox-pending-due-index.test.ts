/**
 * Guards the concurrent partial pending-due index on `bouncer_credit_event_outbox`
 * and the matching due-claim ordering in `claimDueBouncerCreditEvents`. Reads the
 * generated migration files and compiles the Drizzle query, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';
import {
  claimDueBouncerCreditEvents,
  type BouncerCreditEventOutboxDatabase,
} from './bouncer-credit-event-outbox';
import * as schema from './schema';

const MIGRATION_TAG = '0655_bouncer_credit_event_outbox_pending_due_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_bouncer_credit_event_outbox_pending_due';
const PREVIOUS_TAG = '0654_harden_public_schema_default_and_post_0549_privileges';

describe('bouncer_credit_event_outbox pending-due index', () => {
  it('declares the partial pending-due expression index as concurrent', () => {
    const config = getTableConfig(schema.bouncer_credit_event_outbox);
    const dialect = new PgDialect();
    const index = config.indexes.find(candidate => candidate.config.name === INDEX_NAME);
    expect(index).toBeDefined();
    if (!index) throw new Error('missing pending-due index');

    const columns = index.config.columns.map(column => {
      const name = (column as { name?: unknown }).name;
      return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
    });
    expect(columns).toEqual([
      `coalesce("bouncer_credit_event_outbox"."next_attempt_at", '-infinity'::timestamptz)`,
      'created_at',
      'id',
    ]);
    expect(index.config.unique).toBe(false);
    expect(index.config.concurrently).toBe(true);
    expect(index.config.where).toBeDefined();
    if (!index.config.where) throw new Error('missing pending-due predicate');
    expect(dialect.sqlToQuery(index.config.where).sql).toBe(
      `"bouncer_credit_event_outbox"."status" = 'pending'`
    );
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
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
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/IF NOT EXISTS/);
  });

  it('links the migration snapshot to the previous migration and keeps the prior indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_TAG);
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
    const indexes = Object.keys(
      currentSnapshot.tables['public.bouncer_credit_event_outbox']?.indexes ?? {}
    );
    expect(indexes).toContain(INDEX_NAME);
    expect(indexes).toContain('IDX_bouncer_credit_event_outbox_pending_claim');
  });

  it('claims due pending rows in pending-due index order without an extra sort', async () => {
    const dialect = new PgDialect();
    const limit = 10;
    let whereSql = '';
    let whereParams: unknown[] = [];
    const fakeDb = {
      update: () => ({
        set: () => ({
          where: (condition: SQL) => {
            const compiled = dialect.sqlToQuery(condition);
            whereSql = compiled.sql;
            whereParams = compiled.params;
            return { returning: () => Promise.resolve([]) };
          },
        }),
      }),
    } as unknown as BouncerCreditEventOutboxDatabase;

    await claimDueBouncerCreditEvents(fakeDb, limit);

    const normalized = whereSql.replace(/\s+/g, ' ').trim().toLowerCase();
    expect(normalized).toContain(`"bouncer_credit_event_outbox"."status" = 'pending'`);
    expect(normalized).toContain(
      `coalesce("bouncer_credit_event_outbox"."next_attempt_at", '-infinity'::timestamptz) <= now()`
    );
    expect(normalized).toContain(
      `order by coalesce("bouncer_credit_event_outbox"."next_attempt_at", '-infinity'::timestamptz) asc, "bouncer_credit_event_outbox"."created_at" asc, "bouncer_credit_event_outbox"."id" asc`
    );
    expect(normalized).toContain('limit $1');
    expect(normalized).toContain('for update skip locked');
    expect(whereParams).toEqual([limit]);
  });
});
