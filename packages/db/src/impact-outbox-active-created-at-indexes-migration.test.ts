/**
 * Guards the concurrent partial indexes on the two Impact outbox tables:
 * - `IDX_impact_advocate_reward_redemptions_active_created_at_id` on
 *   `impact_advocate_reward_redemptions (created_at, id)`
 *   `WHERE "impact_advocate_reward_redemptions"."state" IN ('queued', 'retrying')`
 * - `IDX_impact_conversion_reports_active_created_at_id` on
 *   `impact_conversion_reports (created_at, id)`
 *   `WHERE "impact_conversion_reports"."state" IN ('queued', 'retrying')`
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0585_impact_outbox_active_created_at_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const REDEMPTIONS_TABLE = 'impact_advocate_reward_redemptions';
const REPORTS_TABLE = 'impact_conversion_reports';

const REDEMPTIONS_INDEX = 'IDX_impact_advocate_reward_redemptions_active_created_at_id';
const REPORTS_INDEX = 'IDX_impact_conversion_reports_active_created_at_id';

const REDEMPTIONS_PREDICATE = `"impact_advocate_reward_redemptions"."state" IN ('queued', 'retrying')`;
const REPORTS_PREDICATE = `"impact_conversion_reports"."state" IN ('queued', 'retrying')`;

type DeclaredIndex = {
  columns: string[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: { sql: string; params: unknown[] } | null;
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
          where: where ? (dialect.sqlToQuery(where) as { sql: string; params: unknown[] }) : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type OutboxRow = {
  created_at: string;
  id: string;
  state: 'queued' | 'retrying' | 'succeeded' | 'failed';
};

/**
 * Deterministic structural work model for the recurring claim sweep. With the
 * matching partial (created_at, id) index the sweep visits only active rows in
 * index order; without it Postgres scans and sorts every row in the table.
 */
function claimWork(
  indexes: Map<string, DeclaredIndex>,
  indexName: string,
  predicate: string,
  rows: OutboxRow[]
): { scanned: number; active: number; orderedByCreatedAtAndId: boolean } {
  const index = indexes.get(indexName);
  const indexed =
    index?.concurrently === true &&
    index.where?.sql === predicate &&
    index.columns.join(',') === 'created_at,id';
  const activeRows = rows.filter(row => row.state === 'queued' || row.state === 'retrying');
  return {
    scanned: indexed ? activeRows.length : rows.length,
    active: activeRows.length,
    orderedByCreatedAtAndId: indexed,
  };
}

describe('impact outbox active created_at partial indexes', () => {
  it('declares both partial indexes as concurrent on the expected columns', () => {
    const redemptionIndexes = indexDefinitions(schema.impact_advocate_reward_redemptions);
    const reportIndexes = indexDefinitions(schema.impact_conversion_reports);

    expect(redemptionIndexes.get(REDEMPTIONS_INDEX)).toEqual({
      columns: ['created_at', 'id'],
      unique: false,
      concurrently: true,
      where: { sql: REDEMPTIONS_PREDICATE, params: [] },
    });
    expect(reportIndexes.get(REPORTS_INDEX)).toEqual({
      columns: ['created_at', 'id'],
      unique: false,
      concurrently: true,
      where: { sql: REPORTS_PREDICATE, params: [] },
    });
  });

  it('keeps existing impact outbox indexes, columns, and constraints unchanged', () => {
    const redemptionIndexes = indexDefinitions(schema.impact_advocate_reward_redemptions);
    expect([...redemptionIndexes.keys()]).toEqual([
      'IDX_impact_advocate_reward_redemptions_beneficiary_user_id',
      'IDX_impact_advocate_reward_redemptions_state',
      REDEMPTIONS_INDEX,
    ]);
    expect(redemptionIndexes.get('IDX_impact_advocate_reward_redemptions_state')).toEqual({
      columns: ['state'],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const reportIndexes = indexDefinitions(schema.impact_conversion_reports);
    expect([...reportIndexes.keys()]).toEqual([
      'IDX_impact_conversion_reports_conversion_id',
      'IDX_impact_conversion_reports_state',
      REPORTS_INDEX,
    ]);
    expect(reportIndexes.get('IDX_impact_conversion_reports_state')).toEqual({
      columns: ['state'],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const redemptionConfig = getTableConfig(schema.impact_advocate_reward_redemptions);
    expect(redemptionConfig.columns.map(column => column.name)).toEqual([
      'id',
      'reward_id',
      'dedupe_key',
      'beneficiary_user_id',
      'state',
      'impact_reward_id',
      'request_payload',
      'lookup_response_payload',
      'redeem_response_payload',
      'response_status_code',
      'attempt_count',
      'next_retry_at',
      'redeemed_at',
      'created_at',
      'updated_at',
    ]);
    const reportConfig = getTableConfig(schema.impact_conversion_reports);
    expect(reportConfig.columns.map(column => column.name)).toEqual([
      'id',
      'conversion_id',
      'dedupe_key',
      'action_tracker_id',
      'order_id',
      'state',
      'request_payload',
      'response_payload',
      'response_status_code',
      'attempt_count',
      'next_retry_at',
      'delivered_at',
      'created_at',
      'updated_at',
    ]);
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(585);
    expect(entry.when).toBeGreaterThan(previous.when);
    expect(previous.tag).toBe('0584_cli_sessions_fork_and_org_cloud_agent_indexes');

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
      tables: Record<
        string,
        { indexes: Record<string, { where?: string; concurrently?: boolean }> }
      >;
    };

    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const redemptionIndexes = currentSnapshot.tables[`public.${REDEMPTIONS_TABLE}`]?.indexes ?? {};
    const reportIndexes = currentSnapshot.tables[`public.${REPORTS_TABLE}`]?.indexes ?? {};
    expect(redemptionIndexes[REDEMPTIONS_INDEX]?.concurrently).toBe(true);
    expect(redemptionIndexes[REDEMPTIONS_INDEX]?.where).toBe(REDEMPTIONS_PREDICATE);
    expect(reportIndexes[REPORTS_INDEX]?.concurrently).toBe(true);
    expect(reportIndexes[REPORTS_INDEX]?.where).toBe(REPORTS_PREDICATE);
    expect(redemptionIndexes['IDX_impact_advocate_reward_redemptions_state']).toBeDefined();
    expect(reportIndexes['IDX_impact_conversion_reports_state']).toBeDefined();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${REDEMPTIONS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${REDEMPTIONS_INDEX}" ON "${REDEMPTIONS_TABLE}" USING btree ("created_at","id") WHERE ${REDEMPTIONS_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${REPORTS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${REPORTS_INDEX}" ON "${REPORTS_TABLE}" USING btree ("created_at","id") WHERE ${REPORTS_PREDICATE};`,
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

  it('claims active outbox rows without scanning terminal rows', () => {
    const rows: OutboxRow[] = [
      ...Array.from({ length: 50_000 }, (_, index) => ({
        created_at: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        state: 'succeeded' as const,
      })),
      {
        created_at: '2026-02-01T00:00:00.000Z',
        id: '00000000-0000-4000-8000-000000000101',
        state: 'queued',
      },
      {
        created_at: '2026-02-01T00:00:01.000Z',
        id: '00000000-0000-4000-8000-000000000102',
        state: 'retrying',
      },
    ];

    const redemptionIndexes = indexDefinitions(schema.impact_advocate_reward_redemptions);
    const reportIndexes = indexDefinitions(schema.impact_conversion_reports);
    const indexedRedemptions = claimWork(
      redemptionIndexes,
      REDEMPTIONS_INDEX,
      REDEMPTIONS_PREDICATE,
      rows
    );
    const unindexedRedemptions = claimWork(
      new Map(),
      REDEMPTIONS_INDEX,
      REDEMPTIONS_PREDICATE,
      rows
    );
    const indexedReports = claimWork(reportIndexes, REPORTS_INDEX, REPORTS_PREDICATE, rows);
    const unindexedReports = claimWork(new Map(), REPORTS_INDEX, REPORTS_PREDICATE, rows);

    expect(indexedRedemptions).toEqual({
      scanned: 2,
      active: 2,
      orderedByCreatedAtAndId: true,
    });
    expect(indexedReports).toEqual({
      scanned: 2,
      active: 2,
      orderedByCreatedAtAndId: true,
    });
    expect(unindexedRedemptions).toEqual({
      scanned: rows.length,
      active: 2,
      orderedByCreatedAtAndId: false,
    });
    expect(unindexedReports).toEqual({
      scanned: rows.length,
      active: 2,
      orderedByCreatedAtAndId: false,
    });
    expect(indexedRedemptions.scanned).toBeLessThan(unindexedRedemptions.scanned / 1000);
    expect(indexedReports.scanned).toBeLessThan(unindexedReports.scanned / 1000);
  });
});
