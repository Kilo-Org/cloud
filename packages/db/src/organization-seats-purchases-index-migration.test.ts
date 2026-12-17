/**
 * Guards the concurrent covering index for the correlated latest-purchase
 * status subquery on `organization_seats_purchases`:
 *
 *   SELECT subscription_status FROM organization_seats_purchases
 *   WHERE organization_id = <org> ORDER BY created_at DESC LIMIT 1
 *
 * PostgreSQL defaults `ORDER BY created_at DESC` to `NULLS FIRST`, so the index
 * must spell that out to match the query's pathkey and avoid a Sort node. The
 * trailing `subscription_status` key covers the projection because Drizzle
 * 0.45 does not support `INCLUDE`.
 *
 * Like `migration-journal.test.ts` this reads the generated files, schema
 * definitions, and compiled SQL only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import { latestBillingOrganizationSeatPurchaseStatus } from './organization-entitlement';
import * as schema from './schema';

const MIGRATION_TAG = '0486_organization_seats_purchases_latest_status_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_organization_seats_org_created_status';

function indexDefinitions() {
  const config = getTableConfig(schema.organization_seats_purchases);
  return new Map(
    config.indexes.map(index => {
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const indexed = column as {
              name?: string;
              indexConfig?: { order?: string; nulls?: string };
            };
            return {
              name: indexed.name,
              order: indexed.indexConfig?.order,
              nulls: indexed.indexConfig?.nulls,
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

describe('organization_seats_purchases latest status covering index', () => {
  it('declares a concurrent non-unique covering index in query key order', () => {
    const index = indexDefinitions().get(INDEX_NAME);

    expect(index).toEqual({
      columns: [
        { name: 'organization_id', order: 'asc', nulls: 'last' },
        { name: 'created_at', order: 'desc', nulls: 'first' },
        { name: 'subscription_status', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
    });
  });

  it('keeps the existing indexes and unique constraints unchanged', () => {
    const indexes = indexDefinitions();
    for (const name of [
      'IDX_organization_seats_org_id',
      'IDX_organization_seats_expires_at',
      'IDX_organization_seats_created_at',
      'IDX_organization_seats_updated_at',
      'IDX_organization_seats_starts_at',
      INDEX_NAME,
    ]) {
      expect(indexes.has(name)).toBe(true);
    }

    const config = getTableConfig(schema.organization_seats_purchases);
    expect(config.uniqueConstraints.map(constraint => constraint.name)).toContain(
      'UQ_organization_seats_idempotency_key'
    );
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as {
      entries: { idx: number; tag: string; when: number }[];
    };
    const entryIndex = journal.entries.findIndex(candidate => candidate.tag === MIGRATION_TAG);
    const entry = journal.entries[entryIndex];
    if (!entry) throw new Error(`${MIGRATION_TAG} missing from journal`);
    for (const previous of journal.entries.slice(0, entryIndex)) {
      expect(entry.when).toBeGreaterThan(previous.when);
    }

    const entrySnapshotPath = path.join(
      migrationsDir,
      'meta',
      `${entry.idx.toString().padStart(4, '0')}_snapshot.json`
    );
    const entrySnapshot = JSON.parse(fs.readFileSync(entrySnapshotPath, 'utf-8')) as {
      tables: Record<
        string,
        {
          indexes?: Record<
            string,
            { columns: { expression: string; asc: boolean; nulls: string }[] }
          >;
        }
      >;
    };
    const snapshotIndex =
      entrySnapshot.tables['public.organization_seats_purchases']?.indexes?.[INDEX_NAME];
    expect(
      snapshotIndex?.columns.map(column => [column.expression, column.asc, column.nulls])
    ).toEqual([
      ['organization_id', true, 'last'],
      ['created_at', false, 'first'],
      ['subscription_status', true, 'last'],
    ]);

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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "organization_seats_purchases" USING btree ("organization_id","created_at" DESC NULLS FIRST,"subscription_status");`,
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

  it('aligns with the compiled latest purchase status subquery', () => {
    const dialect = new PgDialect();
    const query = dialect.sqlToQuery(latestBillingOrganizationSeatPurchaseStatus());
    expect(query.params).toEqual([]);
    expect(query.sql).toBe(
      [
        '(',
        '    select "organization_seats_purchases"."subscription_status"',
        '    from "organization_seats_purchases"',
        '    where "organization_seats_purchases"."organization_id" = "billing_organization"."id"',
        '    order by "organization_seats_purchases"."created_at" desc',
        '    limit 1',
        '  )',
      ].join('\n')
    );
  });
});
