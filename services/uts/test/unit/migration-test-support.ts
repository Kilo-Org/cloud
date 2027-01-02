import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { expect } from 'vitest';
import { DRIZZLE_DIR, loadMigrations, type Migration } from '../../scripts/migrator';

export type RecordedQuery = { text: string; values?: unknown[] };

export type FakeMigrationClientOptions = {
  valid?: boolean | Record<string, boolean | undefined>;
  failOnCreate?: boolean;
};

export function fakeMigrationClient(options: FakeMigrationClientOptions = {}): {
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
      const value =
        typeof options.valid === 'boolean' ? options.valid : options.valid?.[params?.[0] as string];
      return { rows: value === undefined ? [] : [{ valid: value }] };
    }
    if (text.startsWith('INSERT INTO uts_migrations.applied')) {
      applied.push({ name: params?.[0] as string, checksum: params?.[1] as string });
      return { rows: [] };
    }
    if (options.failOnCreate && /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(text)) {
      throw new Error('interrupted index build');
    }
    return { rows: [] };
  };
  return { client: { query } as unknown as pg.Client, queries, applied };
}

export async function migrationByTag(tag: string): Promise<Migration> {
  const migrations = await loadMigrations();
  const migration = migrations.find(({ name }) => name.startsWith(`drizzle/${tag}.sql`));
  if (!migration) throw new Error(`${tag} migration is missing from the Drizzle manifest`);
  return migration;
}

export async function assertIndexMigrationJournal(options: {
  idx: number;
  tag: string;
  previousIdx: number;
  statements: string[];
}): Promise<Migration> {
  const { idx, tag, previousIdx, statements } = options;
  const journal = JSON.parse(
    await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
  ) as {
    entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
  };
  const entry = journal.entries.find(entry => entry.idx === idx);
  expect(entry).toMatchObject({ idx, version: '7', tag, breakpoints: true });
  const previous = journal.entries.find(entry => entry.idx === previousIdx);
  expect(previous).toBeDefined();
  if (!entry || !previous) throw new Error(`${tag} migration journal entry is missing`);
  expect(entry.when).toBeGreaterThan(previous.when);
  const sql = await readFile(path.join(DRIZZLE_DIR, `${entry.tag}.sql`), 'utf8');
  expect(sql.split('--> statement-breakpoint').map(statement => statement.trim())).toEqual(
    statements
  );
  const migration = await migrationByTag(tag);
  expect(migration.checksum).toMatch(/^[0-9a-f]+$/);
  return migration;
}

export function dropIndexStatement(qualified: string): string {
  return `DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`;
}

export function assertMigrationRecorded(
  applied: { name: string; checksum: string }[],
  migration: Migration
): void {
  expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
}

export function assertConcurrentIndexBuildLifecycle(options: {
  queries: RecordedQuery[];
  statements: string[];
  migration: Migration;
  applied: { name: string; checksum: string }[];
}): void {
  const { queries, statements, migration, applied } = options;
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
  for (let i = 0; i < creates.length; i++) {
    const create = creates[i] ?? -1;
    expect(create).toBeGreaterThan(lockTimeout);
    if (i > 0) expect(create).toBeGreaterThan(creates[i - 1] ?? -1);
  }
  const lastCreate = creates.at(-1) ?? -1;
  for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
    const reset = queries.findIndex(query => query.text === text);
    expect(reset).toBeGreaterThan(lastCreate);
    expect(reset).toBeLessThan(insert);
  }
  assertMigrationRecorded(applied, migration);
}

export function assertIndexBuildFailureCleanup(options: {
  queries: RecordedQuery[];
  statements: string[];
  applied: { name: string; checksum: string }[];
}): void {
  const { queries, statements, applied } = options;
  const failedCreate = queries.findIndex(query => query.text.trim() === statements[0]);
  expect(failedCreate).toBeGreaterThan(-1);
  for (const text of ['RESET lock_timeout', 'RESET statement_timeout', 'RESET ROLE']) {
    const reset = queries.findIndex(query => query.text === text);
    expect(reset).toBeGreaterThan(failedCreate);
  }
  expect(queries.some(query => query.text.startsWith('INSERT INTO uts_migrations'))).toBe(false);
  expect(applied).toEqual([]);
}

export function assertValidIndexesSkipped(
  queries: RecordedQuery[],
  statements: string[],
  qualifieds: string[]
): void {
  for (const statement of statements) {
    expect(queries.some(query => query.text.trim() === statement)).toBe(false);
  }
  for (const qualified of qualifieds) {
    expect(queries.some(query => query.text === dropIndexStatement(qualified))).toBe(false);
  }
}

export function assertIndexPrunedBeforeRebuild(
  queries: RecordedQuery[],
  qualified: string,
  statement: string
): void {
  const drop = queries.findIndex(query => query.text === dropIndexStatement(qualified));
  const create = queries.findIndex(query => query.text.trim() === statement);
  expect(drop).toBeGreaterThan(-1);
  expect(create).toBeGreaterThan(drop);
}
