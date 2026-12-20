import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { expect } from 'vitest';
import { DRIZZLE_DIR, applyMigrations, loadMigrations, type Migration } from '../scripts/migrator';

export type RecordedQuery = { text: string; values?: unknown[] };
export type AppliedMigration = { name: string; checksum: string };
export type MigrationClient = {
  client: pg.Client;
  queries: RecordedQuery[];
  applied: AppliedMigration[];
};

export function fakeMigrationClient(
  options: { valid?: boolean | Record<string, boolean | undefined>; failOnCreate?: boolean } = {}
): MigrationClient {
  const queries: RecordedQuery[] = [];
  const applied: AppliedMigration[] = [];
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
      const value =
        typeof options.valid === 'boolean' ? options.valid : options.valid?.[params?.[0] as string];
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

export async function loadIndexMigration(tag: string): Promise<Migration> {
  const migrations = await loadMigrations();
  const file = tag.endsWith('.sql') ? tag : `${tag}.sql`;
  const migration = migrations.find(({ name }) => name === `drizzle/${file}`);
  if (!migration) throw new Error(`${file} migration is missing from the Drizzle manifest`);
  return migration;
}

export async function expectConcurrentIndexMigration(options: {
  idx: number;
  tag: string;
  statements?: readonly string[];
}): Promise<{ migration: Migration; statements: string[] }> {
  const journal = JSON.parse(
    await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
  ) as {
    entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
  };
  const entry = journal.entries.find(({ idx }) => idx === options.idx);
  if (!entry) throw new Error(`journal entry ${options.idx} is missing`);
  expect(entry).toMatchObject({
    idx: options.idx,
    version: '7',
    tag: options.tag,
    breakpoints: true,
  });
  const previous = journal.entries.find(({ idx }) => idx === options.idx - 1);
  if (!previous) throw new Error(`journal entry ${options.idx - 1} is missing`);
  expect(entry.when).toBeGreaterThan(previous.when);
  const sql = await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
  const statements = sql
    .split('--> statement-breakpoint')
    .map(statement => statement.trim())
    .filter(Boolean);
  if (options.statements !== undefined) expect(statements).toEqual(options.statements);
  const migration = await loadIndexMigration(options.tag);
  expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  return { migration, statements };
}

export function expectConcurrentIndexQueries(
  queries: readonly RecordedQuery[],
  applied: readonly AppliedMigration[],
  migration: Migration,
  statements: readonly string[]
): void {
  expect(queries.some(query => query.text === 'BEGIN')).toBe(false);
  const setRole = queries.findIndex(query => query.text === 'SET ROLE uts_owner');
  const statementTimeout = queries.findIndex(query => query.text === 'SET statement_timeout = 0');
  const lockTimeout = queries.findIndex(query => query.text === 'SET lock_timeout = 0');
  const creates = statements.map(statement =>
    queries.findIndex(query => query.text.trim() === statement)
  );
  const insert = queries.findIndex(query => query.text.startsWith('INSERT INTO uts_migrations'));
  expect(setRole).toBeGreaterThan(-1);
  expect(statementTimeout).toBeGreaterThan(setRole);
  expect(lockTimeout).toBeGreaterThan(statementTimeout);
  for (const create of creates) expect(create).toBeGreaterThan(lockTimeout);
  for (let i = 1; i < creates.length; i++) {
    const previousCreate = creates[i - 1];
    if (previousCreate === undefined) throw new Error('missing previous CREATE INDEX query');
    expect(creates[i]).toBeGreaterThan(previousCreate);
  }
  const lastCreate = creates[creates.length - 1];
  if (lastCreate === undefined) throw new Error('missing CREATE INDEX query');
  for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
    const reset = queries.findIndex(query => query.text === text);
    expect(reset).toBeGreaterThan(lastCreate);
    expect(reset).toBeLessThan(insert);
  }
  expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
}

export async function expectConcurrentIndexRun(
  migration: Migration,
  statements: readonly string[],
  options: { valid?: boolean | Record<string, boolean | undefined> } = {}
): Promise<MigrationClient> {
  const run = fakeMigrationClient(options);
  await applyMigrations(run.client, [migration]);
  expectConcurrentIndexQueries(run.queries, run.applied, migration, statements);
  return run;
}

export async function expectConcurrentIndexBuildFailure(
  migration: Migration,
  statements: readonly string[]
): Promise<MigrationClient> {
  const run = fakeMigrationClient({ failOnCreate: true });
  await expect(applyMigrations(run.client, [migration])).rejects.toThrow('interrupted index build');
  const failedCreate = statements.length
    ? queriesFirstCreate(run.queries, statements)
    : run.queries.findIndex(query => query.text.startsWith('CREATE INDEX CONCURRENTLY'));
  expect(failedCreate).toBeGreaterThan(-1);
  for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
    expect(run.queries.findIndex(query => query.text === text)).toBeGreaterThan(failedCreate);
  }
  const resets = run.queries
    .map((query, index) => (query.text.startsWith('RESET ') ? index : -1))
    .filter(index => index !== -1);
  expect(resets.length).toBeGreaterThanOrEqual(3);
  expect(resets.every(index => index > failedCreate)).toBe(true);
  expect(run.queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(
    false
  );
  expect(run.applied).toEqual([]);
  return run;
}

function queriesFirstCreate(
  queries: readonly RecordedQuery[],
  statements: readonly string[]
): number {
  const indexes = statements
    .map(statement => queries.findIndex(query => query.text.trim() === statement))
    .filter(index => index !== -1);
  return indexes.length ? Math.min(...indexes) : -1;
}
