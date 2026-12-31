/**
 * Guards the concurrent composite `(email, purpose, expires_at)` index on
 * `magic_link_tokens` used by purpose-scoped email-code lookups. Like
 * `migration-journal.test.ts` this reads generated files and schema definitions
 * only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0651_magic_link_tokens_email_purpose_expires_at_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const PREVIOUS_WHEN = 1798683000000;
const COMPOSITE_INDEX = 'idx_magic_link_tokens_email_purpose_expires_at';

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

type MagicLinkTokenRow = {
  email: string;
  purpose: string;
  expires_at: string;
};

/**
 * Deterministic structural work model for purpose-scoped expiration lookups.
 * With the composite `(email, purpose, expires_at)` index, PostgreSQL seeks to
 * the matching email/purpose and walks only rows whose `expires_at` is in the
 * requested range. Without it, the lookup reads every row and filters in the
 * heap.
 */
function purposeExpiryWork(
  hasIndex: boolean,
  rows: MagicLinkTokenRow[],
  email: string,
  purpose: string,
  now: string
): { workCount: number; matches: MagicLinkTokenRow[] } {
  if (hasIndex) {
    const matches = rows
      .filter(row => row.email === email && row.purpose === purpose && row.expires_at > now)
      .sort((a, b) => a.expires_at.localeCompare(b.expires_at));
    return { workCount: matches.length, matches };
  }
  const matches: MagicLinkTokenRow[] = [];
  let workCount = 0;
  for (const row of rows) {
    workCount++;
    if (row.email === email && row.purpose === purpose && row.expires_at > now) {
      matches.push(row);
    }
  }
  matches.sort((a, b) => a.expires_at.localeCompare(b.expires_at));
  return { workCount, matches };
}

describe('magic_link_tokens email/purpose/expires_at index migration', () => {
  it('declares the non-unique, non-partial concurrent composite index', () => {
    const tokenIndexes = indexDefinitions(schema.magic_link_tokens);

    expect(tokenIndexes.get(COMPOSITE_INDEX)).toEqual({
      columns: ['email', 'purpose', 'expires_at'],
      unique: false,
      concurrently: true,
      where: null,
    });
  });

  it('preserves existing magic_link_tokens indexes unchanged', () => {
    const tokenIndexes = indexDefinitions(schema.magic_link_tokens);

    expect(tokenIndexes.get('idx_magic_link_tokens_email')).toEqual({
      columns: ['email'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(tokenIndexes.get('idx_magic_link_tokens_expires_at')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(tokenIndexes.get('UQ_magic_link_tokens_challenge_id')).toEqual({
      columns: ['challenge_id'],
      unique: true,
      concurrently: true,
      where: {
        sql: '"magic_link_tokens"."challenge_id" IS NOT NULL',
        params: [],
      },
    });
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(651);
    expect(entry.when).toBeGreaterThan(previous.when);
    expect(entry.when).toBeGreaterThan(PREVIOUS_WHEN);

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
        {
          indexes: Record<
            string,
            { concurrently?: boolean; columns?: { expression?: string }[]; isUnique?: boolean }
          >;
        }
      >;
    };

    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const index = currentSnapshot.tables['public.magic_link_tokens']?.indexes?.[COMPOSITE_INDEX];
    expect(index?.concurrently).toBe(true);
    expect(index?.isUnique).toBe(false);
    expect(index?.columns?.map(column => column.expression)).toEqual([
      'email',
      'purpose',
      'expires_at',
    ]);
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

  it('breaks out a retry-safe concurrent build with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${COMPOSITE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${COMPOSITE_INDEX}" ON "magic_link_tokens" USING btree ("email","purpose","expires_at");`,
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

  it('avoids heap filtering of unrelated purposes and expired tokens', () => {
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    const now = new Date(base + 100_000_000).toISOString();
    const rows: MagicLinkTokenRow[] = Array.from({ length: 50_000 }, (_, index) => ({
      email: `user-${index % 5_000}@example.com`,
      purpose: index % 2 === 0 ? 'magic_link' : 'sign_in_code',
      expires_at: new Date(base + index * 1000).toISOString(),
    }));
    rows[30_000] = {
      email: 'user-1@example.com',
      purpose: 'sign_in_code',
      expires_at: new Date(base + 110_000_000).toISOString(),
    };
    rows[40_000] = {
      email: 'user-1@example.com',
      purpose: 'sign_in_code',
      expires_at: new Date(base + 120_000_000).toISOString(),
    };
    rows[45_000] = {
      email: 'user-1@example.com',
      purpose: 'magic_link',
      expires_at: new Date(base + 130_000_000).toISOString(),
    };

    const tokenIndexes = indexDefinitions(schema.magic_link_tokens);
    const declared = tokenIndexes.get(COMPOSITE_INDEX);
    const hasIndex =
      declared?.concurrently === true &&
      declared.where === null &&
      declared.unique === false &&
      declared.columns.length === 3 &&
      declared.columns[0] === 'email' &&
      declared.columns[1] === 'purpose' &&
      declared.columns[2] === 'expires_at';

    const indexed = purposeExpiryWork(hasIndex, rows, 'user-1@example.com', 'sign_in_code', now);
    const unindexed = purposeExpiryWork(false, rows, 'user-1@example.com', 'sign_in_code', now);

    expect(indexed.matches).toEqual(unindexed.matches);
    expect(indexed.matches).toHaveLength(2);
    expect(indexed.workCount).toBe(2);
    expect(unindexed.workCount).toBe(rows.length);
    expect(indexed.workCount).toBeLessThan(unindexed.workCount / 1000);
  });
});
