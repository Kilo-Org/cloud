import { STS_SECRET_CRUD_APPROVE_SCOPE, UTS_KEYS_REVOKE_KID_SCOPE } from '@kilocode/uts-contracts';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  completeSecretCrudConfirmation,
  createSecretCrudConfirmation,
  readSecretCrudConfirmation,
} from '../../src/signin/secret-crud-confirm-store';
import { mintBrowserToken } from '../../src/token/browser-store';
import { insertAccount, insertGatePass, randomHash, TestDatabase } from './harness';

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(async () => db?.drop());

/**
 * One live browser session with known hashes; `handle` adds the four BFF handle columns, whose
 * SSO proof is 30 minutes old, outside every step-up window.
 */
async function insertSession(
  accountId: string,
  handle: boolean
): Promise<{ id: string; tokenHash: Buffer; handleHash: Buffer }> {
  const tokenHash = randomHash();
  const handleHash = randomHash();
  const { rows } = await owner.query<{ id: string }>(
    handle
      ? `INSERT INTO uts.browser_sessions
           (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at,
            handle_hash, handle_issued_at, handle_auth_time, handle_amr)
         VALUES ($1, $2, now() - interval '30 minutes', '{sso}', now() + interval '14 days',
            now() + interval '30 days', $3, now(), now() - interval '30 minutes', '{sso}')
         RETURNING id`
      : `INSERT INTO uts.browser_sessions
           (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
         VALUES ($1, $2, now(), '{passkey}', now() + interval '14 days', now() + interval '30 days')
         RETURNING id`,
    handle ? [accountId, tokenHash, handleHash] : [accountId, tokenHash]
  );
  return { id: rows[0].id, tokenHash, handleHash };
}

/** A passkey of the account with counter 1, and the challenge hash the confirmation will issue. */
async function verifiedAssertion(accountId: string, sessionId: string) {
  const challengeHash = randomHash();
  const passkey = await owner.query<{ id: string }>(
    `INSERT INTO uts.passkey_credentials
       (account_id, credential_id, public_key, sign_count, backup_eligible, backed_up, rp_id, name,
        user_handle, gate_pass_id)
     VALUES ($1, $2, '\\x0102', 1, true, true, 'localhost', 'laptop', $3, $4)
     RETURNING id`,
    [
      accountId,
      randomBytes(32),
      randomBytes(32),
      await insertGatePass(owner, accountId, 'passkey_add', sessionId),
    ]
  );
  return {
    challengeHash,
    passkeyId: passkey.rows[0].id,
    previousCount: 1n,
    newCount: 2n,
    backedUp: true,
  };
}

async function issueStepUpChallenge(
  accountId: string,
  sessionId: string,
  challengeHash: Buffer
): Promise<void> {
  await owner.query(
    `INSERT INTO uts.webauthn_challenges
       (challenge_hash, ceremony, rp_id, account_id, browser_session_id, expires_at)
     VALUES ($1, 'step_up', 'localhost', $2, $3, now() + interval '5 minutes')`,
    [challengeHash, accountId, sessionId]
  );
}

function mint(
  store: IdentityStore,
  accountId: string,
  handleHash: Buffer,
  scope: string,
  codeHash?: Buffer
) {
  return store.transaction(tx =>
    mintBrowserToken(
      tx,
      {
        environment: 'development',
        handleHash,
        assertion: {
          jkt: randomHash(),
          jti: crypto.randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
        scope,
        stepUp: true,
        orgId: null,
        ...(codeHash === undefined ? {} : { confirmationCodeHash: codeHash }),
        ...(scope === UTS_KEYS_REVOKE_KID_SCOPE
          ? { revokeKid: `uts-token-07-${'A'.repeat(43)}` }
          : {}),
        staff: { accountIds: new Set([accountId]) },
      },
      null
    )
  );
}

describe('secret-CRUD confirmations and the session handle shape', () => {
  it('refuses a UTS-only session without a BFF handle at both ceremony ends', async () => {
    const accountId = await insertAccount(owner);
    const { tokenHash } = await insertSession(accountId, false);
    const store = new IdentityStore(app);

    // handleHash is null: the row is refused cleanly before the challenge is spent.
    await expect(
      store.transaction(tx =>
        createSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          action: 'secret_crud_approve',
          requestId: crypto.randomUUID(),
          nonce: 'n'.repeat(43),
          target: '/workloads/web/APP_SECRET',
          challengeHash: randomHash(),
          rpId: 'localhost',
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
    await expect(
      store.transaction(tx =>
        completeSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          challengeHash: randomHash(),
          passkeyId: crypto.randomUUID(),
          previousCount: 1n,
          newCount: 2n,
          backedUp: true,
          codeHash: randomHash(),
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
  });

  it('creates, completes, and redeems a confirmation as the app role', async () => {
    const accountId = await insertAccount(owner);
    const { id: sessionId, tokenHash, handleHash } = await insertSession(accountId, true);
    const assertion = await verifiedAssertion(accountId, sessionId);
    const codeHash = randomHash();
    const requestId = crypto.randomUUID();
    const nonce = 'n'.repeat(43);
    // The production app login throughout: every statement must fit the column grants
    // of 0050 (a builder insert naming the defaulted columns fails 42501 here).
    const store = new IdentityStore(app);

    await expect(
      store.transaction(tx =>
        createSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          action: 'secret_crud_approve',
          requestId,
          nonce,
          target: '/workloads/web/APP_SECRET',
          challengeHash: assertion.challengeHash,
          rpId: 'localhost',
        })
      )
    ).resolves.toMatchObject({ outcome: 'created' });
    await expect(
      store.transaction(tx =>
        completeSecretCrudConfirmation(tx, { ...assertion, sessionTokenHash: tokenHash, codeHash })
      )
    ).resolves.toEqual({ outcome: 'confirmed' });

    const minted = await mint(
      store,
      accountId,
      handleHash,
      STS_SECRET_CRUD_APPROVE_SCOPE,
      codeHash
    );
    expect(minted.outcome).toBe('issued');
    if (minted.outcome === 'issued') {
      expect(minted.decisionBinding).toEqual({
        action: 'secret_crud_approve',
        request_id: requestId,
        nonce,
      });
    }
    // The code is single-use: a second mint with it finds no confirmed row.
    await expect(
      mint(store, accountId, handleHash, STS_SECRET_CRUD_APPROVE_SCOPE, codeHash)
    ).resolves.toMatchObject({ outcome: 'step_up_required' });
  });

  it('B3-33: keeps the confirmation proof its own: no gate step-up, no handle freshness, approve auth_time from the spent challenge', async () => {
    const accountId = await insertAccount(owner);
    const { id: sessionId, tokenHash, handleHash } = await insertSession(accountId, true);
    const assertion = await verifiedAssertion(accountId, sessionId);
    const codeHash = randomHash();
    const store = new IdentityStore(app);
    const handle = () =>
      owner.query<{ auth_time: string; amr: string; purpose: string | null }>(
        `SELECT handle_auth_time::text AS auth_time, handle_amr::text AS amr,
                handle_step_up_purpose AS purpose
         FROM uts.browser_sessions WHERE id = $1`,
        [sessionId]
      );
    const before = await handle();
    await store.transaction(tx =>
      createSecretCrudConfirmation(tx, {
        sessionTokenHash: tokenHash,
        action: 'secret_crud_approve',
        requestId: crypto.randomUUID(),
        nonce: 'n'.repeat(43),
        target: '/workloads/web/APP_SECRET',
        challengeHash: assertion.challengeHash,
        rpId: 'localhost',
      })
    );
    await expect(
      store.transaction(tx =>
        completeSecretCrudConfirmation(tx, { ...assertion, sessionTokenHash: tokenHash, codeHash })
      )
    ).resolves.toEqual({ outcome: 'confirmed' });

    // The ceremony spent its challenge and moved the passkey counter, and nothing else.
    const spent = await owner.query<{ status: string; consumed_at: Date }>(
      'SELECT status, consumed_at FROM uts.webauthn_challenges WHERE challenge_hash = $1',
      [assertion.challengeHash]
    );
    expect(spent.rows[0]?.status).toBe('consumed');
    const counter = await owner.query<{ sign_count: string }>(
      'SELECT sign_count::text FROM uts.passkey_credentials WHERE id = $1',
      [assertion.passkeyId]
    );
    expect(counter.rows).toEqual([{ sign_count: '2' }]);
    const steps = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.step_ups WHERE browser_session_id = $1',
      [sessionId]
    );
    expect(steps.rows).toEqual([{ count: 0 }]);
    expect((await handle()).rows).toEqual(before.rows);

    // A step-up-gated staff scope still needs its own staff ceremony.
    await expect(
      mint(store, accountId, handleHash, UTS_KEYS_REVOKE_KID_SCOPE)
    ).resolves.toMatchObject({ outcome: 'step_up_required' });

    // The approval token carries the confirmation's own verification time and the passkey.
    const minted = await mint(
      store,
      accountId,
      handleHash,
      STS_SECRET_CRUD_APPROVE_SCOPE,
      codeHash
    );
    if (minted.outcome !== 'issued') throw new Error(`expected a token, got ${minted.outcome}`);
    const verifiedAt = spent.rows[0]?.consumed_at;
    if (verifiedAt === undefined) throw new Error('the challenge has no verification time');
    expect(Math.abs(minted.authTime.getTime() - verifiedAt.getTime())).toBeLessThanOrEqual(1);
    expect(minted.amr).toEqual(['sso', 'passkey']);
    expect((await handle()).rows).toEqual(before.rows);
  });

  it('B3-33: spends no challenge for a confirmation that is no longer pending', async () => {
    const accountId = await insertAccount(owner);
    const { id: sessionId, tokenHash } = await insertSession(accountId, true);
    const assertion = await verifiedAssertion(accountId, sessionId);
    await issueStepUpChallenge(accountId, sessionId, assertion.challengeHash);
    const store = new IdentityStore(app);
    // No confirmation names this challenge: the completion refuses before it spends anything.
    await expect(
      store.transaction(tx =>
        completeSecretCrudConfirmation(tx, {
          ...assertion,
          sessionTokenHash: tokenHash,
          codeHash: randomHash(),
        })
      )
    ).resolves.toEqual({ outcome: 'challenge_used' });
    const issued = await owner.query<{ status: string }>(
      'SELECT status FROM uts.webauthn_challenges WHERE challenge_hash = $1',
      [assertion.challengeHash]
    );
    expect(issued.rows).toEqual([{ status: 'issued' }]);
  });

  it('binds confirmation expiry to the canonical step-up challenge and refuses a stale challenge', async () => {
    const accountId = await insertAccount(owner);
    const { id: sessionId, tokenHash } = await insertSession(accountId, true);
    const assertion = await verifiedAssertion(accountId, sessionId);
    const store = new IdentityStore(app);
    await expect(
      store.transaction(tx =>
        createSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          action: 'secret_crud_approve',
          requestId: crypto.randomUUID(),
          nonce: 'n'.repeat(43),
          target: '/workloads/web/APP_SECRET',
          challengeHash: assertion.challengeHash,
          rpId: 'localhost',
        })
      )
    ).resolves.toMatchObject({ outcome: 'created' });
    const expiries = await owner.query<{ confirmation: string; challenge: string }>(
      `SELECT c.expires_at::text AS confirmation, w.expires_at::text AS challenge
       FROM uts.secret_crud_confirmations AS c
       JOIN uts.webauthn_challenges AS w ON w.challenge_hash = c.challenge_hash
       WHERE c.challenge_hash = $1`,
      [assertion.challengeHash]
    );
    expect(expiries.rows[0]?.confirmation).toBe(expiries.rows[0]?.challenge);
    expect(expiries.rows[0]?.confirmation).toBeDefined();

    // Expire only the canonical challenge, keeping the confirmation row's own expiry in the future.
    await owner.query(
      `UPDATE uts.webauthn_challenges
       SET created_at = now() - interval '5 minutes', expires_at = now() - interval '1 second'
       WHERE challenge_hash = $1`,
      [assertion.challengeHash]
    );
    await expect(
      store.transaction(tx =>
        readSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          challengeHash: assertion.challengeHash,
        })
      )
    ).resolves.toEqual({ outcome: 'unknown_challenge' });
    await expect(
      store.transaction(tx =>
        completeSecretCrudConfirmation(tx, {
          ...assertion,
          sessionTokenHash: tokenHash,
          codeHash: randomHash(),
        })
      )
    ).resolves.toEqual({ outcome: 'challenge_used' });
  });

  it('classifies a live handle-less session as no_session and a missing pending row as unknown_challenge', async () => {
    const accountId = await insertAccount(owner);
    const handleless = await insertSession(accountId, false);
    const handled = await insertSession(accountId, true);
    const store = new IdentityStore(app);
    await expect(
      store.transaction(tx =>
        readSecretCrudConfirmation(tx, {
          sessionTokenHash: handleless.tokenHash,
          challengeHash: randomHash(),
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
    await expect(
      store.transaction(tx =>
        readSecretCrudConfirmation(tx, {
          sessionTokenHash: handled.tokenHash,
          challengeHash: randomHash(),
        })
      )
    ).resolves.toEqual({ outcome: 'unknown_challenge' });
  });
});
