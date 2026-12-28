/**
 * Guards the concurrent partial index on agent_briefing_snapshots(generation_id)
 * that backs the usage receipt lookup in recordBriefingUsage. Reads generated
 * files and schema definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0610_agent_briefing_snapshots_generation_id_index';
const INDEX_NAME = 'agent_briefing_snapshots_generation_id';
const WHERE_SQL = '"agent_briefing_snapshots"."generation_id" is not null';

type SnapshotRow = {
  id: string;
  kilo_user_id: string;
  organization_id: string | null;
  generation_id: string | null;
};

type DeclaredIndexMap = ReturnType<typeof declaredIndexDefinitions>;

function matchingRowsForUsageReceipt(
  indexes: DeclaredIndexMap,
  rows: SnapshotRow[],
  query: { generationId: string; kiloUserId: string; organizationId?: string }
): SnapshotRow[] {
  const index = indexes.get(INDEX_NAME);
  const usesGenerationIndex =
    index?.concurrently === true &&
    index.unique === false &&
    index.where?.sql === WHERE_SQL &&
    index.columns.join(',') === 'generation_id';

  if (!usesGenerationIndex) {
    return rows.filter(row => row.kilo_user_id === query.kiloUserId);
  }

  return rows.filter(
    row =>
      row.generation_id !== null &&
      row.generation_id === query.generationId &&
      row.kilo_user_id === query.kiloUserId &&
      (query.organizationId === undefined
        ? row.organization_id === null
        : row.organization_id === query.organizationId)
  );
}

function buildRows(): SnapshotRow[] {
  const rows: SnapshotRow[] = [];
  const kiloUserId = 'user-1';
  // User history without generation ids dominates the table.
  for (let index = 0; index < 1000; index++) {
    rows.push({
      id: `unclaimed-${index}`,
      kilo_user_id: kiloUserId,
      organization_id: null,
      generation_id: null,
    });
  }
  // Other users' claimed rows share the generation id shape.
  for (let index = 0; index < 1000; index++) {
    rows.push({
      id: `other-user-${index}`,
      kilo_user_id: `other-user-${index}`,
      organization_id: `org-${index}`,
      generation_id: `gen-${index}`,
    });
  }
  rows.push(
    {
      id: 'personal-target',
      kilo_user_id: kiloUserId,
      organization_id: null,
      generation_id: 'gen-target',
    },
    {
      id: 'org-target',
      kilo_user_id: kiloUserId,
      organization_id: 'org-target',
      generation_id: 'gen-target',
    }
  );
  return rows;
}

describe('agent_briefing_snapshots generation_id index migration', () => {
  it('declares a non-unique concurrent partial index on generation_id', () => {
    const indexes = declaredIndexDefinitions(schema.agent_briefing_snapshots);

    expect(indexes.get(INDEX_NAME)).toEqual({
      columns: ['generation_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: WHERE_SQL, params: [] },
    });
  });

  it('leaves all existing agent_briefing_snapshots indexes untouched', () => {
    const indexes = declaredIndexDefinitions(schema.agent_briefing_snapshots);

    expect(indexes.get('agent_briefing_snapshots_window')).toEqual({
      columns: ['kilo_user_id', 'context_key', 'local_date'],
      unique: true,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('agent_briefing_snapshots_user_history')).toEqual({
      columns: ['kilo_user_id', 'cutoff_at', 'id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('agent_briefing_snapshots_job_due')).toEqual({
      columns: ['job_due_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('agent_briefing_snapshots_expiry')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('agent_briefing_snapshots_charge_due')).toEqual({
      columns: ['next_charge_check_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('agent_briefing_snapshots_notification_due')).toEqual({
      columns: ['morning_end_at', 'cutoff_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: { sql: '"agent_briefing_snapshots"."notification_sent_at" is null', params: [] },
    });
    expect(indexes.get('agent_briefing_snapshots_running_deadline')).toEqual({
      columns: ['generation_deadline_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: {
        sql: '"agent_briefing_snapshots"."summary"->>\'status\' = \'running\'',
        params: [],
      },
    });
    expect(indexes.size).toBe(8);
  });

  it('chains the journal and snapshot and has no pending schema diff', async () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(610);

    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    expect(previous).toMatchObject({
      idx: 609,
      tag: '0609_internal_read_proxy_revocations_pending_index',
    });
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(1798462464954);
    expect(entry.when).toBeGreaterThan(previous.when);
    for (const candidate of journal.entries.slice(0, -1)) {
      expect(entry.when).toBeGreaterThan(candidate.when);
    }

    const previousSnapshot = readSnapshot(previous.idx);
    const snapshot = readSnapshot(entry.idx);
    expect(snapshot.id).toBe('00000000-0000-4000-8000-000000000610');
    expect(snapshot.prevId).toBe('00000000-0000-4000-8000-000000000609');
    expect(snapshot.prevId).toBe(previousSnapshot.id);
    const indexes = snapshot.tables['public.agent_briefing_snapshots']?.indexes;
    expect(indexes?.[INDEX_NAME]).toMatchObject({
      name: INDEX_NAME,
      isUnique: false,
      where: WHERE_SQL,
      concurrently: true,
      columns: [{ expression: 'generation_id', isExpression: false }],
    });

    await expect(getPendingSchemaDiff()).resolves.toEqual([]);
  });

  it('builds the concurrent index retry-safely with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "agent_briefing_snapshots" USING btree ("generation_id") WHERE ${WHERE_SQL};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    expect(sql).not.toMatch(/CREATE INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toContain('IF NOT EXISTS');
    expect(sql).not.toMatch(/\b(DROP|ALTER) TABLE\b/i);
  });

  it('serves the receipt lookup by generation id while excluding null rows', () => {
    const indexes = declaredIndexDefinitions(schema.agent_briefing_snapshots);
    const rows = buildRows();

    const personal = matchingRowsForUsageReceipt(indexes, rows, {
      generationId: 'gen-target',
      kiloUserId: 'user-1',
    });
    expect(personal.map(row => row.id)).toEqual(['personal-target']);

    const organization = matchingRowsForUsageReceipt(indexes, rows, {
      generationId: 'gen-target',
      kiloUserId: 'user-1',
      organizationId: 'org-target',
    });
    expect(organization.map(row => row.id)).toEqual(['org-target']);

    const tenantMismatch = matchingRowsForUsageReceipt(indexes, rows, {
      generationId: 'gen-target',
      kiloUserId: 'user-1',
      organizationId: 'org-other',
    });
    expect(tenantMismatch).toEqual([]);

    // Rows with generation_id IS NULL are not part of the partial index.
    const index = indexes.get(INDEX_NAME);
    expect(index?.where?.sql).toBe(WHERE_SQL);
    expect(rows.filter(row => row.generation_id !== null)).toHaveLength(1002);
  });

  it('keeps recordBriefingUsage comparing generation_id directly with eq', () => {
    const sourcePath = path.join(
      __dirname,
      '..',
      '..',
      'web-shared',
      'src',
      'lib',
      'agent-briefing-usage.ts'
    );
    const source = fs.readFileSync(sourcePath, 'utf-8');
    expect(source).toContain('eq(agent_briefing_snapshots.generation_id, input.generationId)');
  });
});
