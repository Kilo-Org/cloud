import { randomBytes, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { applyMigrations, loadMigrations } from '../../scripts/migrator';
import { maintainRows } from '../../src/audit/outbox';
import { IdentityStore } from '../../src/db/client';
import { TestDatabase } from './harness';

it.each([
  ['fresh', 'old'],
  ['fresh', 'new'],
  ['upgraded', 'old'],
  ['upgraded', 'new'],
] satisfies ['fresh' | 'upgraded', 'old' | 'new'][])(
  'reaps expired guided rows without waiting for a locked attempt (%s database, %s writer)',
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
      for (const [id, expiry] of [
        [live, '1 minute'],
        [held, '-1 minute'],
      ] as const) {
        await owner.query(
          `INSERT INTO uts.guided_provider_attempts
            (environment, intent_id, provider, registration, launch_hash, expires_at)
          VALUES ('development', $1, 'linkedin', 'fixture', $2, now() + $3::interval)`,
          [id, randomBytes(32), expiry]
        );
      }
      await owner.query(
        `INSERT INTO uts.guided_signin_continuations
          (environment, flow_id, binder_hash, return_to, expires_at)
        VALUES ('development', $1, $2, '/', now())`,
        [randomUUID(), randomBytes(32)]
      );
      const cleaner = await db.connect('uts_app_b');
      await cleaner.query("SET lock_timeout = '750ms'");
      const maintain = async () =>
        arm === 'old'
          ? (await cleaner.query('SELECT * FROM uts.maintain_guided_attempts()')).rows
          : await maintainRows(new IdentityStore(cleaner), 'guided_attempts');
      const remaining = 'SELECT intent_id FROM uts.guided_provider_attempts ORDER BY intent_id';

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
        expect(await maintain()).toEqual([
          { kind: 'guided_provider_attempts', deleted: 1 },
          { kind: 'guided_signin_continuations', deleted: 1 },
        ]);
        expect((await owner.query(remaining)).rows).toEqual([
          { intent_id: live },
          { intent_id: held },
        ]);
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
