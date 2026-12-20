import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import {
  expectConcurrentIndexBuildFailure,
  expectConcurrentIndexMigration,
  expectConcurrentIndexRun,
  fakeMigrationClient,
  loadIndexMigration,
} from '../migration-index-support';
import { gatePasses, signIns, stepUps } from '../../src/db/tables';

const INDEXES = [
  {
    table: gatePasses,
    name: 'gate_passes_device_session_idx',
    column: 'device_session_id',
    partial: true,
    statement:
      'CREATE INDEX CONCURRENTLY "gate_passes_device_session_idx" ON "uts"."gate_passes" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);',
  },
  {
    table: stepUps,
    name: 'step_ups_device_session_idx',
    column: 'device_session_id',
    partial: true,
    statement:
      'CREATE INDEX CONCURRENTLY "step_ups_device_session_idx" ON "uts"."step_ups" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);',
  },
  {
    table: stepUps,
    name: 'step_ups_passkey_credential_idx',
    column: 'passkey_credential_id',
    partial: false,
    statement:
      'CREATE INDEX CONCURRENTLY "step_ups_passkey_credential_idx" ON "uts"."step_ups" USING btree ("passkey_credential_id");',
  },
  {
    table: signIns,
    name: 'sign_ins_device_session_idx',
    column: 'device_session_id',
    partial: true,
    statement:
      'CREATE INDEX CONCURRENTLY "sign_ins_device_session_idx" ON "uts"."sign_ins" USING btree ("device_session_id") WHERE (device_session_id IS NOT NULL);',
  },
] as const;

type RecordedQuery = { text: string; values?: unknown[] };

function qualified(name: string): string {
  return `"uts"."${name}"`;
}

function validMap(
  valid: (name: string) => boolean | undefined
): Record<string, boolean | undefined> {
  return Object.fromEntries(INDEXES.map(({ name }) => [qualified(name), valid(name)]));
}

function hasQuery(queries: readonly RecordedQuery[], prefix: string): boolean {
  return queries.some(query => query.text.startsWith(prefix));
}

describe('device_session and passkey_credential FK indexes', () => {
  it('declares each non-unique btree FK index on its table', () => {
    for (const expected of INDEXES) {
      const config = getTableConfig(expected.table);
      const index = config.indexes.find(({ config: c }) => c.name === expected.name);
      expect(index, expected.name).toBeDefined();
      const indexConfig = index!.config;
      expect(indexConfig.unique).toBe(false);
      expect(indexConfig.method).toBe('btree');
      const columns = indexConfig.columns.map(column => {
        if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
        return column.name;
      });
      expect(columns).toEqual([expected.column]);
      if (expected.partial) {
        expect(indexConfig.where).toBeDefined();
      } else {
        expect(indexConfig.where).toBeUndefined();
      }
    }
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 142,
      tag: '0142_device_session_and_passkey_fk_indexes',
      statements: INDEXES.map(({ statement }) => statement),
    });
  });

  it('builds every index outside a transaction with lifted timeouts', async () => {
    const migration = await loadIndexMigration('0142_device_session_and_passkey_fk_indexes');
    await expectConcurrentIndexRun(
      migration,
      INDEXES.map(({ statement }) => statement)
    );
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await loadIndexMigration('0142_device_session_and_passkey_fk_indexes');

    const validRun = fakeMigrationClient({ valid: validMap(() => true) });
    await applyMigrations(validRun.client, [migration]);
    expect(hasQuery(validRun.queries, 'CREATE INDEX CONCURRENTLY')).toBe(false);
    expect(hasQuery(validRun.queries, 'DROP INDEX CONCURRENTLY')).toBe(false);

    const invalidRun = fakeMigrationClient({
      valid: validMap(name => name !== 'step_ups_passkey_credential_idx'),
    });
    await applyMigrations(invalidRun.client, [migration]);
    const dropInvalid = invalidRun.queries.findIndex(
      query =>
        query.text === 'DROP INDEX CONCURRENTLY IF EXISTS "uts"."step_ups_passkey_credential_idx"'
    );
    const create = invalidRun.queries.findIndex(
      query => query.text.trim() === INDEXES[2].statement
    );
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(dropInvalid);
  });

  it('records nothing when an index build fails', async () => {
    const migration = await loadIndexMigration('0142_device_session_and_passkey_fk_indexes');
    await expectConcurrentIndexBuildFailure(
      migration,
      INDEXES.map(({ statement }) => statement)
    );
  });
});
