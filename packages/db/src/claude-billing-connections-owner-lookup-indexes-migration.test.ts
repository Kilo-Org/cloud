/**
 * Guards the non-partial concurrent owner lookup indexes added to
 * `claude_billing_connections` for ungranted fallback queries. Like
 * `migration-journal.test.ts` this reads generated files, schema definitions,
 * and pure row-scan simulations only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0527_claude_billing_connections_owner_lookup_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const USER_ORG_INDEX_NAME = 'IDX_claude_billing_connections_kilo_user_org';
const ORG_USER_INDEX_NAME = 'IDX_claude_billing_connections_org_kilo_user';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.claude_billing_connections);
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

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

describe('claude_billing_connections owner lookup indexes', () => {
  it('declares non-partial concurrent composite owner lookup indexes in the schema', () => {
    const indexes = indexDefinitions();

    expect(indexes.get(USER_ORG_INDEX_NAME)).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get(ORG_USER_INDEX_NAME)).toEqual({
      columns: ['organization_id', 'kilo_user_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('keeps the existing claude_billing_connections constraints unchanged', () => {
    const config = getTableConfig(schema.claude_billing_connections);
    const indexes = indexDefinitions();

    expect(config.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_claude_billing_connections_user_profile_id',
    ]);
    expect(config.checks.map(constraint => constraint.name)).toEqual([
      'claude_billing_connections_status_check',
      'claude_billing_connections_owner_check',
    ]);
    expect(indexes.get('UQ_claude_billing_connections_personal')).toEqual({
      columns: ['kilo_user_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_org_member')).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });
    expect(indexes.get('UQ_claude_billing_connections_shared_services')).toEqual({
      columns: ['organization_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."organization_id" IS NOT NULL AND "claude_billing_connections"."kilo_user_id" IS NULL AND "claude_billing_connections"."status" <> 'removed'`,
        params: [],
      },
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(527);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0526_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0527_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.claude_billing_connections']?.indexes;
    for (const [name, columns] of [
      [USER_ORG_INDEX_NAME, ['kilo_user_id', 'organization_id']],
      [ORG_USER_INDEX_NAME, ['organization_id', 'kilo_user_id']],
    ] as const) {
      expect(indexes?.[name]).toEqual({
        name,
        columns: columns.map(expression => ({
          expression,
          isExpression: false,
          asc: true,
          nulls: 'last',
        })),
        isUnique: false,
        concurrently: true,
        method: 'btree',
        with: {},
      });
    }
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = readJournal();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_ORG_INDEX_NAME}" ON "claude_billing_connections" USING btree ("kilo_user_id","organization_id");`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_USER_INDEX_NAME}" ON "claude_billing_connections" USING btree ("organization_id","kilo_user_id");`,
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

  it('serves ungranted owner fallback lookups from index probes instead of sequential scans', () => {
    type Status = 'pending' | 'connected' | 'billing_unavailable' | 'removed';
    type Row = {
      id: number;
      kilo_user_id: string | null;
      organization_id: string | null;
      status: Status;
      created_at: number;
    };

    const targetUser = 'target-user';
    const targetOrg = 'target-org';
    const rows: Row[] = [];
    // Background rows exercise both owners across all statuses, including many
    // removed rows that the partial owner unique indexes do not cover.
    for (let i = 0; i < 2_000; i++) {
      rows.push({
        id: i,
        kilo_user_id: `other-user-${i}`,
        organization_id: i % 2 === 0 ? null : `other-org-${i}`,
        status: i % 3 === 0 ? 'removed' : 'connected',
        created_at: i,
      });
    }
    rows.push(
      {
        id: 3001,
        kilo_user_id: targetUser,
        organization_id: null,
        status: 'removed',
        created_at: 10,
      },
      {
        id: 3002,
        kilo_user_id: targetUser,
        organization_id: null,
        status: 'connected',
        created_at: 20,
      },
      {
        id: 3003,
        kilo_user_id: targetUser,
        organization_id: targetOrg,
        status: 'connected',
        created_at: 30,
      },
      {
        id: 3004,
        kilo_user_id: null,
        organization_id: targetOrg,
        status: 'removed',
        created_at: 40,
      },
      {
        id: 3005,
        kilo_user_id: null,
        organization_id: targetOrg,
        status: 'pending',
        created_at: 50,
      },
      {
        id: 3006,
        kilo_user_id: 'member-user',
        organization_id: targetOrg,
        status: 'connected',
        created_at: 60,
      }
    );

    // The fallback queries order removed rows last, then by created_at.
    const orderByRemovedLast = (left: Row, right: Row) =>
      Number(left.status === 'removed') - Number(right.status === 'removed') ||
      left.created_at - right.created_at;

    const sequentialScan = (predicate: (row: Row) => boolean) => {
      let inspected = 0;
      const matches: Row[] = [];
      for (const row of rows) {
        inspected += 1;
        if (predicate(row)) matches.push(row);
      }
      return { inspected, ids: matches.sort(orderByRemovedLast).map(row => row.id) };
    };

    const indexProbe = (
      indexName: string,
      keyMatches: (row: Row) => boolean,
      predicate: (row: Row) => boolean
    ) => {
      const index = indexDefinitions().get(indexName);
      // PostgreSQL cannot use a partial or missing index for a predicate that
      // does not imply its WHERE clause, so it falls back to a sequential scan.
      if (!index || index.where !== null) return sequentialScan(predicate);
      let inspected = 0;
      const matches: Row[] = [];
      for (const row of rows) {
        if (!keyMatches(row)) continue;
        inspected += 1;
        if (predicate(row)) matches.push(row);
      }
      return { inspected, ids: matches.sort(orderByRemovedLast).map(row => row.id) };
    };

    const personalPredicate = (row: Row) =>
      row.kilo_user_id === targetUser && row.organization_id === null;
    const organizationPredicate = (row: Row) =>
      row.organization_id === targetOrg && row.kilo_user_id === null;
    const userColumnPredicate = (row: Row) => row.kilo_user_id === targetUser;
    const organizationColumnPredicate = (row: Row) => row.organization_id === targetOrg;

    const personalBaseline = sequentialScan(personalPredicate);
    const personalOptimized = indexProbe(
      USER_ORG_INDEX_NAME,
      row => row.kilo_user_id === targetUser,
      personalPredicate
    );
    const organizationBaseline = sequentialScan(organizationPredicate);
    const organizationOptimized = indexProbe(
      ORG_USER_INDEX_NAME,
      row => row.organization_id === targetOrg,
      organizationPredicate
    );
    const userColumnBaseline = sequentialScan(userColumnPredicate);
    const userColumnOptimized = indexProbe(
      USER_ORG_INDEX_NAME,
      row => row.kilo_user_id === targetUser,
      userColumnPredicate
    );
    const organizationColumnBaseline = sequentialScan(organizationColumnPredicate);
    const organizationColumnOptimized = indexProbe(
      ORG_USER_INDEX_NAME,
      row => row.organization_id === targetOrg,
      organizationColumnPredicate
    );

    // Semantics are preserved, including removed rows the partial indexes omit.
    expect(personalOptimized.ids).toEqual(personalBaseline.ids);
    expect(personalOptimized.ids).toEqual([3002, 3001]);
    expect(organizationOptimized.ids).toEqual(organizationBaseline.ids);
    expect(organizationOptimized.ids).toEqual([3005, 3004]);
    expect(userColumnOptimized.ids).toEqual(userColumnBaseline.ids);
    expect(userColumnOptimized.ids).toEqual([3002, 3003, 3001]);
    expect(organizationColumnOptimized.ids).toEqual(organizationColumnBaseline.ids);
    expect(organizationColumnOptimized.ids).toEqual([3003, 3005, 3006, 3004]);

    // Work count drops from the full table to the matching index entries.
    expect(personalBaseline.inspected).toBe(2_006);
    expect(personalOptimized.inspected).toBe(3);
    expect(organizationBaseline.inspected).toBe(2_006);
    expect(organizationOptimized.inspected).toBe(4);
    expect(userColumnBaseline.inspected).toBe(2_006);
    expect(userColumnOptimized.inspected).toBe(3);
    expect(organizationColumnBaseline.inspected).toBe(2_006);
    expect(organizationColumnOptimized.inspected).toBe(4);
  });
});
