/**
 * Guards the concurrent partial and lookup indexes for the spend-alert tables.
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

const MIGRATION_TAG = '0512_spend_alert_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

type WhereQuery = { sql: string; params: unknown[] };

type IndexDefinition = {
  columns: string[];
  unique: boolean;
  concurrently: boolean | undefined;
  where: WhereQuery | null;
};

function indexDefinitions(table: PgTable): Map<string | undefined, IndexDefinition> {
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

function readWebLib(relativePath: string): string {
  return fs.readFileSync(
    path.resolve(__dirname, '../../../apps/web/src/lib', relativePath),
    'utf-8'
  );
}

describe('spend alert indexes migration', () => {
  it('declares the five concurrent partial and lookup indexes on the schema', () => {
    const settings = indexDefinitions(schema.spend_alert_settings);
    const state = indexDefinitions(schema.spend_alert_rule_state);
    const deliveries = indexDefinitions(schema.spend_alert_deliveries);

    expect(settings.get('IDX_spend_alert_settings_kilo_user_id')).toEqual({
      columns: ['kilo_user_id'],
      unique: false,
      concurrently: true,
      where: { sql: '"spend_alert_settings"."kilo_user_id" IS NOT NULL', params: [] },
    });

    expect(state.get('IDX_spend_alert_rule_state_firing')).toEqual({
      columns: ['rule_id'],
      unique: false,
      concurrently: true,
      where: { sql: '"spend_alert_rule_state"."firing" = true', params: [] },
    });

    expect(deliveries.get('IDX_spend_alert_deliveries_pending')).toEqual({
      columns: ['status', 'next_attempt_at', 'attempt_count', 'id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(deliveries.get('IDX_spend_alert_deliveries_pending_due')).toEqual({
      columns: ['next_attempt_at', 'attempt_count', 'id'],
      unique: false,
      concurrently: true,
      where: { sql: `"spend_alert_deliveries"."status" = 'pending'`, params: [] },
    });

    expect(deliveries.get('IDX_spend_alert_deliveries_rule_id')).toEqual({
      columns: ['rule_id'],
      unique: false,
      concurrently: true,
      where: { sql: '"spend_alert_deliveries"."rule_id" IS NOT NULL', params: [] },
    });

    expect(deliveries.get('IDX_spend_alert_deliveries_scope_key')).toEqual({
      columns: ['scope_key'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('links the 0512 snapshot and journal entry to their predecessors', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const metaDir = path.join(migrationsDir, 'meta');
    const journal = JSON.parse(fs.readFileSync(path.join(metaDir, '_journal.json'), 'utf-8')) as {
      entries: { idx: number; when: number; tag: string }[];
    };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(512);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(metaDir, `${previous.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as { id: string };
    const currentSnapshot = JSON.parse(
      fs.readFileSync(
        path.join(metaDir, `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      id: string;
      prevId: string;
      tables: Record<
        string,
        {
          indexes: Record<
            string,
            { columns: { expression: string }[]; where?: string; concurrently: boolean }
          >;
        }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.id).not.toBe(previousSnapshot.id);

    const pending =
      currentSnapshot.tables['public.spend_alert_deliveries']?.indexes
        .IDX_spend_alert_deliveries_pending_due;
    expect(pending?.columns.map(column => column.expression)).toEqual([
      'next_attempt_at',
      'attempt_count',
      'id',
    ]);
    expect(pending?.where).toBe(`"spend_alert_deliveries"."status" = 'pending'`);
    expect(pending?.concurrently).toBe(true);
    expect(
      currentSnapshot.tables['public.spend_alert_rule_state']?.indexes
        .IDX_spend_alert_rule_state_firing
    ).toMatchObject({
      where: '"spend_alert_rule_state"."firing" = true',
      concurrently: true,
    });
    expect(
      currentSnapshot.tables['public.spend_alert_settings']?.indexes
        .IDX_spend_alert_settings_kilo_user_id
    ).toMatchObject({
      where: '"spend_alert_settings"."kilo_user_id" IS NOT NULL',
      concurrently: true,
    });
    expect(
      currentSnapshot.tables['public.spend_alert_deliveries']?.indexes
        .IDX_spend_alert_deliveries_rule_id
    ).toMatchObject({
      where: '"spend_alert_deliveries"."rule_id" IS NOT NULL',
      concurrently: true,
    });
    expect(
      currentSnapshot.tables['public.spend_alert_deliveries']?.indexes
        .IDX_spend_alert_deliveries_scope_key
    ).toMatchObject({ concurrently: true });
    expect(
      currentSnapshot.tables['public.spend_alert_deliveries']?.indexes
        .IDX_spend_alert_deliveries_scope_key?.where
    ).toBeUndefined();
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    expect(latest.tag).toBe(MIGRATION_TAG);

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
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_settings_kilo_user_id";',
      'CREATE INDEX CONCURRENTLY "IDX_spend_alert_settings_kilo_user_id" ON "spend_alert_settings" USING btree ("kilo_user_id") WHERE "spend_alert_settings"."kilo_user_id" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_rule_state_firing";',
      'CREATE INDEX CONCURRENTLY "IDX_spend_alert_rule_state_firing" ON "spend_alert_rule_state" USING btree ("rule_id") WHERE "spend_alert_rule_state"."firing" = true;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_deliveries_pending_due";',
      'CREATE INDEX CONCURRENTLY "IDX_spend_alert_deliveries_pending_due" ON "spend_alert_deliveries" USING btree ("next_attempt_at","attempt_count","id") WHERE "spend_alert_deliveries"."status" = \'pending\';',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_deliveries_rule_id";',
      'CREATE INDEX CONCURRENTLY "IDX_spend_alert_deliveries_rule_id" ON "spend_alert_deliveries" USING btree ("rule_id") WHERE "spend_alert_deliveries"."rule_id" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_spend_alert_deliveries_scope_key";',
      'CREATE INDEX CONCURRENTLY "IDX_spend_alert_deliveries_scope_key" ON "spend_alert_deliveries" USING btree ("scope_key");',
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

  it('aligns the index predicates with the sweep, delivery, and user-deletion queries', () => {
    const sweep = readWebLib('spend-alerts/sweep.ts');
    const delivery = readWebLib('spend-alerts/delivery.ts');
    const user = readWebLib('user/index.ts');

    expect(sweep).toContain('eq(spend_alert_rule_state.firing, true)');
    expect(sweep).toContain('gt(spend_alert_rule_state.rule_id, after)');
    expect(sweep).toContain('orderBy(spend_alert_rule_state.rule_id)');

    expect(delivery).toContain("WHERE delivery.status = 'pending'");
    expect(delivery).toContain(
      'ORDER BY delivery.next_attempt_at, delivery.attempt_count, delivery.id'
    );

    expect(user).toContain(
      'await tx.delete(spend_alert_settings).where(eq(spend_alert_settings.kilo_user_id, userId))'
    );
    expect(user).toContain(
      '.where(eq(spend_alert_deliveries.scope_key, personalSpendAlertScopeKey))'
    );
  });

  it('bounds deterministic structural scan work for sweeps, claims, and deletions', () => {
    const settings = indexDefinitions(schema.spend_alert_settings);
    const state = indexDefinitions(schema.spend_alert_rule_state);
    const deliveries = indexDefinitions(schema.spend_alert_deliveries);

    const totalRows = 100_000;
    const firingRows = 500;
    const pendingRows = 1_000;
    const matchingUserSettings = 2;
    const matchingUserDeliveries = 3;
    const matchingRuleDeliveries = 40;

    const tableRows = () => totalRows;
    const scanWork = (
      index: IndexDefinition | undefined,
      predicate: string,
      matchingRows: number
    ): number => {
      const covered =
        index?.concurrently === true && index.where !== null && index.where.sql === predicate;
      // A matching partial index visits only matching entries; otherwise the
      // planner scans the full table and filters.
      return covered ? matchingRows : tableRows() + matchingRows;
    };

    const firingWork = scanWork(
      state.get('IDX_spend_alert_rule_state_firing'),
      '"spend_alert_rule_state"."firing" = true',
      firingRows
    );
    const pendingWork = scanWork(
      deliveries.get('IDX_spend_alert_deliveries_pending_due'),
      `"spend_alert_deliveries"."status" = 'pending'`,
      pendingRows
    );
    const settingsDeleteWork = scanWork(
      settings.get('IDX_spend_alert_settings_kilo_user_id'),
      '"spend_alert_settings"."kilo_user_id" IS NOT NULL',
      matchingUserSettings
    );
    const ruleCascadeWork = scanWork(
      deliveries.get('IDX_spend_alert_deliveries_rule_id'),
      '"spend_alert_deliveries"."rule_id" IS NOT NULL',
      matchingRuleDeliveries
    );

    // The scope_key index is a full (non-partial) index; model its lookup as
    // matching rows rather than a heap scan.
    expect(deliveries.get('IDX_spend_alert_deliveries_scope_key')).toEqual({
      columns: ['scope_key'],
      unique: false,
      concurrently: true,
      where: null,
    });
    const scopeKeyIndexed =
      deliveries.get('IDX_spend_alert_deliveries_scope_key')?.columns[0] === 'scope_key';
    const scopeLookupWork = scopeKeyIndexed
      ? matchingUserDeliveries
      : tableRows() + matchingUserDeliveries;

    expect(firingWork).toBe(firingRows);
    expect(firingWork).toBeLessThan(tableRows());
    expect(pendingWork).toBe(pendingRows);
    expect(pendingWork).toBeLessThan(tableRows());
    expect(settingsDeleteWork).toBe(matchingUserSettings);
    expect(settingsDeleteWork).toBeLessThan(tableRows());
    expect(ruleCascadeWork).toBe(matchingRuleDeliveries);
    expect(ruleCascadeWork).toBeLessThan(tableRows());
    expect(scopeLookupWork).toBe(matchingUserDeliveries);
    expect(scopeLookupWork).toBeLessThan(tableRows());
  });
});
