/**
 * Guards the concurrent partial in-flight owner indexes added to
 * `cloud_agent_code_reviews` for review dispatch. Like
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

const MIGRATION_TAG = '0513_cloud_agent_code_reviews_in_flight_owner_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const ORG_INDEX_NAME = 'idx_cloud_agent_code_reviews_org_in_flight';
const USER_INDEX_NAME = 'idx_cloud_agent_code_reviews_user_in_flight';
const IN_FLIGHT_STATUSES = ['pending', 'queued', 'running'] as const;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.cloud_agent_code_reviews);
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

describe('cloud_agent_code_reviews in-flight owner indexes', () => {
  it('declares concurrent partial composite owner indexes in the schema', () => {
    const indexes = indexDefinitions();

    expect(indexes.get(ORG_INDEX_NAME)).toEqual({
      columns: ['owned_by_organization_id', 'status', 'created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`,
        params: [],
      },
    });
    expect(indexes.get(USER_INDEX_NAME)).toEqual({
      columns: ['owned_by_user_id', 'status', 'created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`,
        params: [],
      },
    });
  });

  it('keeps the existing cloud_agent_code_reviews indexes unchanged', () => {
    const indexes = indexDefinitions();

    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_org_id')).toEqual({
      columns: ['owned_by_organization_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_owned_by_user_id')).toEqual({
      columns: ['owned_by_user_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('idx_cloud_agent_code_reviews_status')).toEqual({
      columns: ['status'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(513);
    const latest = journal.entries.at(-1);
    expect(latest?.tag).toBe(MIGRATION_TAG);
    for (const prior of journal.entries.slice(0, -1)) {
      expect(latest?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0512_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0513_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);

    const indexes = snapshot.tables['public.cloud_agent_code_reviews']?.indexes;
    for (const [name, column] of [
      [ORG_INDEX_NAME, 'owned_by_organization_id'],
      [USER_INDEX_NAME, 'owned_by_user_id'],
    ] as const) {
      expect(indexes?.[name]).toEqual({
        name,
        columns: [column, 'status', 'created_at'].map(expression => ({
          expression,
          isExpression: false,
          asc: true,
          nulls: 'last',
        })),
        isUnique: false,
        where: `"cloud_agent_code_reviews"."${column}" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`,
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${ORG_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${ORG_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_organization_id","status","created_at") WHERE "cloud_agent_code_reviews"."owned_by_organization_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${USER_INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${USER_INDEX_NAME}" ON "cloud_agent_code_reviews" USING btree ("owned_by_user_id","status","created_at") WHERE "cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running');`,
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

  it('restricts per-owner dispatch scans to in-flight rows instead of terminal history', () => {
    // The partial index must exist concurrently with the exact in-flight
    // predicate; otherwise the dispatch scan falls back to terminal history.
    const userIndex = indexDefinitions().get(USER_INDEX_NAME);
    expect(userIndex?.columns).toEqual(['owned_by_user_id', 'status', 'created_at']);
    expect(userIndex?.concurrently).toBe(true);
    expect(userIndex?.where).toEqual({
      sql: `"cloud_agent_code_reviews"."owned_by_user_id" IS NOT NULL AND "cloud_agent_code_reviews"."status" IN ('pending', 'queued', 'running')`,
      params: [],
    });

    type Row = {
      id: number;
      owned_by_organization_id: string | null;
      owned_by_user_id: string | null;
      status: (typeof IN_FLIGHT_STATUSES)[number] | 'completed' | 'failed' | 'cancelled';
      created_at: number;
      updated_at: number;
      started_at: number | null;
    };

    const now = 1_000_000;
    const shared = { owned_by_organization_id: null, owned_by_user_id: 'user-1' };
    const rows: Row[] = [];
    // Large historical terminal history for the owner.
    for (let i = 0; i < 2_000; i++) {
      rows.push({
        ...shared,
        id: i,
        status: i % 2 === 0 ? 'completed' : 'failed',
        created_at: i,
        updated_at: i,
        started_at: i,
      });
    }
    // Two active rows and one stale queued reconsiderable row.
    rows.push({
      ...shared,
      id: 9001,
      status: 'running',
      created_at: now - 50,
      updated_at: now - 50,
      started_at: now - 50,
    });
    rows.push({
      ...shared,
      id: 9002,
      status: 'queued',
      created_at: now - 40,
      updated_at: now - 10,
      started_at: null,
    });
    rows.push({
      ...shared,
      id: 9003,
      status: 'pending',
      created_at: now - 5_000,
      updated_at: now - 5_000,
      started_at: null,
    });

    const isActive = (row: Row) =>
      (row.status === 'running' &&
        (row.started_at ?? row.updated_at ?? row.created_at) >= now - 90 * 60_000) ||
      (row.status === 'queued' && row.updated_at >= now - 5 * 60_000);
    const isReconsiderable = (row: Row) =>
      row.status === 'pending' || (row.status === 'queued' && row.updated_at < now - 5 * 60_000);

    // Baseline owner index: scan every row for the owner, then filter.
    const fullOwnerIndexScan = (predicate: (row: Row) => boolean) => {
      let inspected = 0;
      const matches: number[] = [];
      for (const row of rows) {
        inspected += 1;
        if (row.owned_by_user_id === 'user-1' && predicate(row)) matches.push(row.id);
      }
      return { inspected, matches };
    };
    // Partial in-flight index: only in-flight rows enter the index.
    const inFlightOwnerIndexScan = (predicate: (row: Row) => boolean) => {
      const inFlight = rows.filter(
        row =>
          row.owned_by_user_id !== null &&
          (IN_FLIGHT_STATUSES as readonly string[]).includes(row.status)
      );
      let inspected = 0;
      const matches: number[] = [];
      for (const row of inFlight) {
        inspected += 1;
        if (row.owned_by_user_id === 'user-1' && predicate(row)) matches.push(row.id);
      }
      return { inspected, matches };
    };

    const activeBaseline = fullOwnerIndexScan(isActive);
    const activeOptimized = inFlightOwnerIndexScan(isActive);
    const candidateBaseline = fullOwnerIndexScan(isReconsiderable);
    const candidateOptimized = inFlightOwnerIndexScan(isReconsiderable);

    // Semantics are preserved.
    expect(activeOptimized.matches.sort()).toEqual(activeBaseline.matches.sort());
    expect(candidateOptimized.matches.sort()).toEqual(candidateBaseline.matches.sort());
    expect(activeOptimized.matches).toEqual([9001, 9002]);
    expect(candidateOptimized.matches).toEqual([9003]);

    // Work count drops from full history to in-flight rows only.
    expect(activeBaseline.inspected).toBe(2_003);
    expect(activeOptimized.inspected).toBe(3);
    expect(candidateBaseline.inspected).toBe(2_003);
    expect(candidateOptimized.inspected).toBe(3);
  });
});
