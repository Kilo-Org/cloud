import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { applyMigrations, loadMigrations } from '../../scripts/migrator';
import { maintainRows } from '../../src/audit/outbox';
import { IdentityStore } from '../../src/db/client';
import { TestDatabase, renewWebReadiness } from './harness';

it.each([
  ['fresh', 'old'],
  ['fresh', 'new'],
  ['upgraded', 'old'],
  ['upgraded', 'new'],
] satisfies ['fresh' | 'upgraded', 'old' | 'new'][])(
  'reaps unlocked stale attempts without waiting for an expired import (%s database, %s writer)',
  async (mode, arm) => {
    const db = await TestDatabase.create(mode === 'fresh' ? 'template' : 'empty');
    try {
      const upgrade = mode === 'upgraded' ? await loadMigrations() : undefined;
      const migrationIndex = upgrade?.findIndex(({ name }) =>
        name.endsWith('_bound_guided_import.sql')
      );
      const predecessor = upgrade?.slice(0, migrationIndex);
      const admin = await db.connect();
      if (predecessor) {
        expect(migrationIndex).toBeGreaterThan(0);
        await applyMigrations(admin, predecessor);
      }

      const owner = await db.connectAsOwner();
      const stale = randomUUID();
      await owner.query(
        `INSERT INTO uts.guided_provider_attempts
          (environment, intent_id, provider, registration, launch_hash, expires_at)
        VALUES ('development', $1, 'openai', 'fixture', $2, now() - interval '1 minute')`,
        [stale, randomBytes(32)]
      );
      if (upgrade && predecessor && migrationIndex !== undefined) {
        expect(await applyMigrations(admin, upgrade.slice(0, migrationIndex + 1))).toEqual({
          applied: [upgrade[migrationIndex]?.name],
          alreadyApplied: predecessor.map(({ name }) => name),
        });
        await applyMigrations(admin, upgrade);
      }

      const [live, held] = [randomUUID(), randomUUID()].sort();
      const account = randomUUID();
      const flow = randomUUID();
      const issuer = 'https://provider.example.test';
      const attempts = [
        { intent_id: live, provider: 'linkedin', legacy_provider_subject: 'live-alias' },
        { intent_id: held, provider: 'openai', legacy_provider_subject: 'held-alias' },
      ];
      const identities = attempts.map(({ provider, legacy_provider_subject }) => ({
        provider,
        legacy_provider_subject,
        provider_subject: `replacement-${provider}`,
        verified_email: null,
        linked_at: new Date().toISOString(),
        workos_connection_id: null,
      }));
      for (const [index, attempt] of attempts.entries()) {
        await owner.query(
          `INSERT INTO uts.guided_provider_attempts
            (environment, intent_id, provider, registration, launch_hash, expires_at,
             callback_started_at, settled_at, claimed_at, subject, issuer,
             import_account_id, import_web_flow_id, import_legacy_provider_subject)
          VALUES ('development', $1, $2, 'fixture', $3, now() + interval '1 minute',
            now(), now(), now(), $4, $5, $6, $7, $8)`,
          [
            attempt.intent_id,
            attempt.provider,
            randomBytes(32),
            identities[index].provider_subject,
            issuer,
            account,
            flow,
            attempt.legacy_provider_subject,
          ]
        );
      }
      await owner.query(
        `INSERT INTO uts.guided_signin_continuations
          (environment, flow_id, binder_hash, return_to, expires_at)
        VALUES ('development', $1, $2, '/', now())`,
        [flow, randomBytes(32)]
      );
      await renewWebReadiness(owner, 'development');

      const importer = await db.connect('uts_app_a');
      const cleaner = await db.connect('uts_app_b');
      await importer.query("SET lock_timeout = '750ms'");
      await cleaner.query("SET lock_timeout = '750ms'");
      const maintain = async () =>
        arm === 'old'
          ? (await cleaner.query('SELECT * FROM uts.maintain_guided_attempts()')).rows
          : await maintainRows(new IdentityStore(cleaner), 'guided_attempts');
      const ingest = `SELECT * FROM uts.import_bound_guided_account('development', 'web', $1,
          'cleanup@example.test', 'active', $2, NULL, '[]', 'localhost', 1, true,
          ARRAY['linkedin', 'openai'], 'exact_active_mailbox', $3)`;
      const args = [
        account,
        JSON.stringify(identities),
        JSON.stringify({
          web_flow_id: flow,
          attempts: attempts.map(attempt => ({ ...attempt, registration: 'fixture', issuer })),
        }),
      ];
      const remaining = 'SELECT intent_id FROM uts.guided_provider_attempts ORDER BY intent_id';

      await importer.query('BEGIN');
      try {
        expect((await importer.query(ingest, args)).rows).toEqual([
          { outcome: 'imported_mailbox', error: null },
        ]);
      } finally {
        await importer.query('ROLLBACK');
      }
      await owner.query(
        'UPDATE uts.guided_provider_attempts SET expires_at = now() WHERE intent_id = $1',
        [held]
      );

      await owner.query('BEGIN');
      try {
        expect(
          (
            await owner.query(
              `SELECT intent_id FROM uts.guided_provider_attempts
               WHERE environment = 'development' AND intent_id = $1 FOR SHARE`,
              [held]
            )
          ).rows
        ).toEqual([{ intent_id: held }]);
        await importer.query('BEGIN');
        try {
          expect((await importer.query(ingest, args)).rows).toEqual([
            { outcome: 'refused', error: 'provider_continuity_mismatch' },
          ]);
          expect(await maintain()).toEqual([
            { kind: 'guided_provider_attempts', deleted: 1 },
            { kind: 'guided_signin_continuations', deleted: 1 },
          ]);
          await importer.query('COMMIT');
        } catch (error) {
          await importer.query('ROLLBACK');
          throw error;
        }
        expect((await owner.query(remaining)).rows).toEqual([
          { intent_id: live },
          { intent_id: held },
        ]);
        expect(
          (
            await owner.query(
              `SELECT EXISTS (SELECT FROM uts.accounts WHERE id = $1)
                OR EXISTS (SELECT FROM uts.sign_in_methods WHERE account_id = $1)
                OR EXISTS (SELECT FROM uts.guided_mailbox_import_proofs WHERE account_id = $1)
                OR EXISTS (SELECT FROM uts.audit_events WHERE account_id = $1)
                OR EXISTS (SELECT FROM uts.app_account_events WHERE account_id = $1) AS wrote`,
              [account]
            )
          ).rows
        ).toEqual([{ wrote: false }]);
      } finally {
        await owner.query('ROLLBACK');
      }

      expect(await maintain()).toEqual([
        { kind: 'guided_provider_attempts', deleted: 1 },
        { kind: 'guided_signin_continuations', deleted: 0 },
      ]);
      expect((await cleaner.query('DELETE FROM uts.guided_provider_attempts')).rowCount).toBe(0);
      expect((await owner.query(remaining)).rows).toEqual([{ intent_id: live }]);
    } finally {
      await db.drop();
    }
  }
);
