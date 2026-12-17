/**
 * Guards the concurrent partial index on cloud_agent_pr_watch_activity
 * (watch_id, delivery_id) for webhook/CI delivery deduplication. Like
 * `migration-journal.test.ts` this reads the generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0493_cloud_agent_pr_watch_activity_delivery_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cloud_agent_pr_watch_activity_watch_delivery';
const INDEX_PREDICATE = `"cloud_agent_pr_watch_activity"."delivery_id" IS NOT NULL`;

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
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

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(__dirname, '..', '..', '..', relativePath), 'utf-8');
}

/**
 * Deterministic model of per-delivery deduplication work for one watch with A
 * delivery activity rows. Without a (watch_id, delivery_id) seek the query
 * walks the watch's rows under IDX_cloud_agent_pr_watch_activity_watch and
 * filters by delivery_id: O(A) per delivery, O(A^2) across A deliveries. The
 * partial index turns each lookup into a btree descent and never visits
 * lifecycle rows whose delivery_id is NULL.
 */
function deliveryDedupWork(
  indexed: boolean,
  deliveryActivityRows: number,
  lifecycleRows: number
): number {
  const deliveries = deliveryActivityRows;
  if (indexed) {
    const perLookup = Math.ceil(Math.log2(Math.max(deliveryActivityRows, 2))) + 1;
    return perLookup * deliveries;
  }
  const scannedPerLookup = deliveryActivityRows + lifecycleRows;
  return scannedPerLookup * deliveries;
}

describe('cloud agent PR watch activity delivery index', () => {
  it('declares the concurrent partial index in the schema', () => {
    const indexes = indexDefinitions(schema.cloud_agent_pr_watch_activity);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['watch_id', 'delivery_id'],
      unique: false,
      concurrently: true,
      where: { sql: INDEX_PREDICATE, params: [] },
    });
  });

  it('keeps the existing cloud_agent_pr_watch_activity indexes unchanged', () => {
    const indexes = indexDefinitions(schema.cloud_agent_pr_watch_activity);

    expect(indexes.get('UQ_cloud_agent_pr_watch_activity_delivery')).toEqual({
      columns: ['watch_id', 'generation', 'delivery_id'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_cloud_agent_pr_watch_activity_watch')).toEqual({
      columns: ['watch_id', 'created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_cloud_agent_pr_watch_activity_created')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: undefined,
      where: null,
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
    expect(entry.idx).toBe(493);
    expect(entry.when).toBeGreaterThan(previous.when);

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
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const activityIndexes = Object.keys(
      currentSnapshot.tables['public.cloud_agent_pr_watch_activity']?.indexes ?? {}
    );
    expect(activityIndexes).toEqual(
      expect.arrayContaining([
        'UQ_cloud_agent_pr_watch_activity_delivery',
        'IDX_cloud_agent_pr_watch_activity_watch',
        'IDX_cloud_agent_pr_watch_activity_created',
        INDEX_NAME,
      ])
    );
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
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cloud_agent_pr_watch_activity" USING btree ("watch_id","delivery_id") WHERE ${INDEX_PREDICATE};`,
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
    expect(sql).not.toContain('CREATE INDEX CONCURRENTLY IF NOT EXISTS');
  });

  it('matches the deduplication query predicates and bounds lookup work', () => {
    const webhookSource = readRepoFile('apps/web/src/lib/cloud-agent/watch-pr-webhook.ts');
    const ciInboxSource = readRepoFile('apps/web/src/lib/cloud-agent/watch-pr-ci-inbox.ts');

    expect(webhookSource).toContain('eq(cloud_agent_pr_watch_activity.watch_id, current.id)');
    expect(webhookSource).toContain(
      'eq(cloud_agent_pr_watch_activity.delivery_id, input.deliveryId)'
    );
    expect(ciInboxSource).toContain('eq(cloud_agent_pr_watch_activity.watch_id, watch.id)');
    expect(ciInboxSource).toContain('inArray(');
    expect(ciInboxSource).toContain('cloud_agent_pr_watch_activity.delivery_id');

    const index = indexDefinitions(schema.cloud_agent_pr_watch_activity).get(INDEX_NAME);
    const indexed =
      index?.concurrently === true &&
      index.columns.length === 2 &&
      index.columns[0] === 'watch_id' &&
      index.columns[1] === 'delivery_id' &&
      index.where?.sql === INDEX_PREDICATE;

    const deliveryActivityRows = 500;
    const lifecycleRows = 1_000;

    const unindexedWork = deliveryDedupWork(false, deliveryActivityRows, lifecycleRows);
    const indexedWork = deliveryDedupWork(true, deliveryActivityRows, lifecycleRows);
    expect(indexed).toBe(true);
    expect(indexedWork).toBeLessThan(unindexedWork / 100);

    const actualWork = deliveryDedupWork(indexed, deliveryActivityRows, lifecycleRows);
    expect(actualWork).toBe(indexedWork);
    expect(actualWork).toBeLessThan(unindexedWork / 100);
  });
});
