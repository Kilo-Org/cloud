import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { gatePasses, signIns, stepUps } from '../../src/db/tables';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexBuildFailureCleanup,
  assertIndexMigrationJournal,
  assertIndexPrunedBeforeRebuild,
  assertMigrationRecorded,
  assertValidIndexesSkipped,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

const MIGRATION_TAG = '0142_device_session_and_passkey_fk_indexes';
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
const STATEMENTS = INDEXES.map(({ statement }) => statement);
const QUALIFEDS = INDEXES.map(({ name }) => `"uts"."${name}"`);

function qualified(name: string): string {
  return `"uts"."${name}"`;
}

function validMap(
  valid: (name: string) => boolean | undefined
): Record<string, boolean | undefined> {
  return Object.fromEntries(INDEXES.map(({ name }) => [qualified(name), valid(name)]));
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
    await assertIndexMigrationJournal({
      idx: 142,
      tag: MIGRATION_TAG,
      previousIdx: 141,
      statements: STATEMENTS,
    });
  });

  it('builds every index outside a transaction with lifted timeouts', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ valid: validMap(() => undefined) });

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: STATEMENTS, migration, applied });
  });

  it('recovers an INVALID index and leaves an already-valid one alone', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);

    const validRun = fakeMigrationClient({ valid: validMap(() => true) });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, STATEMENTS, QUALIFEDS);
    assertMigrationRecorded(validRun.applied, migration);

    const invalidRun = fakeMigrationClient({
      valid: validMap(name => name !== 'step_ups_passkey_credential_idx'),
    });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(
      invalidRun.queries,
      qualified('step_ups_passkey_credential_idx'),
      INDEXES[2].statement
    );
    assertValidIndexesSkipped(
      invalidRun.queries,
      [INDEXES[0].statement, INDEXES[1].statement, INDEXES[3].statement],
      [QUALIFEDS[0]!, QUALIFEDS[1]!, QUALIFEDS[3]!]
    );
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('records nothing when an index build fails', async () => {
    const migration = await migrationByTag(MIGRATION_TAG);
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: STATEMENTS, applied });
  });
});
