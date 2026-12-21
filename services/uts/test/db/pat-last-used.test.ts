import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { touchBotKeyLastUsed, touchPatLastUsed } from '../../src/pat/last-used';
import { TestDatabase, insertAccount, insertGatePass, randomHash, sqlStateOf } from './harness';

/**
 * The lookup's background `last_used_at` touch, run as the app login. The deferred lifecycle
 * trigger accepts only credential transitions, so migration 0038 exempts a display-only update of
 * this one column on both tables, and 0039 grants the column on the org bot keys; every other
 * column still needs its grant and the trigger's evidence.
 */
const TOUCH = `UPDATE uts.personal_access_tokens
  SET last_used_at = now()
  WHERE id = $1
    AND status = 'active'
    AND (last_used_at IS NULL OR last_used_at < now() - interval '1 hour')`;

const TOUCH_BOT_KEY = `UPDATE uts.org_bot_keys
  SET last_used_at = now()
  WHERE id = $1
    AND status = 'active'
    AND (last_used_at IS NULL OR last_used_at < now() - interval '1 hour')`;

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(() => db.drop());

async function insertPat(): Promise<string> {
  const accountId = await insertAccount(owner);
  const gatePassId = await insertGatePass(owner, accountId, 'pat_create');
  const result = await owner.query<{ id: string }>(
    `INSERT INTO uts.personal_access_tokens
       (account_id, name, token_hash, last_four, audience, scope, gate_pass_id, expires_at)
     VALUES ($1, 'ci', $2, 'abcd', 'gateway', 'gateway:models.read', $3, now() + interval '90 days')
     RETURNING id`,
    [accountId, randomHash(), gatePassId]
  );
  return result.rows[0].id;
}

async function lastUsedAt(patId: string): Promise<Date | null> {
  const { rows } = await owner.query<{ last_used_at: Date | null }>(
    'SELECT last_used_at FROM uts.personal_access_tokens WHERE id = $1',
    [patId]
  );
  return rows[0].last_used_at;
}

/** An org bot key in `status`; the owner bypasses the lifecycle trigger on insert. */
async function insertBotKey(status = 'active'): Promise<string> {
  const accountId = await insertAccount(owner);
  const gatePassId = await insertGatePass(owner, accountId, 'bot_key_create');
  const result = await owner.query<{ id: string }>(
    `INSERT INTO uts.org_bot_keys
       (org_id, created_by, name, token_hash, last_four, audience, scope, gate_pass_id,
        expires_at, status, flagged_at, revoked_at)
     VALUES (gen_random_uuid(), $1, 'bot', $2, 'wxyz', 'gateway', 'gateway:models.read', $3,
             now() + interval '90 days', $4::uts.bot_key_status,
             CASE WHEN $4 = 'flagged' THEN now() END,
             CASE WHEN $4 = 'revoked' THEN now() END)
     RETURNING id`,
    [accountId, randomHash(), gatePassId, status]
  );
  return result.rows[0].id;
}

async function botKeyLastUsedAt(botKeyId: string): Promise<Date | null> {
  const { rows } = await owner.query<{ last_used_at: Date | null }>(
    'SELECT last_used_at FROM uts.org_bot_keys WHERE id = $1',
    [botKeyId]
  );
  return rows[0].last_used_at;
}

describe('the PAT last-used touch', () => {
  it('records a first use and then leaves the value alone for an hour', async () => {
    const patId = await insertPat();
    expect(await lastUsedAt(patId)).toBeNull();

    expect(await app.query(TOUCH, [patId])).toMatchObject({ rowCount: 1 });
    const first = await lastUsedAt(patId);
    expect(first).not.toBeNull();

    expect(await app.query(TOUCH, [patId])).toMatchObject({ rowCount: 0 });
    expect((await lastUsedAt(patId))?.getTime()).toBe(first?.getTime());
  });

  it('records another use once the stored value is more than an hour old', async () => {
    const patId = await insertPat();
    await owner.query(
      `UPDATE uts.personal_access_tokens
       SET last_used_at = now() - interval '2 hours' WHERE id = $1`,
      [patId]
    );
    const stale = await lastUsedAt(patId);

    expect(await app.query(TOUCH, [patId])).toMatchObject({ rowCount: 1 });
    const fresh = await lastUsedAt(patId);
    expect(fresh?.getTime()).toBeGreaterThan(stale?.getTime() ?? 0);
  });

  it('does not touch a revoked PAT', async () => {
    const patId = await insertPat();
    await owner.query(
      `UPDATE uts.personal_access_tokens
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke' WHERE id = $1`,
      [patId]
    );

    expect(await app.query(TOUCH, [patId])).toMatchObject({ rowCount: 0 });
    expect(await lastUsedAt(patId)).toBeNull();
    // Forcing the same column on a revoked row is a lifecycle change the trigger refuses.
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.personal_access_tokens SET last_used_at = now() WHERE id = $1', [
          patId,
        ])
      )
    ).toBe('23514');
  });

  it('refuses a backdated or combined display write', async () => {
    const patId = await insertPat();
    await app.query(TOUCH, [patId]);

    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.personal_access_tokens
           SET last_used_at = last_used_at - interval '1 hour' WHERE id = $1`,
          [patId]
        )
      )
    ).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.personal_access_tokens
           SET last_used_at = now(), last_used_ip = '192.0.2.1' WHERE id = $1`,
          [patId]
        )
      )
    ).toBe('42501');
    // A lifecycle change smuggled beside the display column is still refused by the trigger.
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.personal_access_tokens
           SET last_used_at = now(), status = 'revoked', revoked_at = now(),
               revoke_reason = 'user_revoke'
           WHERE id = $1`,
          [patId]
        )
      )
    ).toBe('23514');
    expect(
      await sqlStateOf(() =>
        app.query(
          'UPDATE uts.personal_access_tokens SET last_used_at = last_used_at WHERE id = $1',
          [patId]
        )
      )
    ).toBe('23514');
  });

  it('refuses a non-finite or pre-creation display value', async () => {
    const patId = await insertPat();
    for (const value of [
      `'-infinity'::timestamptz`,
      `'infinity'::timestamptz`,
      `created_at - interval '1 second'`,
    ]) {
      expect(
        await sqlStateOf(() =>
          app.query(`UPDATE uts.personal_access_tokens SET last_used_at = ${value} WHERE id = $1`, [
            patId,
          ])
        )
      ).toBe('23514');
    }
  });

  it('writes through the drizzle statement the scheduler runs', async () => {
    const patId = await insertPat();
    const waits: Promise<unknown>[] = [];
    const context = { waitUntil: (p: Promise<unknown>) => void waits.push(p) };
    await touchPatLastUsed(db.url('uts_app_a'), context, patId);

    const first = await lastUsedAt(patId);
    expect(first).not.toBeNull();
    await touchPatLastUsed(db.url('uts_app_a'), context, patId);
    expect((await lastUsedAt(patId))?.getTime()).toBe(first?.getTime());

    await owner.query(
      `UPDATE uts.personal_access_tokens
       SET last_used_at = now() - interval '2 hours' WHERE id = $1`,
      [patId]
    );
    const stale = await lastUsedAt(patId);
    await touchPatLastUsed(db.url('uts_app_a'), context, patId);
    expect((await lastUsedAt(patId))?.getTime()).toBeGreaterThan(stale?.getTime() ?? 0);
    await Promise.all(waits);
  });

  it('relies on the last_used_at column grant, not a table-wide write', async () => {
    const { rows } = await owner.query<{ column_grant: boolean; table_grant: boolean }>(
      `SELECT has_column_privilege('uts_app', 'uts.personal_access_tokens', 'last_used_at', 'UPDATE')
                AS column_grant,
              has_table_privilege('uts_app', 'uts.personal_access_tokens', 'UPDATE') AS table_grant`
    );
    expect(rows[0]).toEqual({ column_grant: true, table_grant: false });
  });

  it('still refuses every other PAT write from the app', async () => {
    const patId = await insertPat();
    for (const column of ['name', 'token_hash', 'expires_at', 'account_id', 'org_id']) {
      expect(
        await sqlStateOf(() =>
          app.query(`UPDATE uts.personal_access_tokens SET ${column} = ${column} WHERE id = $1`, [
            patId,
          ])
        )
      ).toBe('42501');
    }

    // The lifecycle trigger keeps refusing a change that is not the display column, even a no-op.
    expect(
      await sqlStateOf(() =>
        app.query('UPDATE uts.personal_access_tokens SET status = status WHERE id = $1', [patId])
      )
    ).toBe('23514');
  });
});

describe('the org bot key last-used touch', () => {
  it('records a first use and then leaves the value alone for an hour', async () => {
    const botKeyId = await insertBotKey();
    expect(await botKeyLastUsedAt(botKeyId)).toBeNull();

    expect(await app.query(TOUCH_BOT_KEY, [botKeyId])).toMatchObject({ rowCount: 1 });
    const first = await botKeyLastUsedAt(botKeyId);
    expect(first).not.toBeNull();

    expect(await app.query(TOUCH_BOT_KEY, [botKeyId])).toMatchObject({ rowCount: 0 });
    expect((await botKeyLastUsedAt(botKeyId))?.getTime()).toBe(first?.getTime());
  });

  it('does not touch a flagged or revoked key', async () => {
    for (const status of ['flagged', 'revoked']) {
      const botKeyId = await insertBotKey(status);
      expect(await app.query(TOUCH_BOT_KEY, [botKeyId])).toMatchObject({ rowCount: 0 });
      expect(await botKeyLastUsedAt(botKeyId)).toBeNull();
    }
  });

  it('writes through the drizzle statement the scheduler runs', async () => {
    const botKeyId = await insertBotKey();
    const waits: Promise<unknown>[] = [];
    const context = { waitUntil: (p: Promise<unknown>) => void waits.push(p) };
    await touchBotKeyLastUsed(db.url('uts_app_a'), context, botKeyId);

    const first = await botKeyLastUsedAt(botKeyId);
    expect(first).not.toBeNull();
    await touchBotKeyLastUsed(db.url('uts_app_a'), context, botKeyId);
    expect((await botKeyLastUsedAt(botKeyId))?.getTime()).toBe(first?.getTime());

    await owner.query(
      `UPDATE uts.org_bot_keys
       SET last_used_at = now() - interval '2 hours' WHERE id = $1`,
      [botKeyId]
    );
    const stale = await botKeyLastUsedAt(botKeyId);
    await touchBotKeyLastUsed(db.url('uts_app_a'), context, botKeyId);
    expect((await botKeyLastUsedAt(botKeyId))?.getTime()).toBeGreaterThan(stale?.getTime() ?? 0);
    await Promise.all(waits);
  });

  it('relies on the last_used_at column grant and still refuses every other write', async () => {
    const { rows } = await owner.query<{ column_grant: boolean; table_grant: boolean }>(
      `SELECT has_column_privilege('uts_app', 'uts.org_bot_keys', 'last_used_at', 'UPDATE')
                AS column_grant,
              has_table_privilege('uts_app', 'uts.org_bot_keys', 'UPDATE') AS table_grant`
    );
    expect(rows[0]).toEqual({ column_grant: true, table_grant: false });

    const botKeyId = await insertBotKey();
    for (const column of ['name', 'token_hash', 'expires_at', 'created_by', 'org_id']) {
      expect(
        await sqlStateOf(() =>
          app.query(`UPDATE uts.org_bot_keys SET ${column} = ${column} WHERE id = $1`, [botKeyId])
        )
      ).toBe('42501');
    }
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.org_bot_keys
           SET last_used_at = now(), status = 'revoked', revoked_at = now() WHERE id = $1`,
          [botKeyId]
        )
      )
    ).toBe('23514');
  });
});
