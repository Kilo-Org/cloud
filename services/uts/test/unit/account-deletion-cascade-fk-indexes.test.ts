import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import {
  DRIZZLE_DIR,
  applyMigrations,
  loadMigrations,
  type Migration,
} from '../../scripts/migrator';
import { emailCodes, tickets, webauthnChallenges } from '../../src/db/tables';

const EMAIL_CODE_INDEX = 'email_codes_account_idx';
const WEBAUTHN_INDEX = 'webauthn_challenges_account_idx';
const TICKET_INDEX = 'tickets_account_idx';

const EMAIL_CODE_STATEMENT = `CREATE INDEX CONCURRENTLY "${EMAIL_CODE_INDEX}" ON "uts"."email_codes" USING btree ("account_id") WHERE (account_id IS NOT NULL);`;
const WEBAUTHN_STATEMENT = `CREATE INDEX CONCURRENTLY "${WEBAUTHN_INDEX}" ON "uts"."webauthn_challenges" USING btree ("account_id") WHERE (account_id IS NOT NULL);`;
const TICKET_STATEMENT = `CREATE INDEX CONCURRENTLY "${TICKET_INDEX}" ON "uts"."tickets" USING btree ("account_id");`;
const STATEMENTS = [EMAIL_CODE_STATEMENT, WEBAUTHN_STATEMENT, TICKET_STATEMENT];
const QUALIFIED = [
  `"uts"."${EMAIL_CODE_INDEX}"`,
  `"uts"."${WEBAUTHN_INDEX}"`,
  `"uts"."${TICKET_INDEX}"`,
];

type RecordedQuery = { text: string; values?: unknown[] };

function fakeClient(
  options: { valid?: Record<string, boolean | undefined>; failOnCreate?: boolean } = {}
): {
  client: pg.Client;
  queries: RecordedQuery[];
  applied: { name: string; checksum: string }[];
} {
  const queries: RecordedQuery[] = [];
  const applied: { name: string; checksum: string }[] = [];
  const query = async (
    config: string | { text: string; values?: unknown[] },
    values?: unknown[]
  ) => {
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
      const value = options.valid?.[params?.[0] as string];
      return { rows: value === undefined ? [] : [{ valid: value }] };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
      return { rows: [] };
    }
    if (options.failOnCreate && text.startsWith('CREATE INDEX CONCURRENTLY')) {
      throw new Error('interrupted index build');
    }
    return { rows: [] };
  };
  return { client: { query } as unknown as pg.Client, queries, applied };
}

async function migration0143(): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) =>
    name.startsWith('drizzle/0143_account_deletion_cascade_fk_indexes.sql')
  );
  if (!migration) throw new Error('0143 migration is missing from the Drizzle manifest');
  return migration;
}

function indexColumns(index: { config: { columns: unknown[] } }): string[] {
  return index.config.columns.map(column => {
    if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
    if (column.name === undefined) throw new Error('Expected an indexed column name');
    return column.name;
  });
}

describe('account-deletion cascade FK indexes', () => {
  it('declares the partial account_id indexes on email_codes and webauthn_challenges', () => {
    for (const [table, name] of [
      [emailCodes, EMAIL_CODE_INDEX],
      [webauthnChallenges, WEBAUTHN_INDEX],
    ] as const) {
      const index = getTableConfig(table).indexes.find(({ config }) => config.name === name);
      expect(index).toBeDefined();
      expect(index!.config.unique).toBe(false);
      expect(index!.config.method).toBe('btree');
      expect(indexColumns(index!)).toEqual(['account_id']);
      expect(index!.config.where).toBeDefined();
      expect(JSON.stringify(index!.config.where)).toContain('account_id IS NOT NULL');
    }
  });

  it('declares a non-partial account_id index on tickets', () => {
    const config = getTableConfig(tickets);
    const names = config.indexes.map(({ config }) => config.name);
    expect(names).toContain(TICKET_INDEX);
    expect(names).toContain('tickets_expires_idx');
    const index = config.indexes.find(({ config }) => config.name === TICKET_INDEX)!;
    expect(index.config.unique).toBe(false);
    expect(index.config.method).toBe('btree');
    expect(indexColumns(index)).toEqual(['account_id']);
    expect(index.config.where).toBeUndefined();
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 143);
    expect(entry).toMatchObject({
      idx: 143,
      version: '7',
      tag: '0143_account_deletion_cascade_fk_indexes',
      breakpoints: true,
    });
    const previous = journal.entries.find(({ idx }) => idx === 142);
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
    const sql = await readFile(path.join(DRIZZLE_DIR, `${entry!.tag}.sql`), 'utf8');
    expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual(
      STATEMENTS
    );
    const migration = await migration0143();
    expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  });

  it('builds all indexes outside a transaction with lifted timeouts', async () => {
    const migration = await migration0143();
    const { client, queries, applied } = fakeClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
    const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
    const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
    const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
    const creates = STATEMENTS.map(statement =>
      queries.findIndex(query => query.text.trim() === statement)
    );
    expect(setRole).toBeGreaterThan(-1);
    expect(statementTimeout).toBeGreaterThan(setRole);
    expect(lockTimeout).toBeGreaterThan(statementTimeout);
    for (let i = 0; i < creates.length; i++) {
      expect(creates[i]).toBeGreaterThan(lockTimeout);
      if (i > 0) expect(creates[i]).toBeGreaterThan(creates[i - 1]!);
    }
    const lastCreate = creates[creates.length - 1]!;
    const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(lastCreate);
      expect(reset).toBeLessThan(insert);
    }
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });

  it('skips already-valid indexes and recovers INVALID ones', async () => {
    const migration = await migration0143();

    const validRun = fakeClient({
      valid: { [QUALIFIED[0]!]: true, [QUALIFIED[1]!]: true, [QUALIFIED[2]!]: true },
    });
    await applyMigrations(validRun.client, [migration]);
    for (const statement of STATEMENTS) {
      expect(validRun.queries.some(query => query.text.trim() === statement)).toBe(false);
    }
    for (const qualified of QUALIFIED) {
      expect(
        validRun.queries.some(
          query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`
        )
      ).toBe(false);
    }

    const invalidRun = fakeClient({
      valid: { [QUALIFIED[0]!]: true, [QUALIFIED[1]!]: false, [QUALIFIED[2]!]: undefined },
    });
    await applyMigrations(invalidRun.client, [migration]);
    expect(invalidRun.queries.some(query => query.text.trim() === EMAIL_CODE_STATEMENT)).toBe(
      false
    );
    const dropInvalid = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[1]!}`
    );
    const webauthnCreate = invalidRun.queries.findIndex(
      query => query.text.trim() === WEBAUTHN_STATEMENT
    );
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(webauthnCreate).toBeGreaterThan(dropInvalid);
    expect(invalidRun.queries.some(query => query.text.trim() === TICKET_STATEMENT)).toBe(true);
    expect(
      invalidRun.queries.some(
        query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[2]!}`
      )
    ).toBe(false);
  });

  it('records nothing and resets session state when an index build fails', async () => {
    const migration = await migration0143();
    const { client, queries, applied } = fakeClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    const failedCreate = queries.findIndex(query => query.text.trim() === EMAIL_CODE_STATEMENT);
    expect(failedCreate).toBeGreaterThan(-1);
    for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
      const reset = queries.findIndex(query => query.text === text);
      expect(reset).toBeGreaterThan(failedCreate);
    }
    expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
    expect(applied).toEqual([]);
  });
});
