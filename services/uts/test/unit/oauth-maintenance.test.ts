import { is } from 'drizzle-orm';
import { IndexedColumn, getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { applyMigrations } from '../../scripts/migrator';
import { maintainOAuthRows } from '../../src/grants/maintenance';
import { thirdPartyRefreshTokens } from '../../src/db/tables';
import { fakeDatabase } from '../fake-database-support';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexBuildFailureCleanup,
  assertIndexMigrationJournal,
  assertIndexPrunedBeforeRebuild,
  assertMigrationRecorded,
  assertValidIndexesSkipped,
  fakeMigrationClient,
} from './migration-test-support';

const INDEX = 'third_party_refresh_tokens_idle_expires_idx';
const STATEMENT = `CREATE INDEX CONCURRENTLY "${INDEX}" ON "uts"."third_party_refresh_tokens" USING btree ("idle_expires_at");`;
const QUALIFIED = `"uts"."${INDEX}"`;
const MIGRATION_TAG = '0160_third_party_refresh_tokens_idle_expires_idx';
const CUTOFF = "now() - interval '20 minutes'";

function normalizeSql(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function indexedColumns(config: { columns: unknown[] }): string[] {
  return config.columns.map(column => {
    if (!is(column, IndexedColumn) || column.name === undefined) {
      throw new Error('Expected an indexed column');
    }
    return column.name;
  });
}

describe('OAuth row maintenance', () => {
  it('declares the idle expiry index on third_party_refresh_tokens and keeps existing keys', () => {
    const config = getTableConfig(thirdPartyRefreshTokens);
    const index = config.indexes.find(({ config }) => config.name === INDEX)?.config;
    expect(index).toBeDefined();
    expect(index!.unique).toBe(false);
    expect(index!.method).toBe('btree');
    expect(indexedColumns(index!)).toEqual(['idle_expires_at']);
    expect(index!.where).toBeUndefined();

    expect(config.columns.map(column => column.name)).toEqual([
      'family_id',
      'token_hash',
      'issued_at',
      'idle_expires_at',
    ]);
    expect(config.columns.find(column => column.name === 'family_id')?.primary).toBe(true);
    expect(config.uniqueConstraints.map(key => key.getName())).toContain(
      'third_party_refresh_tokens_token_hash_key'
    );
    expect(config.foreignKeys.map(key => key.getName())).toContain(
      'third_party_refresh_tokens_family_id_fkey'
    );
  });

  it('ships a concurrent-index-only migration in the Drizzle journal', async () => {
    await assertIndexMigrationJournal({
      idx: 160,
      tag: MIGRATION_TAG,
      previousIdx: 159,
      statements: [STATEMENT],
    });
  });

  it('runs the index build outside a transaction with lifted timeouts, then records it', async () => {
    const migration = await assertIndexMigrationJournal({
      idx: 160,
      tag: MIGRATION_TAG,
      previousIdx: 159,
      statements: [STATEMENT],
    });
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    assertConcurrentIndexBuildLifecycle({ queries, statements: [STATEMENT], migration, applied });
  });

  it('skips an already-valid index on retry and drops an INVALID one before rebuilding', async () => {
    const migration = await assertIndexMigrationJournal({
      idx: 160,
      tag: MIGRATION_TAG,
      previousIdx: 159,
      statements: [STATEMENT],
    });

    const validRun = fakeMigrationClient({ valid: true });
    await applyMigrations(validRun.client, [migration]);
    assertValidIndexesSkipped(validRun.queries, [STATEMENT], [QUALIFIED]);
    assertMigrationRecorded(validRun.applied, migration);

    const invalidRun = fakeMigrationClient({ valid: false });
    await applyMigrations(invalidRun.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalidRun.queries, QUALIFIED, STATEMENT);
    assertMigrationRecorded(invalidRun.applied, migration);
  });

  it('resets session state and records nothing when the index build fails', async () => {
    const migration = await assertIndexMigrationJournal({
      idx: 160,
      tag: MIGRATION_TAG,
      previousIdx: 159,
      statements: [STATEMENT],
    });
    const { client, queries, applied } = fakeMigrationClient({ failOnCreate: true });

    await expect(applyMigrations(client, [migration])).rejects.toThrow('interrupted index build');

    assertIndexBuildFailureCleanup({ queries, statements: [STATEMENT], applied });
  });

  it('splits expired/revoked refresh tokens into three disjoint indexed branches', async () => {
    const { db, queries } = fakeDatabase(() => []);

    const result = await maintainOAuthRows(db);

    expect(result.map(({ kind }) => kind)).toEqual([
      'blocked_client_families',
      'authorization_codes',
      'third_party_refresh_tokens',
      'third_party_rotated_tokens',
      'revocations',
      'dpop_proofs',
      'backchannel_logout_tokens',
      'pushed_authorization_requests',
    ]);
    const refresh = queries.find(query =>
      query.text.includes('DELETE FROM "uts"."third_party_refresh_tokens"')
    );
    expect(refresh).toBeDefined();
    const text = normalizeSql(refresh!.text);
    const arms = text.split(' UNION ALL ');
    expect(arms).toHaveLength(3);
    const [idleExpired, revokedFuture, expiredFuture] = arms;

    expect(text).not.toContain('MATERIALIZED');
    expect(text).not.toContain('future_tokens');
    expect(text).not.toContain('JOIN LATERAL');
    expect(text).not.toContain(
      `JOIN "uts"."third_party_refresh_tokens" AS ended ON ended.family_id = family.id`
    );
    expect(idleExpired).toBe(
      `DELETE FROM "uts"."third_party_refresh_tokens" AS ended USING ( SELECT candidate.family_id FROM ( SELECT expired.family_id FROM "uts"."third_party_refresh_tokens" AS expired JOIN "uts"."third_party_grant_families" AS family ON family.id = expired.family_id WHERE expired.idle_expires_at <= ${CUTOFF} AND (family.status = 'revoked' OR family.expires_at <= ${CUTOFF})`
    );
    expect(revokedFuture).toContain(
      `SELECT future_token.family_id FROM "uts"."third_party_grant_families" AS family JOIN "uts"."third_party_refresh_tokens" AS future_token ON future_token.family_id = family.id WHERE family.status = 'revoked' AND future_token.idle_expires_at > ${CUTOFF}`
    );
    expect(expiredFuture).toContain(
      `SELECT future_token.family_id FROM "uts"."third_party_grant_families" AS family JOIN "uts"."third_party_refresh_tokens" AS future_token ON future_token.family_id = family.id WHERE family.status = 'active' AND family.expires_at <= ${CUTOFF} AND future_token.idle_expires_at > ${CUTOFF} ) AS candidate`
    );
    expect(revokedFuture).not.toContain('idle_expires_at <=');
    expect(expiredFuture).not.toContain('idle_expires_at <=');
    expect(idleExpired).toContain(
      `WHERE expired.idle_expires_at <= ${CUTOFF} AND (family.status = 'revoked' OR family.expires_at <= ${CUTOFF})`
    );
    expect(revokedFuture).toContain(
      `WHERE family.status = 'revoked' AND future_token.idle_expires_at > ${CUTOFF}`
    );
    expect(expiredFuture).toContain(
      `WHERE family.status = 'active' AND family.expires_at <= ${CUTOFF} AND future_token.idle_expires_at > ${CUTOFF}`
    );
    expect(text).toContain(
      `) AS candidate JOIN "uts"."third_party_refresh_tokens" AS ended ON ended.family_id = candidate.family_id JOIN "uts"."third_party_grant_families" AS family ON family.id = ended.family_id WHERE family.status = 'revoked' OR family.expires_at <= ${CUTOFF} LIMIT $1 FOR UPDATE OF ended SKIP LOCKED ) AS locked WHERE ended.family_id = locked.family_id AND EXISTS ( SELECT 1 FROM "uts"."third_party_grant_families" AS family WHERE family.id = ended.family_id AND (family.status = 'revoked' OR family.expires_at <= ${CUTOFF}) )`
    );
    expect(text.match(/LIMIT \$1/g) ?? []).toHaveLength(1);
    expect(refresh!.params).toEqual([5000]);
  });

  it('counts only unlocked rows toward the refresh token batch limit', async () => {
    const { db, queries } = fakeDatabase(() => []);

    await maintainOAuthRows(db);

    const refresh = queries.find(query =>
      query.text.includes('DELETE FROM "uts"."third_party_refresh_tokens"')
    );
    expect(refresh).toBeDefined();
    const text = normalizeSql(refresh!.text);
    const candidateEnd = text.indexOf(') AS candidate');
    const batchLimit = text.indexOf('LIMIT $1');
    const lockedRows = text.indexOf('FOR UPDATE OF ended SKIP LOCKED');
    expect(candidateEnd).toBeGreaterThan(-1);
    expect(batchLimit).toBeGreaterThan(candidateEnd);
    expect(lockedRows).toBeGreaterThan(batchLimit);
    expect(text.slice(0, candidateEnd)).not.toContain('$1');
    expect(text.indexOf('LIMIT $1', batchLimit + 1)).toBe(-1);
  });

  it('skips locked rows only on mutable OAuth maintenance tables', async () => {
    const { db, queries } = fakeDatabase(() => []);

    await maintainOAuthRows(db);

    const deletion = (table: string) =>
      queries.find(query => query.text.includes(`DELETE FROM "uts"."${table}"`));

    expect(deletion('authorization_codes')?.text).toContain('FOR UPDATE OF stale SKIP LOCKED');
    expect(deletion('third_party_refresh_tokens')?.text).toContain(
      'LIMIT $1\n        FOR UPDATE OF ended SKIP LOCKED'
    );
    expect(deletion('third_party_refresh_tokens')?.text).toContain(
      "WHERE family.status = 'revoked' OR family.expires_at <= now() - interval '20 minutes'"
    );
    expect(deletion('revocations')?.text).toContain('FOR UPDATE OF stale SKIP LOCKED');
    expect(deletion('revocations')?.text).toContain(') AND feed_expires_at < now()');
    expect(deletion('pushed_authorization_requests')?.text).toContain(
      'FOR UPDATE OF stale SKIP LOCKED'
    );

    for (const writeOnce of [
      'third_party_rotated_tokens',
      'dpop_proofs',
      'backchannel_logout_tokens',
    ]) {
      expect(deletion(writeOnce)?.text).not.toContain('FOR UPDATE');
    }
  });
});
