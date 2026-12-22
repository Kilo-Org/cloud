/**
 * Guards the concurrent partial covering index on public.operation_ledgers that
 * serves hosted-delete replay: `IDX_operation_ledgers_hosted_delete_due` on
 * `(lease_expires_at, kilo_user_id, operation_key)` filtered to
 * `domain = 'session' AND intent = 'delete_hosted_session' AND
 * status IN ('admitted', 'reconcile_pending')`.
 * Reads generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0544_operation_ledgers_hosted_delete_due_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_operation_ledgers_hosted_delete_due';
const INDEX_PREDICATE = `"operation_ledgers"."domain" = 'session' AND "operation_ledgers"."intent" = 'delete_hosted_session' AND "operation_ledgers"."status" IN ('admitted', 'reconcile_pending')`;
const EXPECTED_COLUMNS = ['lease_expires_at', 'kilo_user_id', 'operation_key'];

type WhereQuery = { sql: string; params: unknown[] };
type DeclaredIndex = {
  columns: string[];
  unique: boolean;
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

type LedgerRow = {
  domain: string;
  intent: string;
  status: string;
  lease_expires_at: string;
  kilo_user_id: string;
  operation_key: string;
};

function isDueHostedDelete(row: LedgerRow): boolean {
  return (
    row.domain === 'session' &&
    row.intent === 'delete_hosted_session' &&
    (row.status === 'admitted' || row.status === 'reconcile_pending')
  );
}

/**
 * Deterministic structural work model. Hosted-delete replay scans due rows in
 * lease_expires_at order and projects only kilo_user_id and operation_key. With
 * the partial covering index only due hosted-delete rows are candidates and the
 * scan is index-only and ordered; without it every ledger row is visited,
 * fetched from the heap, and sorted.
 */
function replayWork(indexes: Map<string, DeclaredIndex>, rows: LedgerRow[]): number {
  const index = indexes.get(INDEX_NAME);
  const hasCoveringIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === INDEX_PREDICATE &&
    index.columns.length === EXPECTED_COLUMNS.length &&
    index.columns.every((column, position) => column === EXPECTED_COLUMNS[position]);
  const visited = hasCoveringIndex ? rows.filter(isDueHostedDelete).length : rows.length;
  // Heap fetch and sort add work when the covering ordered index is absent.
  return hasCoveringIndex ? visited : visited * 3;
}

describe('operation_ledgers hosted_delete_due partial covering index', () => {
  it('declares the partial covering index as concurrent', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: EXPECTED_COLUMNS,
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps every existing operation_ledgers index unchanged', () => {
    const indexes = indexDefinitions(schema.operation_ledgers);
    expect(indexes.get('UQ_operation_ledgers_kilo_user_id_domain_operation_key')).toMatchObject({
      columns: ['kilo_user_id', 'domain', 'operation_key'],
      unique: true,
    });
    expect(indexes.get('IDX_operation_ledgers_status_expires_at')).toMatchObject({
      columns: ['status', 'expires_at'],
      unique: false,
    });
    expect(indexes.get('IDX_operation_ledgers_sandbox_v1_expires_at')).toMatchObject({
      columns: ['expires_at'],
      concurrently: true,
      where: { sql: `"operation_ledgers"."domain" = 'sandbox_v1'`, params: [] },
    });
    expect(indexes.get('IDX_operation_ledgers_admin_renewal_batch')).toMatchObject({
      columns: ['intent', 'resource_key', 'status'],
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'admin_kiloclaw_stripe_renewals'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_operation_ledgers_provider_ref')).toMatchObject({
      columns: ['provider_ref'],
      where: { sql: `"operation_ledgers"."provider_ref" IS NOT NULL`, params: [] },
    });
    expect(indexes.get('IDX_operation_ledgers_code_review_operation_key')).toMatchObject({
      columns: ['operation_key'],
      concurrently: true,
      where: { sql: `"operation_ledgers"."domain" = 'code_review'`, params: [] },
    });
    expect(indexes.get('IDX_operation_ledgers_create_cloud_session_id')).toEqual({
      columns: ['kilo_user_id', `("operation_ledgers"."canonical_result"->>'cloudAgentSessionId')`],
      unique: false,
      concurrently: true,
      where: {
        sql: `"operation_ledgers"."domain" = 'session' AND "operation_ledgers"."intent" = 'create_cloud' AND "operation_ledgers"."canonical_result"->>'cloudAgentSessionId' IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.size).toBe(8);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(544);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0543_web_session_signout_attempts_created_at_index');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const readSnapshot = (idx: number) =>
      JSON.parse(
        fs.readFileSync(
          path.join(migrationsDir, 'meta', `${idx.toString().padStart(4, '0')}_snapshot.json`),
          'utf-8'
        )
      ) as {
        id: string;
        prevId: string;
        tables: Record<string, { indexes: Record<string, unknown> }>;
      };
    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.operation_ledgers']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        { expression: 'lease_expires_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'kilo_user_id', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'operation_key', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: INDEX_PREDICATE,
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
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "operation_ledgers" USING btree ("lease_expires_at","kilo_user_id","operation_key") WHERE ${INDEX_PREDICATE};`,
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

  it('scans only due hosted-delete rows with the partial covering index', () => {
    const otherRows: LedgerRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      domain: index % 2 === 0 ? 'sandbox_v1' : 'code_review',
      intent: index % 2 === 0 ? 'delete_hosted_session' : 'settle_review',
      status: index % 2 === 0 ? 'admitted' : 'reconcile_pending',
      lease_expires_at: '2026-12-20T00:00:00Z',
      kilo_user_id: `user-${index}`,
      operation_key: `other:${index}`,
    }));
    const nonDueSessionRows: LedgerRow[] = [
      {
        domain: 'session',
        intent: 'delete_hosted_session',
        status: 'settled',
        lease_expires_at: '2026-12-20T00:00:00Z',
        kilo_user_id: 'user-a',
        operation_key: 'settled:1',
      },
      {
        domain: 'session',
        intent: 'other_intent',
        status: 'admitted',
        lease_expires_at: '2026-12-20T00:00:00Z',
        kilo_user_id: 'user-b',
        operation_key: 'other:2',
      },
    ];
    const dueRows: LedgerRow[] = [
      {
        domain: 'session',
        intent: 'delete_hosted_session',
        status: 'admitted',
        lease_expires_at: '2026-12-19T00:00:00Z',
        kilo_user_id: 'user-c',
        operation_key: 'delete_hosted:session-1',
      },
      {
        domain: 'session',
        intent: 'delete_hosted_session',
        status: 'reconcile_pending',
        lease_expires_at: '2026-12-19T01:00:00Z',
        kilo_user_id: 'user-d',
        operation_key: 'delete_hosted:session-2',
      },
    ];
    const rows = [...otherRows, ...nonDueSessionRows, ...dueRows];

    const indexes = indexDefinitions(schema.operation_ledgers);
    const indexed = replayWork(indexes, rows);
    const unindexed = replayWork(new Map(), rows);

    expect(indexed).toBe(2);
    expect(unindexed).toBe(rows.length * 3);
    expect(indexed).toBeLessThan(unindexed / 1000);

    expect(replayWork(indexes, otherRows)).toBe(0);
    expect(replayWork(indexes, nonDueSessionRows)).toBe(0);
  });
});
