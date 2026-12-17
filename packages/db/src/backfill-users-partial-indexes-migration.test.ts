import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { PgDialect } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as schema from './schema';
import { goneOrDeletingBlockedReasonSql } from './user-soft-delete';

const MIGRATION_TAG = '0484_kilocode_users_backfill_partial_indexes';

const expectedIndexes = {
  IDX_kilocode_users_email_domain_backfill: `"kilocode_users"."email_domain" IS NULL AND ("kilocode_users"."blocked_reason" IS NULL OR NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %'))`,
  IDX_kilocode_users_blocked_at_backfill: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."blocked_at" IS NULL AND NOT ("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %')`,
  IDX_kilocode_users_blocked_user_pepper_backfill: `"kilocode_users"."blocked_reason" IS NOT NULL AND "kilocode_users"."api_token_pepper" IS NULL`,
  IDX_kilocode_users_safety_identifiers_backfill: `"kilocode_users"."openrouter_upstream_safety_identifier" IS NULL OR "kilocode_users"."openrouter_downstream_safety_identifier" IS NULL OR "kilocode_users"."vercel_downstream_safety_identifier" IS NULL`,
} as const;

type SnapshotIndex = {
  columns: { expression: string; isExpression: boolean }[];
  isUnique: boolean;
  concurrently: boolean;
  where?: string;
};

type MigrationSnapshot = Parameters<typeof generateMigration>[0] & {
  id: string;
  prevId: string;
  version: string;
  dialect: string;
};

function tableIndexes(snapshot: MigrationSnapshot) {
  const tables = snapshot.tables as unknown as Record<
    string,
    { indexes?: Record<string, SnapshotIndex> }
  >;
  return tables['public.kilocode_users']?.indexes;
}

function readMigration() {
  const migrationsDir = path.join(__dirname, 'migrations');
  const journal = JSON.parse(
    fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; tag: string }[] };
  const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
  if (!entry) throw new Error(`journal is missing ${MIGRATION_TAG}`);
  const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
  if (!previous) throw new Error(`journal is missing the entry before ${MIGRATION_TAG}`);
  const snapshotNumber = entry.idx.toString().padStart(4, '0');
  const previousSnapshotNumber = previous.idx.toString().padStart(4, '0');
  return {
    sql: fs.readFileSync(path.join(migrationsDir, `${entry.tag}.sql`), 'utf-8'),
    snapshot: JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', `${snapshotNumber}_snapshot.json`), 'utf-8')
    ) as MigrationSnapshot,
    previousSnapshot: JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${previousSnapshotNumber}_snapshot.json`),
        'utf-8'
      )
    ) as MigrationSnapshot,
  };
}

describe('kilocode_users backfill partial indexes migration', () => {
  it('declares all four sparse concurrent id partial indexes in the schema', () => {
    const currentSchema = generateDrizzleJson(schema) as unknown as MigrationSnapshot;
    const indexes = tableIndexes(currentSchema);
    if (!indexes) throw new Error('kilocode_users table is missing from the schema');

    for (const [name, where] of Object.entries(expectedIndexes)) {
      const index = indexes[name];
      if (!index) throw new Error(`${name} is missing from the schema`);
      expect(index?.columns).toEqual([
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ]);
      expect(index?.isUnique).toBe(false);
      expect(index?.concurrently).toBe(true);
      expect(index?.where).toBe(where);
    }
  });

  it('keeps the schema and the latest migration snapshot in agreement', async () => {
    const { snapshot, previousSnapshot } = readMigration();
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    expect(snapshot.version).toBe(previousSnapshot.version);
    expect(snapshot.dialect).toBe(previousSnapshot.dialect);

    const indexes = tableIndexes(snapshot);
    if (!indexes) throw new Error('kilocode_users table is missing from the snapshot');
    for (const [name, where] of Object.entries(expectedIndexes)) {
      const index = indexes[name];
      if (!index) throw new Error(`${name} is missing from the snapshot`);
      expect(index?.columns).toEqual([
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ]);
      expect(index?.isUnique).toBe(false);
      expect(index?.concurrently).toBe(true);
      expect(index?.where).toBe(where);
    }

    const currentSchema = generateDrizzleJson(schema, snapshot.id) as unknown as MigrationSnapshot;
    const pending = await generateMigration(snapshot, currentSchema);
    expect(pending).toEqual([]);
  });

  it('uses the retry-safe concurrent index breakout sequence with no blocking DDL', () => {
    const { sql } = readMigration();
    const statements = sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim())
      .filter(Boolean);

    expect(statements[0]).toBe('COMMIT;');
    expect(statements[1]).toBe('SET statement_timeout = 0;');
    expect(statements[2]).toBe('SET lock_timeout = 0;');
    expect(statements.at(-3)).toBe('RESET lock_timeout;');
    expect(statements.at(-2)).toBe('RESET statement_timeout;');
    expect(statements.at(-1)).toBe('BEGIN;');

    const names = Object.keys(expectedIndexes);
    expect(statements).toHaveLength(6 + names.length * 2);
    for (const [position, name] of names.entries()) {
      const drop = statements[3 + position * 2];
      const create = statements[4 + position * 2];
      expect(drop).toBe(`DROP INDEX CONCURRENTLY IF EXISTS "${name}";`);
      expect(create).toContain(
        `CREATE INDEX CONCURRENTLY "${name}" ON "kilocode_users" USING btree ("id") WHERE `
      );
      expect(create).not.toContain('IF NOT EXISTS');
    }

    const withoutConcurrent = sql.replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(sql).not.toMatch(/ALTER TABLE\s+"kilocode_users"/);
  });

  it('renders gone-or-deleting prefixes as literal LIKE patterns instead of bind parameters', () => {
    const dialect = new PgDialect();
    const { sql, params } = dialect.sqlToQuery(
      goneOrDeletingBlockedReasonSql(schema.kilocode_users.blocked_reason)
    );

    expect(params).toEqual([]);
    expect(sql).toBe(
      `("kilocode_users"."blocked_reason" LIKE 'soft-deleted at %' OR "kilocode_users"."blocked_reason" LIKE 'deletion-in-progress at %')`
    );
  });
});
