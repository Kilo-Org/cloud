/**
 * Guards the concurrent partial expression index added to
 * `platform_integrations` for unscoped GitLab webhook secret lookups. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0512_platform_integrations_gitlab_webhook_secret_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_platform_integrations_gitlab_webhook_secret';

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions() {
  const config = getTableConfig(schema.platform_integrations);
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

function readJournal() {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '_journal.json'), 'utf-8')
  ) as { entries: { idx: number; when: number; tag: string }[] };
}

describe('platform_integrations gitlab webhook secret index', () => {
  it('declares the non-unique partial expression index as concurrent in the schema', () => {
    const indexes = indexDefinitions();

    const gitlabSecret = indexes.get(INDEX_NAME);
    expect(gitlabSecret?.columns).toEqual([`("metadata"->>'webhook_secret')`, 'id']);
    expect(gitlabSecret?.unique).toBe(false);
    expect(gitlabSecret?.concurrently).toBe(true);
    expect(gitlabSecret?.where).toEqual({
      sql: `"platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`,
      params: [],
    });
  });

  it('keeps the existing platform_integrations indexes unchanged', () => {
    const indexes = indexDefinitions();

    expect(indexes.get('IDX_platform_integrations_github_installation_id')).toEqual({
      columns: ['github_installation_id'],
      unique: false,
      concurrently: true,
      where: {
        sql: '"platform_integrations"."github_installation_id" is not null',
        params: [],
      },
    });
    expect(indexes.get('IDX_platform_integrations_platform')).toEqual({
      columns: ['platform'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_platform_integrations_platform_inst_id')).toEqual({
      columns: ['platform_installation_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('links the generated snapshot and journal entry to the prevId chain', () => {
    const journal = readJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry?.idx).toBe(512);
    const latest = journal.entries.at(-1);
    expect(latest?.tag).toBe(MIGRATION_TAG);
    for (const prior of journal.entries.slice(0, -1)) {
      expect(latest?.when).toBeGreaterThan(prior.when);
    }

    const previousSnapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0511_snapshot.json'), 'utf-8')
    ) as { id: string };
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'migrations', 'meta', '0512_snapshot.json'), 'utf-8')
    ) as { prevId: string; tables: Record<string, { indexes: Record<string, unknown> }> };
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    expect(snapshot.tables['public.platform_integrations']?.indexes[INDEX_NAME]).toEqual({
      name: INDEX_NAME,
      columns: [
        {
          expression: `("metadata"->>'webhook_secret')`,
          asc: true,
          isExpression: true,
          nulls: 'last',
        },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: `"platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL`,
      concurrently: true,
      method: 'btree',
      with: {},
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = readJournal();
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "platform_integrations" USING btree (("metadata"->>'webhook_secret'),"id") WHERE "platform_integrations"."platform" = 'gitlab' AND "platform_integrations"."metadata"->>'webhook_secret' IS NOT NULL;`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    // Strip the allowed concurrent forms; any remaining CREATE/DROP INDEX is a
    // blocking build, and no ALTER TABLE may touch the table.
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
  });

  it('narrows candidate rows for unscoped GitLab webhook lookups without platform-only scans', () => {
    type Row = { id: number; platform: string; metadata: Record<string, unknown> };
    const rows: Row[] = [
      { id: 1, platform: 'gitlab', metadata: { webhook_secret: 'secret-target' } },
      { id: 2, platform: 'gitlab', metadata: { webhook_secret: 'secret-other' } },
      { id: 3, platform: 'gitlab', metadata: { auth_type: 'oauth' } },
      { id: 4, platform: 'bitbucket', metadata: { webhook_secret: 'secret-target' } },
      { id: 5, platform: 'gitlab', metadata: { webhook_secret: null } },
    ];
    const secretOf = (row: Row) => row.metadata.webhook_secret;

    const platformIndexCandidates = (token: string) => {
      const gitlabRows = rows.filter(row => row.platform === 'gitlab').sort((a, b) => a.id - b.id);
      let extracted = 0;
      const matches: number[] = [];
      for (const row of gitlabRows) {
        extracted += 1;
        if (secretOf(row) === token) matches.push(row.id);
      }
      return { extracted, match: matches[0] ?? null };
    };
    const partialExpressionIndexCandidates = (token: string) => {
      const indexed = rows
        .filter(
          row =>
            row.platform === 'gitlab' &&
            row.metadata.webhook_secret !== null &&
            row.metadata.webhook_secret !== undefined
        )
        .sort((a, b) => a.id - b.id);
      const matches = indexed.filter(row => secretOf(row) === token);
      return { extracted: matches.length, match: matches[0]?.id ?? null };
    };

    for (const token of ['secret-target', 'secret-unknown']) {
      const baseline = platformIndexCandidates(token);
      const optimized = partialExpressionIndexCandidates(token);
      expect(optimized.match).toBe(baseline.match);
      expect(optimized.extracted).toBeLessThan(baseline.extracted);
    }
    expect(partialExpressionIndexCandidates('secret-target')).toEqual({
      extracted: 1,
      match: 1,
    });
    expect(platformIndexCandidates('secret-target').extracted).toBe(4);
    expect(partialExpressionIndexCandidates('secret-unknown')).toEqual({
      extracted: 0,
      match: null,
    });
  });
});
