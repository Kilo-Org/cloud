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
import { emailCodes, tickets, webauthnChallenges } from '../../src/db/tables';

const EMAIL_CODE_INDEX = 'email_codes_account_idx';
const WEBAUTHN_INDEX = 'webauthn_challenges_account_idx';
const TICKET_INDEX = 'tickets_account_idx';

const EMAIL_CODE_STATEMENT = `CREATE INDEX CONCURRENTLY "${EMAIL_CODE_INDEX}" ON "uts"."email_codes" USING btree ("account_id") WHERE (account_id IS NOT NULL);`;
const WEBAUTHN_STATEMENT = `CREATE INDEX CONCURRENTLY "${WEBAUTHN_INDEX}" ON "uts"."webauthn_challenges" USING btree ("account_id") WHERE (account_id IS NOT NULL);`;
const TICKET_STATEMENT = `CREATE INDEX CONCURRENTLY "${TICKET_INDEX}" ON "uts"."tickets" USING btree ("account_id");`;
const STATEMENTS = [EMAIL_CODE_STATEMENT, WEBAUTHN_STATEMENT, TICKET_STATEMENT];
const QUALIFIED = [
  `"uts"."${EMAIL_CODE_INDEX}"`,
  `"uts"."${WEBAUTHN_INDEX}"`,
  `"uts"."${TICKET_INDEX}"`,
];

function indexColumns(index: { config: { columns: unknown[] } }): string[] {
  return index.config.columns.map(column => {
    if (!is(column, IndexedColumn)) throw new Error('Expected an indexed column');
    if (column.name === undefined) throw new Error('Expected an indexed column name');
    return column.name;
  });
}

describe('account-deletion cascade FK indexes', () => {
  it('declares the partial account_id indexes on email_codes and webauthn_challenges', () => {
    for (const [table, name] of [
      [emailCodes, EMAIL_CODE_INDEX],
      [webauthnChallenges, WEBAUTHN_INDEX],
    ] as const) {
      const index = getTableConfig(table).indexes.find(({ config }) => config.name === name);
      expect(index).toBeDefined();
      expect(index!.config.unique).toBe(false);
      expect(index!.config.method).toBe('btree');
      expect(indexColumns(index!)).toEqual(['account_id']);
      expect(index!.config.where).toBeDefined();
      expect(JSON.stringify(index!.config.where)).toContain('account_id IS NOT NULL');
    }
  });

  it('declares a non-partial account_id index on tickets', () => {
    const config = getTableConfig(tickets);
    const names = config.indexes.map(({ config }) => config.name);
    expect(names).toContain(TICKET_INDEX);
    expect(names).toContain('tickets_expires_idx');
    const index = config.indexes.find(({ config }) => config.name === TICKET_INDEX)!;
    expect(index.config.unique).toBe(false);
    expect(index.config.method).toBe('btree');
    expect(indexColumns(index)).toEqual(['account_id']);
    expect(index.config.where).toBeUndefined();
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await expectConcurrentIndexMigration({
      idx: 143,
      tag: '0143_account_deletion_cascade_fk_indexes',
      statements: STATEMENTS,
    });
  });

  it('builds all indexes outside a transaction with lifted timeouts', async () => {
    const migration = await loadIndexMigration('0143_account_deletion_cascade_fk_indexes');
    await expectConcurrentIndexRun(migration, STATEMENTS);
  });

  it('skips already-valid indexes and recovers INVALID ones', async () => {
    const migration = await loadIndexMigration('0143_account_deletion_cascade_fk_indexes');

    const validRun = fakeMigrationClient({
      valid: { [QUALIFIED[0]!]: true, [QUALIFIED[1]!]: true, [QUALIFIED[2]!]: true },
    });
    await applyMigrations(validRun.client, [migration]);
    for (const statement of STATEMENTS) {
      expect(validRun.queries.some(query => query.text.trim() === statement)).toBe(false);
    }
    for (const qualified of QUALIFIED) {
      expect(
        validRun.queries.some(
          query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`
        )
      ).toBe(false);
    }

    const invalidRun = fakeMigrationClient({
      valid: { [QUALIFIED[0]!]: true, [QUALIFIED[1]!]: false, [QUALIFIED[2]!]: undefined },
    });
    await applyMigrations(invalidRun.client, [migration]);
    expect(invalidRun.queries.some(query => query.text.trim() === EMAIL_CODE_STATEMENT)).toBe(
      false
    );
    const dropInvalid = invalidRun.queries.findIndex(
      query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[1]!}`
    );
    const webauthnCreate = invalidRun.queries.findIndex(
      query => query.text.trim() === WEBAUTHN_STATEMENT
    );
    expect(dropInvalid).toBeGreaterThan(-1);
    expect(webauthnCreate).toBeGreaterThan(dropInvalid);
    expect(invalidRun.queries.some(query => query.text.trim() === TICKET_STATEMENT)).toBe(true);
    expect(
      invalidRun.queries.some(
        query => query.text === `DROP INDEX CONCURRENTLY IF EXISTS ${QUALIFIED[2]!}`
      )
    ).toBe(false);
  });

  it('records nothing and resets session state when an index build fails', async () => {
    const migration = await loadIndexMigration('0143_account_deletion_cascade_fk_indexes');
    await expectConcurrentIndexBuildFailure(migration, STATEMENTS);
  });
});
