import { tokenKid } from '@kilocode/uts-contracts';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { readStaffSession } from '../../src/keys/revoke-store';
import { TestDatabase, insertAccount, randomHash } from './harness';

/**
 * The staff session both staff routes re-read on the primary identity store (design 5.7, 0051).
 * Every session must be live: active, unexpired, its account active and unrevoked. The emergency
 * key removal also needs a fresh passkey proof that the staff step-up ceremony wrote; the
 * credential-recovery clear does not, because the Web action binds that ceremony to the account
 * before it mints the operator's token. A session outside the live set is refused under either
 * policy.
 */

const KID = tokenKid(7, 'A'.repeat(43));

let db: TestDatabase;
let owner: Client;
let store: IdentityStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  store = new IdentityStore(await db.connect('uts_app_a'));
});
afterAll(() => db.drop());

/** One browser session with its handle's sign-in method, the age of that proof and its purpose. */
async function session(
  accountId: string,
  input: {
    amr: 'passkey' | 'sso';
    signedInAgo: string;
    status?: 'active' | 'revoked';
    purpose?: 'staff';
  }
): Promise<string> {
  const status = input.status ?? 'active';
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions
       (account_id, auth_time, amr, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
        expires_at, idle_expires_at, status, revoked_at, revoke_reason, handle_step_up_purpose)
     VALUES ($1, now(), ARRAY[$2]::uts.auth_method[], $3, now(), now() - $4::interval,
             ARRAY[$2]::uts.auth_method[], now() + interval '30 days', now() + interval '14 days',
             $5::uts.session_status,
             CASE WHEN $5 = 'revoked' THEN now() END,
             CASE WHEN $5 = 'revoked' THEN 'user_revoke'::uts.revoke_reason END, $6)
     RETURNING id`,
    [accountId, input.amr, randomHash(), input.signedInAgo, status, input.purpose ?? null]
  );
  const row = rows[0];
  if (row === undefined) throw new Error('the browser session insert returned no row');
  return row.id;
}

describe('the staff session read', () => {
  it('admits a live SSO session without a passkey step-up, and refuses it where one is required', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, { amr: 'sso', signedInAgo: '2 hours' });
    await expect(
      readStaffSession(store, sessionId, KID, { requireStepUp: false })
    ).resolves.toEqual({ accountId });
    await expect(
      readStaffSession(store, sessionId, KID, { requireStepUp: true })
    ).resolves.toBeNull();
  });

  it('admits a fresh staff step-up under either policy', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, {
      amr: 'passkey',
      signedInAgo: '2 minutes',
      purpose: 'staff',
    });
    for (const requireStepUp of [false, true]) {
      await expect(readStaffSession(store, sessionId, KID, { requireStepUp })).resolves.toEqual({
        accountId,
      });
    }
  });

  it('B3-33: refuses a fresh passkey proof no staff step-up wrote where the scope needs one', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, { amr: 'passkey', signedInAgo: '2 minutes' });
    await expect(
      readStaffSession(store, sessionId, KID, { requireStepUp: false })
    ).resolves.toEqual({ accountId });
    await expect(
      readStaffSession(store, sessionId, KID, { requireStepUp: true })
    ).resolves.toBeNull();
  });

  it('refuses an aged staff step-up where the scope needs a fresh one', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, {
      amr: 'passkey',
      signedInAgo: '11 minutes',
      purpose: 'staff',
    });
    await expect(
      readStaffSession(store, sessionId, KID, { requireStepUp: false })
    ).resolves.toEqual({ accountId });
    await expect(
      readStaffSession(store, sessionId, KID, { requireStepUp: true })
    ).resolves.toBeNull();
  });

  it('refuses a session the operator ended under either policy', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, {
      amr: 'sso',
      signedInAgo: '2 hours',
      status: 'revoked',
    });
    for (const requireStepUp of [false, true]) {
      await expect(readStaffSession(store, sessionId, KID, { requireStepUp })).resolves.toBeNull();
    }
  });
});
