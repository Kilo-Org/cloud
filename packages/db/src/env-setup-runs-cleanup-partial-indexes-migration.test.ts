/**
 * Guards the four concurrent partial indexes on
 * `cloud_agent_environment_setup_runs` that back the daily
 * `cleanupSetupRuns` retention sweeps:
 *
 * - `IDX_env_setup_runs_abandon_due` for abandoning active runs.
 * - `IDX_env_setup_runs_open_without_draft` for cancelling open runs whose
 *   draft was deleted.
 * - `IDX_env_setup_runs_stale_draft_due` for deleting stale drafts.
 * - `IDX_env_setup_runs_previous_config_due` for clearing published run
 *   `previous_configuration` JSONB.
 *
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0539_env_setup_runs_cleanup_partial_indexes';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;

const ABANDON_INDEX = 'IDX_env_setup_runs_abandon_due';
const OPEN_WITHOUT_DRAFT_INDEX = 'IDX_env_setup_runs_open_without_draft';
const STALE_DRAFT_INDEX = 'IDX_env_setup_runs_stale_draft_due';
const PREVIOUS_CONFIG_INDEX = 'IDX_env_setup_runs_previous_config_due';

const ABANDON_STATUSES = schema.ABANDONABLE_SETUP_RUN_STATUSES;
const OPEN_STATUSES = schema.OPEN_SETUP_RUN_STATUSES;
const STALE_DRAFT_STATUSES = schema.STALE_DRAFT_SETUP_RUN_STATUSES;

type IndexColumn = { name: string; order: string; nulls: string };
type ColumnIndexConfig = { order?: string; nulls?: string };
type IndexDefinition = {
  columns: IndexColumn[];
  unique: boolean | undefined;
  concurrently: boolean | undefined;
  where: string | null;
};

function indexDefinitions(table: PgTable): Map<string, IndexDefinition> {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const name = index.config.name;
      if (!name) {
        throw new Error('index is missing a name');
      }
      const where = index.config.where;
      return [
        name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            const indexConfig = (column as { indexConfig?: ColumnIndexConfig }).indexConfig;
            return {
              name: typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql,
              order: indexConfig?.order ?? 'asc',
              nulls: indexConfig?.nulls ?? 'last',
            };
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? dialect.sqlToQuery(where).sql : null,
        },
      ];
    })
  );
}

function readMigrationSql(): string {
  return fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
}

type SetupRunRow = {
  id: string;
  status:
    | 'starting'
    | 'running'
    | 'needs_input'
    | 'verifying'
    | 'publish_conflict'
    | 'failed'
    | 'published'
    | 'reverted'
    | 'cancelled';
  updated_at: string;
  completed_at: string | null;
  draft_environment_id: string | null;
  hasPreviousConfiguration: boolean;
};

function planAbandonSweep(
  index: IndexDefinition,
  rows: SetupRunRow[],
  cutoff: string
): { scannedRows: number } {
  const eligible = rows.filter(
    row => ABANDON_STATUSES.includes(row.status) && row.updated_at < cutoff
  );
  const abandonPredicate = `"status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict')`;
  const serves =
    index.columns[0]?.name === 'updated_at' &&
    index.where !== null &&
    index.where.includes(abandonPredicate);
  return { scannedRows: serves ? eligible.length : rows.length };
}

function planOpenWithoutDraftSweep(
  index: IndexDefinition,
  rows: SetupRunRow[]
): { scannedRows: number } {
  const eligible = rows.filter(
    row => OPEN_STATUSES.includes(row.status) && row.draft_environment_id === null
  );
  const statusPredicate = `"status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed')`;
  const serves =
    index.columns[0]?.name === 'id' &&
    index.where !== null &&
    index.where.includes(statusPredicate) &&
    index.where.includes('"draft_environment_id" IS NULL');
  return { scannedRows: serves ? eligible.length : rows.length };
}

function planStaleDraftSweep(
  index: IndexDefinition,
  rows: SetupRunRow[],
  cutoff: string
): { scannedRows: number } {
  const eligible = rows.filter(
    row =>
      STALE_DRAFT_STATUSES.includes(row.status) &&
      row.updated_at < cutoff &&
      row.draft_environment_id !== null
  );
  const serves =
    index.columns[0]?.name === 'updated_at' &&
    index.where !== null &&
    index.where.includes(`"status" IN ('cancelled', 'failed', 'reverted')`) &&
    index.where.includes('"draft_environment_id" IS NOT NULL');
  return { scannedRows: serves ? eligible.length : rows.length };
}

function planPreviousConfigurationSweep(
  index: IndexDefinition,
  rows: SetupRunRow[],
  cutoff: string
): { scannedRows: number } {
  const eligible = rows.filter(
    row =>
      row.status === 'published' &&
      row.completed_at !== null &&
      row.completed_at < cutoff &&
      row.hasPreviousConfiguration
  );
  const serves =
    index.columns[0]?.name === 'completed_at' &&
    index.where !== null &&
    index.where.includes(`"status" = 'published'`) &&
    index.where.includes(`"data"->>'previous_configuration' IS NOT NULL`);
  return { scannedRows: serves ? eligible.length : rows.length };
}

function bestIndex(
  indexes: Map<string, IndexDefinition>,
  score: (index: IndexDefinition) => number
): string {
  let bestName = '';
  let bestScore = Number.POSITIVE_INFINITY;
  for (const [name, index] of indexes) {
    const value = score(index);
    if (value < bestScore) {
      bestScore = value;
      bestName = name;
    }
  }
  return bestName;
}

describe('env setup runs cleanup partial indexes', () => {
  it('partitions the canonical statuses into disjoint open and terminal sets', () => {
    const all = schema.ENVIRONMENT_SETUP_RUN_STATUSES;
    const open = schema.OPEN_SETUP_RUN_STATUSES;
    const terminal = schema.TERMINAL_SETUP_RUN_STATUSES;
    const expectedOpen = [
      'starting',
      'running',
      'needs_input',
      'verifying',
      'publish_conflict',
      'failed',
    ];
    const expectedTerminal = ['published', 'reverted', 'cancelled'];
    const expectedAbandonable = [
      'starting',
      'running',
      'needs_input',
      'verifying',
      'publish_conflict',
    ];
    const expectedAgentWritable = ['running', 'needs_input', 'verifying'];
    const expectedResumable = ['running', 'failed'];
    const expectedStaleDraft = ['cancelled', 'failed', 'reverted'];

    expect([...open, ...terminal].sort()).toEqual([...all].sort());
    expect(open.filter(status => terminal.includes(status))).toEqual([]);
    expect([...open]).toEqual(expectedOpen);
    expect([...terminal]).toEqual(expectedTerminal);
    expect([...schema.ABANDONABLE_SETUP_RUN_STATUSES]).toEqual(expectedAbandonable);
    expect([...schema.AGENT_WRITABLE_SETUP_RUN_STATUSES]).toEqual(expectedAgentWritable);
    expect([...schema.RESUMABLE_SETUP_RUN_STATUSES]).toEqual(expectedResumable);
    expect([...schema.STALE_DRAFT_SETUP_RUN_STATUSES]).toEqual(expectedStaleDraft);
    for (const status of all) {
      expect(schema.isOpenSetupRunStatus(status)).toBe(expectedOpen.includes(status));
      expect(schema.isTerminalSetupRunStatus(status)).toBe(expectedTerminal.includes(status));
      expect(schema.isOpenSetupRunStatus(status)).toBe(!schema.isTerminalSetupRunStatus(status));
      expect(schema.isAgentWritableSetupRunStatus(status)).toBe(
        expectedAgentWritable.includes(status)
      );
      expect(schema.isResumableSetupRunStatus(status)).toBe(expectedResumable.includes(status));
      expect(schema.isStaleDraftSetupRunStatus(status)).toBe(expectedStaleDraft.includes(status));
    }
  });

  it('declares the four concurrent partial indexes and keeps existing constraints', () => {
    const indexes = indexDefinitions(schema.cloud_agent_environment_setup_runs);
    expect(indexes.get(ABANDON_INDEX)).toEqual({
      columns: [{ name: 'updated_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: `"cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict')`,
    });
    expect(indexes.get(OPEN_WITHOUT_DRAFT_INDEX)).toEqual({
      columns: [{ name: 'id', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: `"cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed') AND "cloud_agent_environment_setup_runs"."draft_environment_id" IS NULL`,
    });
    expect(indexes.get(STALE_DRAFT_INDEX)).toEqual({
      columns: [{ name: 'updated_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: `"cloud_agent_environment_setup_runs"."status" IN ('cancelled', 'failed', 'reverted') AND "cloud_agent_environment_setup_runs"."draft_environment_id" IS NOT NULL`,
    });
    expect(indexes.get(PREVIOUS_CONFIG_INDEX)).toEqual({
      columns: [{ name: 'completed_at', order: 'asc', nulls: 'last' }],
      unique: false,
      concurrently: true,
      where: `"cloud_agent_environment_setup_runs"."status" = 'published' AND "cloud_agent_environment_setup_runs"."data"->>'previous_configuration' IS NOT NULL`,
    });

    for (const name of [
      'IDX_env_setup_runs_user_id',
      'IDX_env_setup_runs_org_id',
      'IDX_env_setup_runs_target',
      'IDX_env_setup_runs_published',
      'UQ_env_setup_runs_session',
      'UQ_env_setup_runs_draft',
      'UQ_env_setup_runs_open_target',
    ]) {
      expect(indexes.has(name)).toBe(true);
    }

    const config = getTableConfig(schema.cloud_agent_environment_setup_runs);
    expect(config.checks.map(check => check.name).sort()).toEqual([
      'env_setup_runs_owner_check',
      'env_setup_runs_status_check',
      'env_setup_runs_verification_check',
    ]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql();
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${ABANDON_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${ABANDON_INDEX}" ON "cloud_agent_environment_setup_runs" USING btree ("updated_at") WHERE "cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict');`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${OPEN_WITHOUT_DRAFT_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${OPEN_WITHOUT_DRAFT_INDEX}" ON "cloud_agent_environment_setup_runs" USING btree ("id") WHERE "cloud_agent_environment_setup_runs"."status" IN ('starting', 'running', 'needs_input', 'verifying', 'publish_conflict', 'failed') AND "cloud_agent_environment_setup_runs"."draft_environment_id" IS NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${STALE_DRAFT_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${STALE_DRAFT_INDEX}" ON "cloud_agent_environment_setup_runs" USING btree ("updated_at") WHERE "cloud_agent_environment_setup_runs"."status" IN ('cancelled', 'failed', 'reverted') AND "cloud_agent_environment_setup_runs"."draft_environment_id" IS NOT NULL;`,
      `DROP INDEX CONCURRENTLY IF EXISTS "${PREVIOUS_CONFIG_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${PREVIOUS_CONFIG_INDEX}" ON "cloud_agent_environment_setup_runs" USING btree ("completed_at") WHERE "cloud_agent_environment_setup_runs"."status" = 'published' AND "cloud_agent_environment_setup_runs"."data"->>'previous_configuration' IS NOT NULL;`,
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

  it('links the generated snapshot to the previous migration and records the indexes', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(539);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0538_revert_microdollar_usage_metadata_auto_model_index');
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
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${entry.idx.toString().padStart(4, '0')}_snapshot.json`),
        'utf-8'
      )
    ) as {
      prevId: string;
      tables: Record<
        string,
        { indexes: Record<string, { where?: string; concurrently: boolean }> }
      >;
    };
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const snapshotIndexes =
      currentSnapshot.tables['public.cloud_agent_environment_setup_runs']?.indexes;
    if (!snapshotIndexes) throw new Error('missing cloud_agent_environment_setup_runs snapshot');
    for (const name of [
      ABANDON_INDEX,
      OPEN_WITHOUT_DRAFT_INDEX,
      STALE_DRAFT_INDEX,
      PREVIOUS_CONFIG_INDEX,
    ]) {
      const snapshotIndex = snapshotIndexes[name];
      if (!snapshotIndex) throw new Error(`missing snapshot index ${name}`);
      expect(snapshotIndex.concurrently).toBe(true);
      expect(snapshotIndex.where).toBeDefined();
    }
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

  it('uses the partial indexes for every retention sweep without scanning history', () => {
    const abandonCutoff = '2026-01-03T00:00:00.000Z';
    const staleCutoff = '2025-12-27T00:00:00.000Z';
    const previousCutoff = '2025-12-11T00:00:00.000Z';
    const rows: SetupRunRow[] = [];
    for (let index = 0; index < 4990; index++) {
      rows.push({
        id: `published-${index.toString().padStart(4, '0')}`,
        status: 'published',
        updated_at: '2025-06-01T00:00:00.000Z',
        completed_at: '2025-06-01T00:00:00.000Z',
        draft_environment_id: null,
        hasPreviousConfiguration: false,
      });
    }
    rows.push(
      {
        id: 'abandon-due',
        status: 'running',
        updated_at: '2026-01-01T00:00:00.000Z',
        completed_at: null,
        draft_environment_id: 'draft-a',
        hasPreviousConfiguration: false,
      },
      {
        id: 'abandon-future',
        status: 'running',
        updated_at: '2026-01-10T00:00:00.000Z',
        completed_at: null,
        draft_environment_id: 'draft-b',
        hasPreviousConfiguration: false,
      },
      {
        id: 'open-without-draft',
        status: 'failed',
        updated_at: '2026-01-10T00:00:00.000Z',
        completed_at: null,
        draft_environment_id: null,
        hasPreviousConfiguration: false,
      },
      {
        id: 'stale-draft-due',
        status: 'cancelled',
        updated_at: '2025-12-01T00:00:00.000Z',
        completed_at: '2025-12-01T00:00:00.000Z',
        draft_environment_id: 'draft-c',
        hasPreviousConfiguration: false,
      },
      {
        id: 'stale-draft-future',
        status: 'cancelled',
        updated_at: '2026-01-10T00:00:00.000Z',
        completed_at: '2026-01-10T00:00:00.000Z',
        draft_environment_id: 'draft-d',
        hasPreviousConfiguration: false,
      },
      {
        id: 'previous-config-due',
        status: 'published',
        updated_at: '2025-12-01T00:00:00.000Z',
        completed_at: '2025-12-01T00:00:00.000Z',
        draft_environment_id: null,
        hasPreviousConfiguration: true,
      }
    );

    const indexes = indexDefinitions(schema.cloud_agent_environment_setup_runs);
    const abandonIndex = indexes.get(ABANDON_INDEX);
    const openIndex = indexes.get(OPEN_WITHOUT_DRAFT_INDEX);
    const staleIndex = indexes.get(STALE_DRAFT_INDEX);
    const previousIndex = indexes.get(PREVIOUS_CONFIG_INDEX);
    if (!abandonIndex || !openIndex || !staleIndex || !previousIndex) {
      throw new Error('missing env setup runs retention index');
    }

    expect(planAbandonSweep(abandonIndex, rows, abandonCutoff)).toEqual({ scannedRows: 1 });
    expect(
      bestIndex(indexes, index => planAbandonSweep(index, rows, abandonCutoff).scannedRows)
    ).toBe(ABANDON_INDEX);

    expect(planOpenWithoutDraftSweep(openIndex, rows)).toEqual({ scannedRows: 1 });
    expect(bestIndex(indexes, index => planOpenWithoutDraftSweep(index, rows).scannedRows)).toBe(
      OPEN_WITHOUT_DRAFT_INDEX
    );

    expect(planStaleDraftSweep(staleIndex, rows, staleCutoff)).toEqual({ scannedRows: 1 });
    expect(
      bestIndex(indexes, index => planStaleDraftSweep(index, rows, staleCutoff).scannedRows)
    ).toBe(STALE_DRAFT_INDEX);

    expect(planPreviousConfigurationSweep(previousIndex, rows, previousCutoff)).toEqual({
      scannedRows: 1,
    });
    expect(
      bestIndex(
        indexes,
        index => planPreviousConfigurationSweep(index, rows, previousCutoff).scannedRows
      )
    ).toBe(PREVIOUS_CONFIG_INDEX);
  });
});
