import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is, SQL } from 'drizzle-orm';
import { IndexedColumn, PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import type { PgTable } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import {
  authorizationCodes,
  deviceCodes,
  refreshGrants,
  thirdPartyGrantFamilies,
} from '../../src/db/tables';

const dialect = new PgDialect();

const EXPECTED_INDEXES: {
  table: PgTable;
  name: string;
  columns: string[];
  where: string | null;
}[] = [
  {
    table: refreshGrants,
    name: 'refresh_grants_account_revoked_idx',
    columns: ['account_id', 'revoked_at'],
    where: '(revoked_at IS NOT NULL)',
  },
  {
    table: thirdPartyGrantFamilies,
    name: 'third_party_grant_families_account_revoked_idx',
    columns: ['account_id', 'revoked_at'],
    where: '(revoked_at IS NOT NULL)',
  },
  {
    table: authorizationCodes,
    name: 'authorization_codes_account_expires_idx',
    columns: ['account_id', 'expires_at'],
    where: null,
  },
  {
    table: deviceCodes,
    name: 'device_codes_account_approved_idx',
    columns: ['account_id', 'approved_at'],
    where: '(approved_at IS NOT NULL)',
  },
];

function whereExpression(value: unknown): string | null {
  if (is(value, SQL)) return dialect.sqlToQuery(value).sql.trim();
  return null;
}

async function migration0098(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0098_issuance_limit_indexes.sql')
  );
  if (!migration) throw new Error('0098 migration is missing from the Drizzle manifest');
  return migration;
}

describe('OAuth issuance limit indexes', () => {
  it('declares all four concurrent indexes on the Drizzle tables', () => {
    for (const expected of EXPECTED_INDEXES) {
      const config = getTableConfig(expected.table).indexes.find(
        item => item.config.name === expected.name
      );
      expect(config, expected.name).toBeDefined();
      expect(
        config!.config.columns.map(column => (is(column, IndexedColumn) ? column.name : undefined)),
        expected.name
      ).toEqual([...expected.columns]);
      expect(whereExpression(config!.config.where), expected.name).toBe(expected.where);
    }
  });

  it('publishes the migration as concurrent-index-only statements in the journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 98);
    expect(entry).toMatchObject({
      idx: 98,
      tag: '0098_issuance_limit_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 97);
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const statements = (await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8'))
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);
    expect(statements).toHaveLength(4);
    for (const statement of statements) {
      expect(statement).toMatch(/^CREATE INDEX CONCURRENTLY "/);
      expect(statement).not.toContain('IF NOT EXISTS');
      expect(statement).toContain('ON "uts".');
    }
    for (const expected of EXPECTED_INDEXES) {
      const statement = statements.find(item => item.includes(`"${expected.name}"`));
      expect(statement, expected.name).toContain(
        `("${expected.columns[0]}","${expected.columns[1]}")`
      );
      if (expected.where) expect(statement, expected.name).toContain('WHERE');
    }
  });

  it('builds the indexes outside a transaction and rebuilds INVALID ones', async () => {
    const migration = await migration0098();
    const queries: { text: string; values?: unknown[] }[] = [];
    const applied: { name: string; checksum: string }[] = [];
    const valid = new Map<string, boolean>([
      ['"uts"."authorization_codes_account_expires_idx"', false],
    ]);
    const client = {
      query: async (config: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
        const text = typeof config === 'string' ? config : config.text;
        const params = typeof config === 'string' ? values : config.values;
        queries.push({ text, values: params });
        if (text.includes("to_regclass('uts_migrations.applied')")) {
          return { rows: [{ present: true }] };
        }
        if (text.startsWith('SELECT name, checksum FROM uts_migrations.applied')) {
          return { rows: applied.map(row => ({ ...row })) };
        }
        if (text.includes('FROM pg_catalog.pg_index')) {
          const value = valid.get(params?.[0] as string);
          return { rows: value === undefined ? [] : [{ valid: value }] };
        }
        if (text.startsWith('INSERT INTO uts_migrations.applied')) {
          applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
          return { rows: [] };
        }
        return { rows: [] };
      },
    } as unknown as pg.Client;

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const creates = queries
      .map((query, index) => (query.text.startsWith('CREATE INDEX CONCURRENTLY') ? index : -1))
      .filter(index => index !== -1);
    expect(creates).toHaveLength(4);
    expect(
      queries.some(
        query =>
          query.text ===
          'DROP INDEX CONCURRENTLY IF EXISTS "uts"."authorization_codes_account_expires_idx"'
      )
    ).toBe(true);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });
});
