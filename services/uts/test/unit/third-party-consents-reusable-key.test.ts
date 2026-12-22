import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DRIZZLE_DIR, applyMigrations } from '../../scripts/migrator';
import {
  assertConcurrentIndexBuildLifecycle,
  assertIndexBuildFailureCleanup,
  assertIndexMigrationJournal,
  assertIndexPrunedBeforeRebuild,
  assertValidIndexesSkipped,
  dropIndexStatement,
  fakeMigrationClient,
  migrationByTag,
} from './migration-test-support';

const REUSABLE_INDEX = 'third_party_consents_active_reusable_key';
const STATIC_INDEX = 'third_party_consents_active_key';
const CREATE_STATEMENT = `CREATE UNIQUE INDEX CONCURRENTLY "${REUSABLE_INDEX}" ON "uts"."third_party_consents" USING btree ("account_id","client_id","org_id","scopes","selected_sso_activation","service_account_id","resources") NULLS NOT DISTINCT WHERE ((status = 'active'::uts.credential_status) AND (requires_review = false));`;
const QUALIFIED = `"uts"."${REUSABLE_INDEX}"`;
const SWAP_TAG = '0155_third_party_consents_reusable_key_swap';
const SHORT_INDEX = `"uts"."${STATIC_INDEX}"`;

describe('third_party_consents reusable active key', () => {
  it('ships a concurrent index build and a NOWAIT-guarded swap in the journal', async () => {
    const build = await assertIndexMigrationJournal({
      idx: 154,
      tag: '0154_third_party_consents_reusable_key',
      previousIdx: 153,
      statements: [CREATE_STATEMENT],
    });
    expect(build.name).toContain('0154_third_party_consents_reusable_key');
    const swap = await migrationByTag(SWAP_TAG);
    const statements = swap.sql
      .split('--> statement-breakpoint')
      .map(statement => statement.trim());
    expect(statements[0]).toBe('SET LOCAL ROLE uts_owner;');
    expect(statements[1]).toContain(
      'LOCK TABLE uts.third_party_consents IN ACCESS EXCLUSIVE MODE NOWAIT'
    );
    expect(statements[1]).toContain('WHEN lock_not_available');
    expect(statements[2]).toBe("SET LOCAL lock_timeout = '5s';");
    expect(statements[3]).toBe(`DROP INDEX uts.${STATIC_INDEX};`);
    expect(statements[4]).toBe(`ALTER INDEX uts.${REUSABLE_INDEX} RENAME TO ${STATIC_INDEX};`);
    expect(build).toBeDefined();
    const journal = JSON.parse(
      await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8')
    ) as {
      entries: {
        idx: number;
        version: string;
        when: number;
        tag: string;
        breakpoints: boolean;
      }[];
    };
    const entry = journal.entries.find(({ idx }) => idx === 155);
    const previous = journal.entries.find(({ idx }) => idx === 154);
    expect(entry).toMatchObject({ idx: 155, version: '7', tag: SWAP_TAG, breakpoints: true });
    expect(previous).toBeDefined();
    expect(entry!.when).toBeGreaterThan(previous!.when);
  });

  it('builds the index concurrently with timeouts lifted and cleans up on failure', async () => {
    const migration = await migrationByTag('0154_third_party_consents_reusable_key');

    const ok = fakeMigrationClient();
    await applyMigrations(ok.client, [migration]);
    assertConcurrentIndexBuildLifecycle({
      queries: ok.queries,
      statements: [CREATE_STATEMENT],
      migration,
      applied: ok.applied,
    });

    const valid = fakeMigrationClient({ valid: true });
    await applyMigrations(valid.client, [migration]);
    assertValidIndexesSkipped(valid.queries, [CREATE_STATEMENT], [QUALIFIED]);

    const invalid = fakeMigrationClient({ valid: false });
    await applyMigrations(invalid.client, [migration]);
    assertIndexPrunedBeforeRebuild(invalid.queries, QUALIFIED, CREATE_STATEMENT);

    const failed = fakeMigrationClient({ failOnCreate: true });
    await expect(applyMigrations(failed.client, [migration])).rejects.toThrow(
      'interrupted index build'
    );
    assertIndexBuildFailureCleanup({
      queries: failed.queries,
      statements: [CREATE_STATEMENT],
      applied: failed.applied,
    });
  });

  it('swaps the built index into place inside a transaction', async () => {
    const migration = await migrationByTag(SWAP_TAG);
    const { client, queries, applied } = fakeMigrationClient();

    await applyMigrations(client, [migration]);

    expect(queries.some(query => query.text === 'BEGIN')).toBe(true);
    expect(queries.some(query => query.text.trim() === dropIndexStatement(SHORT_INDEX))).toBe(
      false
    );
    expect(queries.some(query => query.text.trim() === `DROP INDEX uts.${STATIC_INDEX};`)).toBe(
      true
    );
    expect(
      queries.some(
        query =>
          query.text.trim() === `ALTER INDEX uts.${REUSABLE_INDEX} RENAME TO ${STATIC_INDEX};`
      )
    ).toBe(true);
    expect(applied).toEqual([{ name: migration.name, checksum: migration.checksum }]);
  });
});
