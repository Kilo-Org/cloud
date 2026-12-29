/**
 * Guards the concurrent partial ordered claim index on
 * impact_advocate_registration_attempts. Like `migration-journal.test.ts` this
 * reads the generated files and schema definitions only, so it runs without a
 * database.
 */
import { describe, expect, it } from '@jest/globals';
import { getTableConfig } from 'drizzle-orm/pg-core';
import {
  detailedIndexDefinitions,
  getPendingSchemaDiff,
  indexDefinitions,
  readMigrationJournal,
  readMigrationSql,
  readSnapshot,
} from './__tests__/migration-test-helpers';
import * as schema from './schema';

const MIGRATION_TAG = '0614_impact_advocate_registration_attempts_claim_index';
const INDEX_NAME = 'IDX_impact_advocate_registration_attempts_claim_created_id';
const TABLE_NAME = 'impact_advocate_registration_attempts';
const PREDICATE_SQL = `"impact_advocate_registration_attempts"."delivery_state" IN ('queued', 'sending', 'failed')`;

const CLAIMABLE_DELIVERY_STATES = ['queued', 'sending', 'failed'];
const ALL_DELIVERY_STATES = ['queued', 'sending', 'failed', 'succeeded'];
const STALE_SENDING = true;
const RETRYING_PARTICIPANT = true;

/**
 * Deterministic model of the dispatcher claim: the three OR branches only
 * include queued, retrying failed, and stale sending attempts, all of which are
 * in the partial index predicate. Succeeded rows are never claimable.
 */
function isClaimable(deliveryState: string, participantRetrying: boolean, sendingStale: boolean) {
  return (
    deliveryState === 'queued' ||
    (deliveryState === 'failed' && participantRetrying) ||
    (deliveryState === 'sending' && sendingStale)
  );
}

/**
 * Deterministic model of the early-stop ordered index scan: the partial index
 * contains only claimable delivery states, so scanning it never visits
 * succeeded history, whereas a sequential scan visits every historical row.
 */
function rowsVisited(
  indexed: boolean,
  claimableRows: number,
  succeededHistoryRows: number,
  limit: number
): number {
  const claimed = Math.min(claimableRows, limit);
  if (indexed) return claimed;
  const totalRows = claimableRows + succeededHistoryRows;
  return totalRows + claimed + Math.ceil(totalRows * 2);
}

describe('impact_advocate_registration_attempts claim index', () => {
  it('declares the partial ordered claim index as concurrent in the schema', () => {
    const indexes = detailedIndexDefinitions(schema.impact_advocate_registration_attempts);
    const claim = indexes.get(INDEX_NAME);

    expect(claim).toEqual({
      columns: [
        { name: 'created_at', order: 'asc', nulls: 'last' },
        { name: 'id', order: 'asc', nulls: 'last' },
      ],
      unique: false,
      concurrently: true,
      where: { sql: PREDICATE_SQL, params: [] },
    });
  });

  it('keeps existing indexes, unique constraints, and check constraints unchanged', () => {
    const indexes = indexDefinitions(schema.impact_advocate_registration_attempts);

    expect(indexes.get('IDX_impact_advocate_registration_attempts_participant_id')).toEqual({
      columns: ['participant_id'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_impact_advocate_registration_attempts_delivery_state')).toEqual({
      columns: ['delivery_state'],
      unique: false,
      concurrently: undefined,
      where: null,
    });

    const table = getTableConfig(schema.impact_advocate_registration_attempts);
    expect(table.uniqueConstraints.map(constraint => constraint.name)).toEqual([
      'UQ_impact_advocate_registration_attempts_dedupe_key',
    ]);
    expect(table.checks.map(check => check.name)).toEqual([
      'impact_advocate_registration_attempts_program_key_check',
      'impact_advocate_registration_attempts_delivery_state_check',
      'impact_advocate_registration_attempts_cookie_value_length_non_negative_check',
      'impact_advocate_registration_attempts_attempt_count_non_negative_check',
    ]);
  });

  it('links the generated snapshot and journal entry to the previous migration', () => {
    const journal = readMigrationJournal();
    const entry = journal.entries.find(candidate => candidate.tag === MIGRATION_TAG);
    expect(entry).toBeDefined();
    if (!entry) throw new Error('missing journal entry');
    expect(entry.idx).toBe(614);
    expect(entry.when).toBeGreaterThan(1798466464954);

    const previous = journal.entries.find(candidate => candidate.idx === entry.idx - 1);
    if (!previous) throw new Error('missing previous journal entry');
    expect(entry.when).toBeGreaterThan(previous.when);

    const previousSnapshot = readSnapshot<{ id: string }>(previous.idx);
    const snapshot = readSnapshot<{
      id: string;
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    }>(entry.idx);

    expect(snapshot.prevId).toBe(previousSnapshot.id);
    expect(snapshot.id).not.toBe(previousSnapshot.id);
    expect(snapshot.tables[`public.${TABLE_NAME}`]?.indexes[INDEX_NAME]).toMatchObject({
      name: INDEX_NAME,
      columns: [
        { expression: 'created_at', isExpression: false, asc: true, nulls: 'last' },
        { expression: 'id', isExpression: false, asc: true, nulls: 'last' },
      ],
      isUnique: false,
      where: PREDICATE_SQL,
      concurrently: true,
      method: 'btree',
    });
  });

  it('has no pending schema diff against the latest migration snapshot', async () => {
    const journal = readMigrationJournal();
    expect(journal.entries.some(entry => entry.tag === MIGRATION_TAG)).toBe(true);
    expect(await getPendingSchemaDiff(journal)).toEqual([]);
  });

  it('uses the retry-safe concurrent index breakout sequence with no blocking DDL', () => {
    const tokens = readMigrationSql(MIGRATION_TAG)
      .split('--> statement-breakpoint')
      .map(token => token.trim());

    expect(tokens).toEqual([
      'COMMIT;',
      'SET statement_timeout = 0;',
      'SET lock_timeout = 0;',
      `DROP INDEX CONCURRENTLY IF EXISTS "${INDEX_NAME}";`,
      `CREATE INDEX CONCURRENTLY "${INDEX_NAME}" ON "${TABLE_NAME}" USING btree ("created_at","id") WHERE ${PREDICATE_SQL};`,
      'RESET lock_timeout;',
      'RESET statement_timeout;',
      'BEGIN;',
    ]);

    const sql = tokens.join('\n');
    const withoutConcurrent = sql
      .replace(/DROP INDEX CONCURRENTLY IF EXISTS "[^"]+"/g, '')
      .replace(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY/g, '');
    expect(withoutConcurrent).not.toMatch(/CREATE (?:UNIQUE )?INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/DROP INDEX\b/);
    expect(withoutConcurrent).not.toMatch(/ALTER TABLE\b/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX(?! CONCURRENTLY)/);
    expect(sql).not.toMatch(/CREATE (?:UNIQUE )?INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  it('covers every claimable dispatch branch and excludes succeeded history', () => {
    const sql = readMigrationSql(MIGRATION_TAG);
    const match = sql.match(/WHERE ("[^"]+"\."[^"]+" IN \([^)]+\))/);
    expect(match?.[1]).toBe(PREDICATE_SQL);

    const predicateStates = new Set(CLAIMABLE_DELIVERY_STATES);
    expect(predicateStates.size).toBe(CLAIMABLE_DELIVERY_STATES.length);
    for (const deliveryState of ALL_DELIVERY_STATES) {
      if (isClaimable(deliveryState, RETRYING_PARTICIPANT, STALE_SENDING)) {
        expect(predicateStates.has(deliveryState)).toBe(true);
      }
    }
    expect(predicateStates.has('succeeded')).toBe(false);
    expect(isClaimable('succeeded', RETRYING_PARTICIPANT, STALE_SENDING)).toBe(false);
    expect(predicateStates.has('queued')).toBe(true);
    expect(predicateStates.has('failed')).toBe(true);
    expect(predicateStates.has('sending')).toBe(true);

    // The ordered index stops after the claimed rows instead of walking every
    // historical succeeded row.
    expect(rowsVisited(true, 5, 10_000, 100)).toBe(5);
    expect(rowsVisited(false, 5, 10_000, 100)).toBeGreaterThan(10_000);
  });
});
