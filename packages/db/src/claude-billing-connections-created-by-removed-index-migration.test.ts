/**
 * Guards the partial concurrent index on `created_by` for removed
 * `claude_billing_connections` rows used by removed-profile cleanup queries.
 * Like `migration-journal.test.ts` this reads generated files, schema
 * definitions, and pure index-probe simulations only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0619_claude_billing_connections_created_by_removed_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_claude_billing_connections_created_by_removed';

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

describe('claude_billing_connections created_by removed index', () => {
  it('declares a non-unique concurrent partial btree index on created_by for removed rows', () => {
    const index = indexDefinitions().get(INDEX_NAME);

    expect(index).toEqual({
      columns: ['created_by'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"claude_billing_connections"."status" = 'removed'`,
        params: [],
      },
    });
  });

  it('keeps the existing claude_billing_connections constraints and indexes unchanged', () => {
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
    expect(indexes.get('IDX_claude_billing_connections_kilo_user_org')).toEqual({
      columns: ['kilo_user_id', 'organization_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
    expect(indexes.get('IDX_claude_billing_connections_org_kilo_user')).toEqual({
      columns: ['organization_id', 'kilo_user_id'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(619);
    for (const prior of journal.entries.slice(0, entry?.idx ?? 0)) {
      expect(entry?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0618_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0619_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.claude_billing_connections']?.indexes;
    expect(indexes?.[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: 'created_by',
          isExpression: false,
          asc: true,
          nulls: 'last',
        },
      ],
      isUnique: false,
      where: `"claude_billing_connections"."status" = 'removed'`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "claude_billing_connections" USING btree ("created_by") WHERE "claude_billing_connections"."status" = 'removed';`,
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
    expect(sql).not.toMatch(/IF NOT EXISTS\s+"IDX_/);
  });

  it('lets removed-by-creator cleanup probes use the partial index instead of a sequential scan', () => {
    type Status = 'pending' | 'connected' | 'billing_unavailable' | 'removed';
    type Row = {
      id: number;
      kilo_user_id: string | null;
      status: Status;
      created_by: string;
    };

    const targetUser = 'target-user';
    const rows: Row[] = [];
    for (let i = 0; i < 2_000; i++) {
      rows.push({
        id: i,
        kilo_user_id: `other-user-${i}`,
        status: i % 3 === 0 ? 'removed' : 'connected',
        created_by: `other-creator-${i}`,
      });
    }
    rows.push(
      {
        id: 3001,
        kilo_user_id: targetUser,
        status: 'connected',
        created_by: targetUser,
      },
      {
        id: 3002,
        kilo_user_id: 'other-user',
        status: 'removed',
        created_by: targetUser,
      },
      {
        id: 3003,
        kilo_user_id: targetUser,
        status: 'removed',
        created_by: 'other-creator',
      }
    );

    // Mirrors cleanupRemovedClaudeProfilesForUser / deleteUserClaudeProfiles:
    // OR branch matches rows with kilo_user_id = user OR (created_by = user AND status = 'removed').
    const predicate = (row: Row) =>
      row.kilo_user_id === targetUser ||
      (row.created_by === targetUser && row.status === 'removed');

    const sequential = () => {
      let inspected = 0;
      const matches: number[] = [];
      for (const row of rows) {
        inspected += 1;
        if (predicate(row)) matches.push(row.id);
      }
      return { inspected, ids: matches.sort((a, b) => a - b) };
    };

    const partialRemovedByCreatorIndex = indexDefinitions().get(INDEX_NAME);
    const bitmapOr = () => {
      let inspected = 0;
      const matched = new Set<number>();
      // Owner arm uses IDX_claude_billing_connections_kilo_user_org.
      for (const row of rows) {
        if (row.kilo_user_id !== targetUser) continue;
        inspected += 1;
        if (predicate(row)) matched.add(row.id);
      }
      // Removed-by-creator arm uses the partial index only if it covers
      // created_by and its WHERE clause is status = 'removed'.
      if (
        partialRemovedByCreatorIndex?.columns.includes('created_by') &&
        partialRemovedByCreatorIndex.where?.sql ===
          `"claude_billing_connections"."status" = 'removed'`
      ) {
        for (const row of rows) {
          if (row.status !== 'removed' || row.created_by !== targetUser) continue;
          inspected += 1;
          if (predicate(row)) matched.add(row.id);
        }
      } else {
        inspected += rows.length;
      }
      return { inspected, ids: [...matched].sort((a, b) => a - b) };
    };

    const baseline = sequential();
    const optimized = bitmapOr();

    expect(optimized.ids).toEqual(baseline.ids);
    expect(optimized.ids).toEqual([3001, 3002, 3003]);
    expect(baseline.inspected).toBe(2_003);
    expect(optimized.inspected).toBe(3);
  });
});
