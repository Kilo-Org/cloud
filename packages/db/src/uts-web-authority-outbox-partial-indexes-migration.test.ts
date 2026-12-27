/**
 * Guards the concurrent partial indexes on web_uts_authority.uts_web_authority_outbox
 * that serve foreground claim() retired-row cleanup and exclusive-locked readiness
 * checks. Like `migration-journal.test.ts` this reads generated files and schema
 * definitions only, so it runs without a database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import * as schema from './schema';
import {
  declaredIndexDefinitions,
  getPendingSchemaDiff,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
  type DeclaredIndex,
} from './__tests__/migration-test-helpers';

const MIGRATION_TAG = '0521_uts_web_authority_outbox_partial_indexes';
const RETIRED_INDEX = 'uts_web_authority_outbox_retired_idx';
const READINESS_INDEX = 'uts_web_authority_outbox_readiness_blocking_idx';

const RETIRED_PREDICATE =
  `"web_uts_authority"."uts_web_authority_outbox"."stream" = 'organization' OR ` +
  `"web_uts_authority"."uts_web_authority_outbox"."kind" IN ('membership', 'sso-organization')`;
const READINESS_PREDICATE =
  `NOT (${RETIRED_PREDICATE}) AND ` +
  `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS DISTINCT FROM 'credential_recovery_required'`;

type OutboxRow = {
  stream: string;
  kind: string;
  dead_reason: string | null;
};

function isRetired(row: OutboxRow): boolean {
  return (
    row.stream === 'organization' || row.kind === 'membership' || row.kind === 'sso-organization'
  );
}

function isReadinessBlocking(row: OutboxRow): boolean {
  return !isRetired(row) && row.dead_reason !== 'credential_recovery_required';
}

/**
 * Deterministic structural work model. Each query only scans rows matching its
 * partial index predicate when the matching concurrent index is declared; without
 * it every row in the outbox is visited.
 */
function outboxWork(
  indexes: Map<string, DeclaredIndex>,
  rows: OutboxRow[]
): { retiredCleanup: number; readiness: number } {
  const retiredIndex = indexes.get(RETIRED_INDEX);
  const readinessIndex = indexes.get(READINESS_INDEX);
  const hasRetiredIndex =
    retiredIndex?.concurrently === true &&
    retiredIndex.where?.sql === RETIRED_PREDICATE &&
    retiredIndex.columns.length === 1 &&
    retiredIndex.columns[0] === 'operation_id';
  const hasReadinessIndex =
    readinessIndex?.concurrently === true &&
    readinessIndex.where?.sql === READINESS_PREDICATE &&
    readinessIndex.columns.length === 1 &&
    readinessIndex.columns[0] === 'operation_id';

  const retiredMatches = rows.filter(isRetired).length;
  const readinessMatches = rows.filter(isReadinessBlocking).length;
  return {
    retiredCleanup: hasRetiredIndex ? retiredMatches : rows.length,
    readiness: hasReadinessIndex ? readinessMatches : rows.length,
  };
}

describe('uts_web_authority_outbox partial indexes', () => {
  it('declares both partial indexes as concurrent on operation_id', () => {
    const indexes = declaredIndexDefinitions(schema.uts_web_authority_outbox);

    expect(indexes.get(RETIRED_INDEX)).toEqual({
      columns: ['operation_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: RETIRED_PREDICATE, params: [] },
    });
    expect(indexes.get(READINESS_INDEX)).toEqual({
      columns: ['operation_id'],
      unique: false,
      concurrently: true,
      method: 'btree',
      where: { sql: READINESS_PREDICATE, params: [] },
    });
  });

  it('keeps existing indexes and constraints unchanged', () => {
    const indexes = declaredIndexDefinitions(schema.uts_web_authority_outbox);
    expect(indexes.get('uts_web_authority_outbox_due_idx')).toEqual({
      columns: ['due_at', 'operation_id'],
      unique: false,
      concurrently: false,
      method: 'btree',
      where: {
        sql: `"web_uts_authority"."uts_web_authority_outbox"."dead_reason" IS NULL`,
        params: [],
      },
    });

    const config = getTableConfig(schema.uts_web_authority_outbox);
    expect(config.columns.find(column => column.name === 'operation_id')?.primary).toBe(true);
    expect(config.uniqueConstraints.map(constraint => constraint.name)).toContain(
      'uts_web_authority_outbox_stream_version'
    );
  });

  it('links the generated snapshot to the previous migration and records both indexes', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.idx).toBe(521);
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readSnapshot(previous.idx);
    const currentSnapshot = readSnapshot<{ where?: string; concurrently?: boolean }>(entry.idx);
    expect(currentSnapshot.prevId).toBe(previousSnapshot.id);
    const outboxIndexes =
      currentSnapshot.tables['web_uts_authority.uts_web_authority_outbox']?.indexes ?? {};
    expect(Object.keys(outboxIndexes)).toEqual(
      expect.arrayContaining(['uts_web_authority_outbox_due_idx', RETIRED_INDEX, READINESS_INDEX])
    );
    expect(outboxIndexes[RETIRED_INDEX]?.concurrently).toBe(true);
    expect(outboxIndexes[RETIRED_INDEX]?.where).toBe(RETIRED_PREDICATE);
    expect(outboxIndexes[READINESS_INDEX]?.concurrently).toBe(true);
    expect(outboxIndexes[READINESS_INDEX]?.where).toBe(READINESS_PREDICATE);
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('breaks out retry-safe concurrent index builds with no blocking DDL', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const tokens = sql.split('--> statement-breakpoint').map(token => token.trim());
    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${RETIRED_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${RETIRED_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE ${RETIRED_PREDICATE};`,
      `DROP INDEX CONCURRENTLY IF EXISTS "web_uts_authority"."${READINESS_INDEX}";`,
      `CREATE INDEX CONCURRENTLY "${READINESS_INDEX}" ON "web_uts_authority"."uts_web_authority_outbox" USING btree ("operation_id") WHERE ${READINESS_PREDICATE};`,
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

  it('scans only predicate-matching rows for retired cleanup and readiness checks', () => {
    const deadLetterRows: OutboxRow[] = Array.from({ length: 50_000 }, () => ({
      stream: 'user',
      kind: 'membership-removal',
      dead_reason: 'credential_recovery_required',
    }));
    const rows: OutboxRow[] = [
      ...deadLetterRows,
      { stream: 'organization', kind: 'user', dead_reason: null },
      { stream: 'user', kind: 'membership', dead_reason: null },
      { stream: 'user', kind: 'sso-organization', dead_reason: null },
      { stream: 'user', kind: 'membership-removal', dead_reason: null },
    ];

    const indexes = declaredIndexDefinitions(schema.uts_web_authority_outbox);
    const indexed = outboxWork(indexes, rows);
    const unindexed = outboxWork(new Map(), rows);

    expect(indexed).toEqual({ retiredCleanup: 3, readiness: 1 });
    expect(unindexed).toEqual({ retiredCleanup: rows.length, readiness: rows.length });
    expect(indexed.retiredCleanup).toBeLessThan(unindexed.retiredCleanup / 1000);
    expect(indexed.readiness).toBeLessThan(unindexed.readiness / 1000);

    // Steady state with only credential_recovery_required dead letters: both
    // probes visit zero outbox rows instead of the full table.
    const deadOnly = outboxWork(indexes, deadLetterRows);
    expect(deadOnly).toEqual({ retiredCleanup: 0, readiness: 0 });
  });
});
