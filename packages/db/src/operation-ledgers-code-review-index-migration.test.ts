/**
 * Guards the concurrent partial index on `operation_ledgers(operation_key)
 * WHERE domain = 'code_review'` used by code-review settlement and reaper
 * lookups. Like `migration-journal.test.ts` this reads generated files, schema
 * definitions, and source text only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const INDEX_NAME = 'IDX_operation_ledgers_code_review_operation_key';
const MIGRATION_TAG = '0488_operation_ledgers_code_review_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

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

function readWebSource(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '../../../apps/web/src/lib', relativePath), 'utf-8');
}

describe('operation_ledgers code_review operation_key partial index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    const index = indexes.get(INDEX_NAME);
    expect(index?.columns).toEqual(['operation_key']);
    expect(index?.unique).toBe(false);
    expect(index?.concurrently).toBe(true);
    expect(index?.where).toEqual({
      sql: `"operation_ledgers"."domain" = 'code_review'`,
      params: [],
    });
  });

  it('keeps the existing operation_ledgers indexes unchanged', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect(indexes.get('UQ_operation_ledgers_kilo_user_id_domain_operation_key')).toEqual({
      columns: ['kilo_user_id', 'domain', 'operation_key'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_operation_ledgers_status_expires_at')).toEqual({
      columns: ['status', 'expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_operation_ledgers_sandbox_v1_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'sandbox_v1'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_operation_ledgers_admin_renewal_batch')).toEqual({
      columns: ['intent', 'resource_key', 'status'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'admin_kiloclaw_stripe_renewals'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_operation_ledgers_provider_ref')).toEqual({
      columns: ['provider_ref'],
      unique: false,
      concurrently: undefined,
      where: {
        sql: `"operation_ledgers"."provider_ref" IS NOT NULL`,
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
    expect(entry.idx).toBe(488);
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
        path.join(
          migrationsDir,
          'meta',
          `${entry.idx.toString().padStart(4, '0')}_snapshot.json`
        ),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.operation_ledgers']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: 'operation_key',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: `"operation_ledgers"."domain" = 'code_review'`,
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

  it('breaks out a retry-safe concurrent index build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "operation_ledgers" USING btree ("operation_key") WHERE "operation_ledgers"."domain" = 'code_review';`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('matches the partial index predicate to the production query predicate', () => {
    const ledger = readWebSource('code-reviews/code-review-ledger.ts');
    expect(ledger).toContain("eq(operation_ledgers.domain, 'code_review')");
    expect(ledger).toContain('eq(operation_ledgers.operation_key, `review:${params.reviewId}`)');
  });

  it('uses the partial index instead of a full-table scan for the settlement lookup', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE operation_ledgers (
          id TEXT PRIMARY KEY,
          kilo_user_id TEXT NOT NULL,
          domain TEXT NOT NULL,
          operation_key TEXT NOT NULL
        );
        CREATE INDEX "${INDEX_NAME}" ON operation_ledgers (operation_key)
          WHERE domain = 'code_review';
      `);
      const insert = db.prepare(
        'INSERT INTO operation_ledgers (id, kilo_user_id, domain, operation_key) VALUES (?, ?, ?, ?)'
      );
      for (let i = 0; i < 500; i++) {
        insert.run(`sandbox-${i}`, `user-${i}`, 'sandbox_v1', `sandbox:${i}`);
      }
      insert.run('review-row', 'user-1', 'code_review', 'review:review-1');

      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT id FROM operation_ledgers
           WHERE domain = 'code_review' AND operation_key = ? LIMIT 1`
        )
        .all('review:review-1') as { detail: string }[];
      const details = plan.map(row => row.detail).join('\n');

      expect(details).toContain(INDEX_NAME);
      expect(details).toMatch(/SEARCH operation_ledgers USING (?:COVERING )?INDEX/);
      expect(details).not.toMatch(/\bSCAN operation_ledgers\b/);
    } finally {
      db.close();
    }
  });
});
