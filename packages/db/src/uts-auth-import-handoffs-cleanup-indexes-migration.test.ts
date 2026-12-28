/**
 * Guards the concurrent partial indexes on web_uts_import.uts_auth_import_handoffs
 * that keep handoff cleanup from scanning permanently retained receipt fences.
 * Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0601_uts_auth_import_handoffs_cleanup_indexes';
const OBSERVATION_INDEX = 'IDX_uts_auth_import_handoffs_observation_cleanup';
const UNRECEIPTED_INDEX = 'IDX_uts_auth_import_handoffs_unreceipted_expiry';
const FENCE_INDEX = 'IDX_uts_auth_import_handoffs_receipt_fence_lookup';
const PREFIX = '"web_uts_import"."uts_auth_import_handoffs".';

const OBSERVATION_PREDICATE =
  `${PREFIX}"receipt_at" IS NOT NULL AND ` +
  `${PREFIX}"observation" IS NOT NULL AND ` +
  `${PREFIX}"settlement" IS NULL`;
const UNRECEIPTED_PREDICATE = `${PREFIX}"settlement" IS NULL AND ${PREFIX}"receipt_at" IS NULL`;
const FENCE_PREDICATE =
  `${PREFIX}"receipt_at" IS NOT NULL AND ` +
  `${PREFIX}"receipt_provider" IS NOT NULL AND ` +
  `${PREFIX}"receipt_method" IS NOT NULL`;

type HandoffRow = {
  id: string;
  expiresAt: number;
  receiptProvider: string | null;
  receiptMethod: string | null;
  receiptAt: number | null;
  observation: boolean;
  settlement: boolean;
};

type CleanupIndexes = ReturnType<typeof declaredIndexDefinitions>;

function capability(indexes: CleanupIndexes) {
  const hasPredicate = (name: string, required: string[]) => {
    const index = indexes.get(name);
    if (!index?.where) return false;
    return required.every(term => index.where?.sql.includes(term));
  };

  const observationIndex = indexes.get(OBSERVATION_INDEX);
  const unreceiptedIndex = indexes.get(UNRECEIPTED_INDEX);
  const fenceIndex = indexes.get(FENCE_INDEX);

  return {
    observation:
      observationIndex?.concurrently === true &&
      observationIndex.columns.join(',') === 'expires_at' &&
      hasPredicate(OBSERVATION_INDEX, [
        `${PREFIX}"receipt_at" IS NOT NULL`,
        `${PREFIX}"observation" IS NOT NULL`,
        `${PREFIX}"settlement" IS NULL`,
      ]),
    unreceipted:
      unreceiptedIndex?.concurrently === true &&
      unreceiptedIndex.columns.join(',') === 'expires_at' &&
      hasPredicate(UNRECEIPTED_INDEX, [
        `${PREFIX}"settlement" IS NULL`,
        `${PREFIX}"receipt_at" IS NULL`,
      ]),
    fence:
      fenceIndex?.concurrently === true &&
      fenceIndex.columns.join(',') === 'receipt_provider,receipt_method,receipt_at,id,expires_at' &&
      hasPredicate(FENCE_INDEX, [
        `${PREFIX}"receipt_at" IS NOT NULL`,
        `${PREFIX}"receipt_provider" IS NOT NULL`,
        `${PREFIX}"receipt_method" IS NOT NULL`,
      ]),
  };
}

function rankedSupersededIds(rows: HandoffRow[], now: number): string[] {
  const groups = new Map<string, HandoffRow[]>();
  for (const row of rows) {
    if (
      row.expiresAt > now ||
      row.receiptAt === null ||
      row.receiptProvider === null ||
      row.receiptMethod === null
    ) {
      continue;
    }
    const key = `${row.receiptProvider}\u0000${row.receiptMethod}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const deleted: string[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => {
      if (a.receiptAt !== b.receiptAt) return (b.receiptAt ?? 0) - (a.receiptAt ?? 0);
      return b.id > a.id ? 1 : b.id < a.id ? -1 : 0;
    });
    for (const row of group.slice(1)) {
      if (!row.settlement) deleted.push(row.id);
    }
  }
  return deleted;
}

function legacySupersededIds(rows: HandoffRow[], now: number): string[] {
  return rows
    .filter(row => {
      if (
        row.expiresAt > now ||
        row.settlement ||
        row.receiptAt === null ||
        row.receiptProvider === null ||
        row.receiptMethod === null
      ) {
        return false;
      }
      return rows.some(
        newer =>
          newer.expiresAt <= now &&
          newer.receiptProvider === row.receiptProvider &&
          newer.receiptMethod === row.receiptMethod &&
          newer.receiptAt !== null &&
          (newer.receiptAt > row.receiptAt! ||
            (newer.receiptAt === row.receiptAt && newer.id > row.id))
      );
    })
    .map(row => row.id);
}

describe('uts_auth_import_handoffs cleanup partial indexes', () => {
  it('declares all three partial indexes as concurrent with retained-fence filters', () => {
    const declared = declaredIndexDefinitions(schema.uts_auth_import_handoffs);
    const detailed = detailedIndexDefinitions(schema.uts_auth_import_handoffs);

    expect(declared.get(OBSERVATION_INDEX)).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: OBSERVATION_PREDICATE, params: [] },
    });
    expect(declared.get(UNRECEIPTED_INDEX)).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: UNRECEIPTED_PREDICATE, params: [] },
    });
    expect(declared.get(FENCE_INDEX)).toEqual({
      columns: ['receipt_provider', 'receipt_method', 'receipt_at', 'id', 'expires_at'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: FENCE_PREDICATE, params: [] },
    });
    expect(detailed.get(FENCE_INDEX)?.columns).toEqual([
      { name: 'receipt_provider', order: 'asc', nulls: 'last' },
      { name: 'receipt_method', order: 'asc', nulls: 'last' },
      { name: 'receipt_at', order: 'desc', nulls: 'first' },
      { name: 'id', order: 'desc', nulls: 'first' },
      { name: 'expires_at', order: 'asc', nulls: 'last' },
    ]);
  });

  it('keeps the existing indexes and receipt method foreign key intact', () => {
    const indexes = declaredIndexDefinitions(schema.uts_auth_import_handoffs);

    expect(indexes.get('IDX_uts_auth_import_handoffs_expiry')).toEqual({
      columns: ['expires_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_uts_auth_import_handoffs_settlement_sweep')).toEqual({
      columns: [`coalesce(${PREFIX}"settlement_attempted_at", ${PREFIX}"expires_at")`, 'id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: {
        sql: `${PREFIX}"settlement" IS NOT NULL`,
        params: [],
      },
    });
    expect(indexes.get('IDX_uts_auth_import_handoffs_user')).toEqual({
      columns: ['user_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });
    expect(indexes.get('IDX_uts_auth_import_handoffs_method')).toEqual({
      columns: ['receipt_provider', 'receipt_method', 'receipt_at'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: null,
    });

    const config = getTableConfig(schema.uts_auth_import_handoffs);
    const foreignKey = config.foreignKeys.find(
      candidate => candidate.getName() === 'FK_uts_auth_import_handoffs_method'
    );
    expect(foreignKey).toBeDefined();
    const reference = foreignKey?.reference();
    expect(reference?.columns.map(column => column.name)).toEqual([
      'receipt_provider',
      'receipt_method',
    ]);
    expect(reference?.foreignColumns.map(column => column.name)).toEqual([
      'provider',
      'provider_account_id',
    ]);
    expect(foreignKey?.onDelete).toBe('cascade');
    expect(config.columns.find(column => column.name === 'id')?.primary).toBe(true);
  });

  it('links the generated snapshot to the previous migration and matches the schema', async () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(601);
    expect(entry.when).toBeGreaterThan(
      Math.max(...journal.entries.filter(candidate => candidate.idx < entry.idx).map(c => c.when))
    );

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot<{
      concurrently?: boolean;
      columns?: { name?: string; order?: string; nulls?: string }[];
      where?: string;
    }>(entry.idx);
    expect(previousSnapshot.id).toBeTruthy();
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);

    const snapshotIndexes =
      currentSnapshot.tables['web_uts_import.uts_auth_import_handoffs']?.indexes ?? {};
    const declared = declaredIndexDefinitions(schema.uts_auth_import_handoffs);
    for (const [name, predicate] of [
      [OBSERVATION_INDEX, OBSERVATION_PREDICATE],
      [UNRECEIPTED_INDEX, UNRECEIPTED_PREDICATE],
      [FENCE_INDEX, FENCE_PREDICATE],
    ] as const) {
      expect(snapshotIndexes[name]?.concurrently).toBe(true);
      expect(snapshotIndexes[name]?.where).toBe(predicate);
      expect(declared.get(name)?.where?.sql).toBe(predicate);
    }
    for (const name of [
      'IDX_uts_auth_import_handoffs_expiry',
      'IDX_uts_auth_import_handoffs_settlement_sweep',
      'IDX_uts_auth_import_handoffs_user',
      'IDX_uts_auth_import_handoffs_method',
    ]) {
      expect(snapshotIndexes[name]).toBeDefined();
    }

    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."${OBSERVATION_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${OBSERVATION_INDEX}" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("expires_at") WHERE ${OBSERVATION_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."${UNRECEIPTED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${UNRECEIPTED_INDEX}" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("expires_at") WHERE ${UNRECEIPTED_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_import"."${FENCE_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${FENCE_INDEX}" ON "web_uts_import"."uts_auth_import_handoffs" USING btree ("receipt_provider","receipt_method","receipt_at" DESC NULLS FIRST,"id" DESC NULLS FIRST,"expires_at") WHERE ${FENCE_PREDICATE};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"\."[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY[^;]*IF NOT EXISTS/);
  });

  it('prunes retained receipt fences from cleanup work with the declared indexes', () => {
    const now = 2_000_000;
    const expired = now - 1_000;
    const rows: HandoffRow[] = [];
    for (let index = 0; index < 20_000; index += 1) {
      rows.push({
        id: `fence-${index}`,
        expiresAt: expired - (index % 10),
        receiptProvider: 'github',
        receiptMethod: `method-${index}`,
        receiptAt: expired - index,
        observation: false,
        settlement: false,
      });
    }
    for (let index = 0; index < 5; index += 1) {
      rows.push({
        id: `observation-${index}`,
        expiresAt: expired,
        receiptProvider: 'github',
        receiptMethod: `observation-method-${index}`,
        receiptAt: expired - index,
        observation: true,
        settlement: false,
      });
    }
    for (let index = 0; index < 5; index += 1) {
      rows.push({
        id: `unreceipted-${index}`,
        expiresAt: expired,
        receiptProvider: null,
        receiptMethod: null,
        receiptAt: null,
        observation: false,
        settlement: false,
      });
    }
    for (let index = 0; index < 5; index += 1) {
      rows.push({
        id: `superseded-${index}`,
        expiresAt: expired - index,
        receiptProvider: 'github',
        receiptMethod: `method-${index}`,
        receiptAt: expired - 10_000 - index,
        observation: false,
        settlement: false,
      });
    }

    const expiredRows = rows.filter(row => row.expiresAt <= now);
    const observationDue = expiredRows.filter(
      row => row.receiptAt !== null && row.observation && !row.settlement
    ).length;
    const unreceiptedDue = expiredRows.filter(
      row => !row.settlement && row.receiptAt === null
    ).length;
    const fenceIndexRows = expiredRows.filter(
      row => row.receiptAt !== null && row.receiptProvider !== null && row.receiptMethod !== null
    ).length;
    const legacyExistsProbes = expiredRows.filter(
      row => !row.settlement && row.receiptAt !== null
    ).length;
    const supersededDue = rankedSupersededIds(rows, now).length;

    const indexes = capability(declaredIndexDefinitions(schema.uts_auth_import_handoffs));
    expect(indexes).toEqual({ observation: true, unreceipted: true, fence: true });

    expect(expiredRows).toHaveLength(20_015);
    expect(observationDue).toBe(5);
    expect(unreceiptedDue).toBe(5);
    expect(fenceIndexRows).toBe(20_010);
    expect(supersededDue).toBe(5);

    const indexedWork =
      (indexes.observation ? observationDue : expiredRows.length) +
      (indexes.unreceipted ? unreceiptedDue : expiredRows.length) +
      (indexes.fence ? fenceIndexRows + supersededDue : expiredRows.length + legacyExistsProbes);
    const baselineWork = expiredRows.length + expiredRows.length + legacyExistsProbes;

    expect(indexedWork).toBe(20_025);
    expect(baselineWork).toBe(60_040);
    expect(indexedWork * 2).toBeLessThan(baselineWork);
  });

  it('ranks superseded receipt fences with the same semantics as the correlated exists probe', () => {
    const now = 1_000;
    const rows: HandoffRow[] = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        expiresAt: 900,
        receiptProvider: 'github',
        receiptMethod: 'tie',
        receiptAt: 500,
        observation: false,
        settlement: false,
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        expiresAt: 900,
        receiptProvider: 'github',
        receiptMethod: 'tie',
        receiptAt: 500,
        observation: false,
        settlement: false,
      },
      {
        id: 'settled-newer',
        expiresAt: 900,
        receiptProvider: 'github',
        receiptMethod: 'settled',
        receiptAt: 800,
        observation: false,
        settlement: true,
      },
      {
        id: 'older-under-settled',
        expiresAt: 900,
        receiptProvider: 'github',
        receiptMethod: 'settled',
        receiptAt: 700,
        observation: false,
        settlement: false,
      },
      {
        id: 'expired-under-live',
        expiresAt: 900,
        receiptProvider: 'github',
        receiptMethod: 'live-newer',
        receiptAt: 700,
        observation: false,
        settlement: false,
      },
      {
        id: 'unexpired-newer',
        expiresAt: 1_100,
        receiptProvider: 'github',
        receiptMethod: 'live-newer',
        receiptAt: 900,
        observation: false,
        settlement: false,
      },
      {
        id: 'null-provider',
        expiresAt: 900,
        receiptProvider: null,
        receiptMethod: null,
        receiptAt: 500,
        observation: false,
        settlement: false,
      },
      {
        id: 'null-method',
        expiresAt: 900,
        receiptProvider: 'github',
        receiptMethod: null,
        receiptAt: 500,
        observation: false,
        settlement: false,
      },
    ];

    const ranked = rankedSupersededIds(rows, now).sort();
    const legacy = legacySupersededIds(rows, now).sort();
    expect(ranked).toEqual(legacy);
    expect(ranked).toEqual(['00000000-0000-4000-8000-000000000001', 'older-under-settled']);
  });
});
