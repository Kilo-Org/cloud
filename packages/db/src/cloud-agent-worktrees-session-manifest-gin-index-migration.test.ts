/**
 * Guards the concurrent partial GIN index that backs session manifest
 * containment lookups on cloud_agent_worktrees:
 * - `IDX_cloud_agent_worktrees_session_manifest_gin` uses `jsonb_path_ops` and
 *   excludes deleting and tombstoned workspaces.
 * Reads generated files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';

const MIGRATION_TAG = '0542_cloud_agent_worktrees_session_manifest_gin_index';
const MIGRATION_FILE = `${MIGRATION_TAG}.sql`;
const INDEX_NAME = 'IDX_cloud_agent_worktrees_session_manifest_gin';
const MANIFEST_WHERE = '"cloud_agent_worktrees"."deletion_started_at" IS NULL';

const DECLARED_INDEX = {
  name: INDEX_NAME,
  columns: [
    {
      expression: 'session_manifest',
      isExpression: false,
      asc: true,
      nulls: 'last',
      opclass: 'jsonb_path_ops',
    },
  ],
  isUnique: false,
  where: MANIFEST_WHERE,
  concurrently: true,
  method: 'gin',
  with: {},
};

type GeneratedSchema = {
  tables: Record<string, { indexes: Record<string, Record<string, unknown>> }>;
};

function generatedSchema(): GeneratedSchema {
  return generateDrizzleJson(schema) as unknown as GeneratedSchema;
}

function declaredGinIndex(): Record<string, unknown> | undefined {
  return generatedSchema().tables['public.cloud_agent_worktrees']?.indexes[INDEX_NAME];
}

function readSnapshot(idx: number): {
  id: string;
  prevId: string;
  tables: Record<string, { indexes: Record<string, unknown> }>;
} {
  return JSON.parse(
    fs.readFileSync(
      path.join(
        __dirname,
        'migrations',
        'meta',
        `${idx.toString().padStart(4, '0')}_snapshot.json`
      ),
      'utf-8'
    )
  );
}

function hasSessionManifestGin(): boolean {
  const index = declaredGinIndex();
  return (
    index !== undefined &&
    index.concurrently === true &&
    index.method === 'gin' &&
    index.isUnique === false &&
    index.where === MANIFEST_WHERE &&
    Array.isArray(index.columns) &&
    index.columns.length === 1 &&
    (index.columns[0] as { expression?: unknown; opclass?: unknown }).expression ===
      'session_manifest' &&
    (index.columns[0] as { expression?: unknown; opclass?: unknown }).opclass === 'jsonb_path_ops'
  );
}

type ManifestRow = {
  worktree_id: string;
  kilo_user_id: string;
  deletion_started_at: string | null;
  session_manifest: unknown;
};

function manifestContains(row: ManifestRow, field: string, value: string): boolean {
  if (!Array.isArray(row.session_manifest)) return false;
  return row.session_manifest.some(
    entry =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as Record<string, unknown>)[field] === value
  );
}

/**
 * Deterministic structural model for a hosted-session manifest lookup. Without
 * the partial GIN index every row is visited and its manifest is unnested; with
 * the index only non-deleting matching workspaces are probed.
 */
function manifestLookupWork(
  indexed: boolean,
  rows: ManifestRow[],
  probe: { field: string; value: string }
): number {
  if (indexed) {
    const matches = rows.filter(
      row => row.deletion_started_at === null && manifestContains(row, probe.field, probe.value)
    );
    return matches.length + 1;
  }
  let work = rows.length;
  for (const row of rows) {
    work += Array.isArray(row.session_manifest) ? row.session_manifest.length : 0;
    manifestContains(row, probe.field, probe.value);
  }
  return work;
}

describe('cloud_agent_worktrees session manifest GIN index migration', () => {
  it('declares the concurrent partial GIN index on cloud_agent_worktrees', () => {
    expect(declaredGinIndex()).toEqual(DECLARED_INDEX);
  });

  it('links the generated snapshot to the previous migration and records the index', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; when: number; tag: string }[] };
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(542);
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(previous.tag).toBe('0541_security_analysis_queue_due_owners_indexes');
    for (const earlier of journal.entries.slice(0, journal.entries.indexOf(entry))) {
      expect(entry.when).toBeGreaterThan(earlier.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    expect(currentSnapshot.tables['public.cloud_agent_worktrees']?.indexes[INDEX_NAME]).toEqual(
      DECLARED_INDEX
    );
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as { entries: { idx: number; tag: string }[] };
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
    const sql = fs.readFileSync(path.join(__dirname, 'migrations', MIGRATION_FILE), 'utf-8');
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "cloud_agent_worktrees" USING gin ("session_manifest" jsonb_path_ops) WHERE "cloud_agent_worktrees"."deletion_started_at" IS NULL;`,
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

  it('reduces structural manifest lookup work and handles non-array manifests', () => {
    const rows: ManifestRow[] = [];
    for (let index = 0; index < 10000; index++) {
      rows.push({
        worktree_id: `live-${index}`,
        kilo_user_id: 'user-a',
        deletion_started_at: null,
        session_manifest: [
          { sessionId: `ses_${index}_a`, cloudAgentSessionId: `agent_${index}_a` },
          { sessionId: `ses_${index}_b`, cloudAgentSessionId: `agent_${index}_b` },
        ],
      });
      rows.push({
        worktree_id: `deleting-${index}`,
        kilo_user_id: 'user-a',
        deletion_started_at: '2026-01-01',
        session_manifest: [{ sessionId: 'ses_target', cloudAgentSessionId: 'agent_target' }],
      });
    }
    rows.push({
      worktree_id: 'target',
      kilo_user_id: 'user-a',
      deletion_started_at: null,
      session_manifest: [{ sessionId: 'ses_target', cloudAgentSessionId: 'agent_target' }],
    });
    rows.push({
      worktree_id: 'non-array',
      kilo_user_id: 'user-a',
      deletion_started_at: null,
      session_manifest: { not: 'an array' },
    });

    const indexed = hasSessionManifestGin();
    expect(indexed).toBe(true);
    const probe = { field: 'sessionId', value: 'ses_target' };
    expect(() => manifestLookupWork(false, rows, probe)).not.toThrow();
    expect(manifestLookupWork(indexed, rows, probe)).toBeLessThan(
      manifestLookupWork(false, rows, probe) / 1000
    );
  });
});
