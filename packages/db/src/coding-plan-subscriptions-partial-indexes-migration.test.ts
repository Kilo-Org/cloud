/**
 * Guards the concurrent partial indexes for coding plan subscription FK
 * deletes and hourly billing sweeps:
 * - `IDX_coding_plan_sub_installed_byok_key_id`
 * - `IDX_coding_plan_sub_due_renewal`
 * - `IDX_coding_plan_sub_cancel_period_end`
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

const MIGRATION_TAG = '0497_coding_plan_subscriptions_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_MIGRATION_TAG = '0496_kilocode_users_user_numeric_id_covering_index';
const INDEX_NAMES = [
  'IDX_coding_plan_sub_installed_byok_key_id',
  'IDX_coding_plan_sub_due_renewal',
  'IDX_coding_plan_sub_cancel_period_end',
] as const;
const DUE_RENEWAL_WHERE = `"coding_plan_subscriptions"."status" IN ('active', 'past_due') AND "coding_plan_subscriptions"."cancel_at_period_end" = false`;
const CANCEL_PERIOD_END_WHERE = `"coding_plan_subscriptions"."status" = 'active' AND "coding_plan_subscriptions"."cancel_at_period_end" = true`;
const INSTALLED_BYOK_KEY_WHERE = `"coding_plan_subscriptions"."installed_byok_key_id" IS NOT NULL`;

type ColumnIndexConfig = { order?: string; nulls?: string };
type IndexDefinition = {
  columns: { name: string; order: string; nulls: string }[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  const definitions = new Map<string, IndexDefinition>();
  for (const index of config.indexes) {
    const name = index.config.name;
    if (!name) continue;
    const where = index.config.where;
    definitions.set(name, {
      columns: index.config.columns.map(column => {
        const columnName = (column as { name?: unknown }).name;
        const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
        return {
          name: typeof columnName === 'string' ? columnName : dialect.sqlToQuery(column as SQL).sql,
          order: indexConfig?.order ?? 'asc',
          nulls: indexConfig?.nulls ?? 'last',
        };
      }),
      unique: index.config.unique,
      concurrently: index.config.concurrently,
      where: where ? dialect.sqlToQuery(where).sql : null,
    });
  }
  return definitions;
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SubscriptionRow = {
  id: string;
  installed_byok_key_id: string | null;
  status: 'active' | 'past_due' | 'canceled';
  cancel_at_period_end: boolean;
  credit_renewal_at: string;
  current_period_end: string;
};

type AccessPattern = 'installed_byok_key' | 'due_renewal' | 'cancel_period_end';

/**
 * Counts the rows a planner touches for one access pattern. Only an index whose
 * leading columns, trailing `id` tie-breaker, and partial predicate match the
 * query can stream just the matching rows; otherwise PostgreSQL scans the table.
 */
function planAccess(
  indexDefinitions: Map<string, IndexDefinition>,
  pattern: AccessPattern,
  rows: SubscriptionRow[],
  keyId: string
) {
  const matching = rows.filter(row => {
    if (pattern === 'installed_byok_key') return row.installed_byok_key_id === keyId;
    if (pattern === 'due_renewal') {
      return row.status !== 'canceled' && !row.cancel_at_period_end;
    }
    return row.status === 'active' && row.cancel_at_period_end;
  });

  const usable = [...indexDefinitions.values()].some(index => {
    if (index.columns.map(column => column.name).join(',') !== expectedColumns(pattern)) {
      return false;
    }
    const where = index.where;
    if (pattern === 'installed_byok_key') {
      return where === INSTALLED_BYOK_KEY_WHERE;
    }
    if (pattern === 'due_renewal') return where === DUE_RENEWAL_WHERE;
    return where === CANCEL_PERIOD_END_WHERE;
  });

  return usable ? matching.length : rows.length;
}

function expectedColumns(pattern: AccessPattern): string {
  if (pattern === 'installed_byok_key') return 'installed_byok_key_id';
  if (pattern === 'due_renewal') return 'credit_renewal_at,id';
  return 'current_period_end,id';
}

describe('coding plan subscriptions partial indexes', () => {
  it('declares all three concurrent partial indexes in the schema', () => {
    const indexes = indexDefinitions(schema.coding_plan_subscriptions);
    expect(indexes.get('IDX_coding_plan_sub_installed_byok_key_id')).toEqual({
      columns: [{ name: 'installed_byok_key_id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: INSTALLED_BYOK_KEY_WHERE,
    });
    expect(indexes.get('IDX_coding_plan_sub_due_renewal')).toEqual({
      columns: [
        { name: 'credit_renewal_at', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: DUE_RENEWAL_WHERE,
    });
    expect(indexes.get('IDX_coding_plan_sub_cancel_period_end')).toEqual({
      columns: [
        { name: 'current_period_end', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: CANCEL_PERIOD_END_WHERE,
    });
  });

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(497);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe(PREVIOUS_MIGRATION_TAG);
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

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
      fs.readFileSync(path.join(migrationsDir, 'meta', '0497_snapshot.json'), 'utf-8')
    ) as {
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const snapshotIndexes = currentSnapshot.tables['public.coding_plan_subscriptions']?.indexes;
    if (!snapshotIndexes) throw new Error('missing coding_plan_subscriptions snapshot');
    expect(snapshotIndexes['IDX_coding_plan_sub_installed_byok_key_id']).toEqual({
      name: 'IDX_coding_plan_sub_installed_byok_key_id',
      columns: [
        { expression: 'installed_byok_key_id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: INSTALLED_BYOK_KEY_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(snapshotIndexes['IDX_coding_plan_sub_due_renewal']).toEqual({
      name: 'IDX_coding_plan_sub_due_renewal',
      columns: [
        { expression: 'credit_renewal_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: DUE_RENEWAL_WHERE,
      concurrently: true,
      method: 'btree',
      with: {},
    });
    expect(snapshotIndexes['IDX_coding_plan_sub_cancel_period_end']).toEqual({
      name: 'IDX_coding_plan_sub_cancel_period_end',
      columns: [
        { expression: 'current_period_end', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: CANCEL_PERIOD_END_WHERE,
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

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_coding_plan_sub_installed_byok_key_id";',
      'CREATE INDEX CONCURRENTLY "IDX_coding_plan_sub_installed_byok_key_id" ON "coding_plan_subscriptions" USING btree ("installed_byok_key_id") WHERE "coding_plan_subscriptions"."installed_byok_key_id" IS NOT NULL;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_coding_plan_sub_due_renewal";',
      'CREATE INDEX CONCURRENTLY "IDX_coding_plan_sub_due_renewal" ON "coding_plan_subscriptions" USING btree ("credit_renewal_at","id") WHERE "coding_plan_subscriptions"."status" IN (\'active\', \'past_due\') AND "coding_plan_subscriptions"."cancel_at_period_end" = false;',
      'DROP INDEX CONCURRENTLY IF EXISTS "IDX_coding_plan_sub_cancel_period_end";',
      'CREATE INDEX CONCURRENTLY "IDX_coding_plan_sub_cancel_period_end" ON "coding_plan_subscriptions" USING btree ("current_period_end","id") WHERE "coding_plan_subscriptions"."status" = \'active\' AND "coding_plan_subscriptions"."cancel_at_period_end" = true;',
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

  it('aligns with billing sweep predicates and the installed_byok_key_id ON DELETE SET NULL foreign key', () => {
    const cronSource = fs.readFileSync(
      path.join(
        __dirname,
        '..',
        '..',
        '..',
        'apps',
        'web',
        'src',
        'lib',
        'coding-plans',
        'billing-lifecycle-cron.ts'
      ),
      'utf-8'
    );
    expect(cronSource).toContain(
      "inArray(coding_plan_subscriptions.status, ['active', 'past_due'])"
    );
    expect(cronSource).toContain('eq(coding_plan_subscriptions.cancel_at_period_end, false)');
    expect(cronSource).toContain('asc(coding_plan_subscriptions.credit_renewal_at)');
    expect(cronSource).toContain('asc(coding_plan_subscriptions.id)');
    expect(cronSource).toContain("eq(coding_plan_subscriptions.status, 'active')");
    expect(cronSource).toContain('eq(coding_plan_subscriptions.cancel_at_period_end, true)');
    expect(cronSource).toContain('asc(coding_plan_subscriptions.current_period_end)');

    const tableConfig = getTableConfig(schema.coding_plan_subscriptions);
    const byokForeignKey = tableConfig.foreignKeys.find(
      foreignKey => foreignKey.reference().columns[0]?.name === 'installed_byok_key_id'
    );
    expect(byokForeignKey).toBeDefined();
    expect(byokForeignKey?.reference().foreignTable).toBe(schema.byok_api_keys);
    expect(byokForeignKey?.onDelete).toBe('set null');
  });

  it('reduces work across all three access patterns', () => {
    const rows: SubscriptionRow[] = [];
    for (let i = 0; i < 5000; i++) {
      rows.push({
        id: `sub-${i}`,
        installed_byok_key_id: i < 100 ? 'key-7' : null,
        status: i % 20 === 0 ? 'active' : i % 20 === 1 ? 'past_due' : 'canceled',
        cancel_at_period_end: i % 20 === 0,
        credit_renewal_at: `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:00Z`,
        current_period_end: `2026-02-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:00Z`,
      });
    }

    const indexes = indexDefinitions(schema.coding_plan_subscriptions);
    for (const name of INDEX_NAMES) {
      expect(indexes.has(name)).toBe(true);
    }

    for (const pattern of ['installed_byok_key', 'due_renewal', 'cancel_period_end'] as const) {
      const work = planAccess(indexes, pattern, rows, 'key-7');
      expect(work).toBeLessThan(rows.length / 5);
    }
  });
});
