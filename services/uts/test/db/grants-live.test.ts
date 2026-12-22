import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import { identityStoreGrantsLive } from '../../src/grants/live';
import { TestDatabase, insertAccount, insertDeviceSession } from './harness';

/**
 * `POST /internal/grants/live`'s read (`uts.live_mobile_grants`) on the app login: exactly the
 * asked (user, sid) pairs whose `kilo-mobile` grant, device session and account are live and
 * unexpired, never another account's grant, and a failure (never an empty answer) when the store
 * is down.
 */

let db: TestDatabase;
let owner: pg.Client;
const waited: Promise<unknown>[] = [];
const context = {
  waitUntil: (promise: Promise<unknown>) => {
    waited.push(promise);
  },
};

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
});
afterAll(async () => {
  await Promise.allSettled(waited);
  await db.drop();
});

type GrantShape = {
  clientId?: string;
  /** Interval expressions relative to now(). */
  createdAt?: string;
  lastUsedAt?: string;
  idleExpiresAt?: string;
  expiresAt?: string;
};

async function insertGrant(accountId: string, shape: GrantShape = {}): Promise<string> {
  const session = await insertDeviceSession(owner, accountId, 'mobile');
  const result = await owner.query<{ id: string }>(
    `INSERT INTO uts.refresh_grants (account_id, device_session_id, client_id, client_class,
       token_hash, dpop_jkt, allowed_scopes, created_at, last_used_at, idle_expires_at, expires_at)
     VALUES ($1, $2, $3, 'mobile', $4, $5, '{kilo-api:delivery.manage}',
       now() + $6::interval, now() + $7::interval, now() + $8::interval, now() + $9::interval)
     RETURNING id`,
    [
      accountId,
      session,
      shape.clientId ?? 'kilo-mobile',
      randomBytes(32),
      randomBytes(32),
      shape.createdAt ?? '0 days',
      shape.lastUsedAt ?? '0 days',
      shape.idleExpiresAt ?? '30 days',
      shape.expiresAt ?? '300 days',
    ]
  );
  return result.rows[0].id;
}

function read() {
  return identityStoreGrantsLive(db.url('uts_app_a'), context);
}

describe('the grant liveness read', () => {
  it('answers exactly the live pairs it was asked about', async () => {
    const account = await insertAccount(owner);
    const other = await insertAccount(owner);
    const live = await insertGrant(account);
    const othersGrant = await insertGrant(other);
    const unasked = await insertGrant(account);

    const answer = await read()([
      { user_id: account, sid: live },
      { user_id: account, sid: othersGrant },
      { user_id: other, sid: live },
      { user_id: account, sid: crypto.randomUUID() },
    ]);

    expect(answer).toEqual({ live: [{ user_id: account, sid: live }], held: [] });
    expect(answer.live.map(pair => pair.sid)).not.toContain(unasked);
  });

  it('answers the exact asked sid casing for uppercase and mixed-case UUIDs', async () => {
    const account = await insertAccount(owner);
    const grant = await insertGrant(account);
    const upper = grant.toUpperCase();
    const mixed = grant.slice(0, 8).toUpperCase() + grant.slice(8);

    const answer = await read()([
      { user_id: account, sid: upper },
      { user_id: account, sid: mixed },
      { user_id: account, sid: upper },
    ]);

    expect(answer).toEqual({
      live: [
        { user_id: account, sid: upper },
        { user_id: account, sid: mixed },
      ],
      held: [],
    });
  });

  it('leaves out a revoked grant, session or account, another client, and an expired grant', async () => {
    const account = await insertAccount(owner);
    const revoked = await insertGrant(account);
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [revoked]
    );
    const sessionEnded = await insertGrant(account);
    await owner.query(
      `UPDATE uts.device_sessions SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = (SELECT device_session_id FROM uts.refresh_grants WHERE id = $1)`,
      [sessionEnded]
    );
    const cli = await insertGrant(account, { clientId: 'kilo-cli' });
    const idle = await insertGrant(account, {
      createdAt: '-90 days',
      lastUsedAt: '-70 days',
      idleExpiresAt: '-10 days',
      expiresAt: '200 days',
    });
    const expired = await insertGrant(account, {
      createdAt: '-400 days',
      lastUsedAt: '-40 days',
      idleExpiresAt: '-36 days',
      expiresAt: '-35 days',
    });
    const live = await insertGrant(account);
    const pairs = [revoked, sessionEnded, cli, idle, expired, live].map(sid => ({
      user_id: account,
      sid,
    }));

    expect(await read()(pairs)).toEqual({ live: [{ user_id: account, sid: live }], held: [] });

    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [account]
    );
    expect(await read()(pairs)).toEqual({ live: [], held: [] });
  });

  it('names a grant whose account a prepared hold masks as held, and leaves out one blocked before the hold', async () => {
    const account = await insertAccount(owner);
    const grant = await insertGrant(account);
    const intentId = crypto.randomUUID();
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state, saved_status)
       VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', 'active')`,
      [intentId, account]
    );
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [account]
    );
    const pair = { user_id: account, sid: grant };
    // The read always separates a masked grant; the route keeps it live for the web app so
    // registration ownership never changes hands, and suppresses delivery for a caller that
    // asked for the separation.
    expect(await read()([pair])).toEqual({ live: [], held: [pair] });
    // A hold that began on an already blocked account never makes the grant live.
    await owner.query(
      `UPDATE uts.authority_holds SET saved_status = 'blocked' WHERE intent_id = $1`,
      [intentId]
    );
    expect(await read()([pair])).toEqual({ live: [], held: [] });
  });

  it('fails when the store does not answer, rather than answering no live grant', async () => {
    const unreachable = identityStoreGrantsLive(
      'postgres://uts_app_a:unused@127.0.0.1:1/uts',
      context
    );
    await expect(
      unreachable([{ user_id: 'oauth/test', sid: crypto.randomUUID() }])
    ).rejects.toBeInstanceOf(IdentityStoreError);
  });
});
