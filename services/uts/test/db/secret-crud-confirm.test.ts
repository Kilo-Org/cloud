import { STS_SECRET_CRUD_APPROVE_SCOPE } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  completeSecretCrudConfirmation,
  createSecretCrudConfirmation,
} from '../../src/signin/secret-crud-confirm-store';
import { mintBrowserToken } from '../../src/token/browser-store';
import { insertAccount, randomHash, TestDatabase } from './harness';

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(async () => db?.drop());

/** One live browser session with known hashes; `handle` adds the four BFF handle columns. */
async function insertSession(
  accountId: string,
  handle: boolean
): Promise<{ tokenHash: Buffer; handleHash: Buffer }> {
  const tokenHash = randomHash();
  const handleHash = randomHash();
  await owner.query(
    handle
      ? `INSERT INTO uts.browser_sessions
           (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at,
            handle_hash, handle_issued_at, handle_auth_time, handle_amr)
         VALUES ($1, $2, now(), '{passkey}', now() + interval '14 days', now() + interval '30 days',
            $3, now(), now(), '{passkey}')`
      : `INSERT INTO uts.browser_sessions
           (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
         VALUES ($1, $2, now(), '{passkey}', now() + interval '14 days', now() + interval '30 days')`,
    handle ? [accountId, tokenHash, handleHash] : [accountId, tokenHash]
  );
  return { tokenHash, handleHash };
}

describe('secret-CRUD confirmations and the session handle shape', () => {
  it('refuses a UTS-only session without a BFF handle at both ceremony ends', async () => {
    const accountId = await insertAccount(owner);
    const { tokenHash } = await insertSession(accountId, false);
    const store = new IdentityStore(app);

    // handleHash is null: the row is refused cleanly instead of the completion update
    // violating browser_sessions_handle_shape after the challenge is spent.
    await expect(
      store.transaction(tx =>
        createSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          action: 'secret_crud_approve',
          requestId: crypto.randomUUID(),
          nonce: 'n'.repeat(43),
          target: '/workloads/web/APP_SECRET',
          challengeHash: randomHash(),
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
    await expect(
      store.transaction(tx =>
        completeSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          challengeHash: randomHash(),
          codeHash: randomHash(),
        })
      )
    ).resolves.toEqual({ outcome: 'no_session' });
  });

  it('creates, completes, and redeems a confirmation as the app role', async () => {
    const accountId = await insertAccount(owner);
    const { tokenHash, handleHash } = await insertSession(accountId, true);
    const challengeHash = randomHash();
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
          challengeHash,
        })
      )
    ).resolves.toEqual({ outcome: 'created' });
    await expect(
      store.transaction(tx =>
        completeSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          challengeHash,
          codeHash,
        })
      )
    ).resolves.toEqual({ outcome: 'confirmed' });

    const minted = await store.transaction(tx =>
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
          scope: STS_SECRET_CRUD_APPROVE_SCOPE,
          stepUp: true,
          orgId: null,
          confirmationCodeHash: codeHash,
          staff: { accountIds: new Set([accountId]) },
        },
        null
      )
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
    const replayed = await store.transaction(tx =>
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
          scope: STS_SECRET_CRUD_APPROVE_SCOPE,
          stepUp: true,
          orgId: null,
          confirmationCodeHash: codeHash,
          staff: { accountIds: new Set([accountId]) },
        },
        null
      )
    );
    expect(replayed.outcome).toBe('step_up_required');
  });
});
