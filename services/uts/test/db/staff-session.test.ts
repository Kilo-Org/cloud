import { tokenKid } from '@kilocode/uts-contracts';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { readStaffSession } from '../../src/keys/revoke-store';
import type { StaffStepUpPurpose } from '../../src/signin/passkey/step-up-purpose';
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
const PURPOSE: StaffStepUpPurpose = 'staff:uts:keys.revoke-kid';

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
    purpose?: string;
    ssoConnectionId?: string;
    ssoOrganizationId?: string;
  }
): Promise<string> {
  const status = input.status ?? 'active';
  const { rows } = await owner.query<{ id: string }>(
    `INSERT INTO uts.browser_sessions
       (account_id, auth_time, amr, handle_hash, handle_issued_at, handle_auth_time, handle_amr,
        expires_at, idle_expires_at, status, revoked_at, revoke_reason, handle_step_up_purpose,
        sso_connection_id, sso_organization_id)
     VALUES ($1, now(), ARRAY[$2]::uts.auth_method[], $3, now(), now() - $4::interval,
             ARRAY[$2]::uts.auth_method[], now() + interval '30 days', now() + interval '14 days',
             $5::uts.session_status,
             CASE WHEN $5 = 'revoked' THEN now() END,
             CASE WHEN $5 = 'revoked' THEN 'user_revoke'::uts.revoke_reason END, $6, $7, $8)
     RETURNING id`,
    [
      accountId,
      input.amr,
      randomHash(),
      input.signedInAgo,
      status,
      input.purpose ?? null,
      input.ssoConnectionId ?? null,
      input.ssoOrganizationId ?? null,
    ]
  );
  const row = rows[0];
  if (row === undefined) throw new Error('the browser session insert returned no row');
  return row.id;
}

describe('the staff session read', () => {
  it.each([
    ['sso', '2 hours', undefined, false],
    ['passkey', '2 minutes', PURPOSE, true],
    ['passkey', '2 minutes', 'staff', false],
    ['passkey', '2 minutes', 'staff:sts:secret-crud.manage', false],
    ['passkey', '2 minutes', undefined, false],
    ['passkey', '11 minutes', PURPOSE, false],
  ] as const)(
    'reports step-up proof for %s at age %s (purpose %s)',
    async (amr, signedInAgo, purpose, stepUpSatisfied) => {
      const accountId = await insertAccount(owner);
      const sessionId = await session(accountId, { amr, signedInAgo, ...(purpose && { purpose }) });
      await expect(readStaffSession(store, sessionId, KID, null, PURPOSE)).resolves.toEqual({
        accountId,
        ssoConnectionId: null,
        ssoOrganizationId: null,
        stepUpSatisfied,
      });
    }
  );

  it('reports no step-up proof when the route scope has no expected purpose', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, {
      amr: 'passkey',
      signedInAgo: '2 minutes',
      purpose: PURPOSE,
    });
    await expect(readStaffSession(store, sessionId, KID, null, null)).resolves.toMatchObject({
      accountId,
      stepUpSatisfied: false,
    });
  });

  it('refuses a session the operator ended', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, {
      amr: 'sso',
      signedInAgo: '2 hours',
      status: 'revoked',
    });
    await expect(readStaffSession(store, sessionId, KID, null, PURPOSE)).resolves.toBeNull();
  });

  it('refuses a session whose original WorkOS connection is no longer live', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, {
      amr: 'sso',
      signedInAgo: '2 hours',
      ssoConnectionId: 'conn_staff',
      ssoOrganizationId: 'org_staff',
    });
    await expect(
      readStaffSession(store, sessionId, KID, { kind: 'absent' }, PURPOSE)
    ).resolves.toBeNull();
    await expect(
      readStaffSession(store, sessionId, KID, { kind: 'unavailable' }, PURPOSE)
    ).rejects.toThrow();
  });

  it('refuses a staff session whose signing key has a permanent tombstone after feed expiry', async () => {
    const accountId = await insertAccount(owner);
    const sessionId = await session(accountId, {
      amr: 'passkey',
      signedInAgo: '2 minutes',
      purpose: PURPOSE,
    });
    const revokedKid = tokenKid(7, 'B'.repeat(43));
    await owner.query(`INSERT INTO uts.runtime_delegation_revoked_keys (kid) VALUES ($1)`, [
      revokedKid,
    ]);
    await expect(readStaffSession(store, sessionId, revokedKid, null, PURPOSE)).resolves.toBeNull();
  });
});
