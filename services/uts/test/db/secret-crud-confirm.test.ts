import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  completeSecretCrudConfirmation,
  createSecretCrudConfirmation,
} from '../../src/signin/secret-crud-confirm-store';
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

/** One live browser session with a known token hash; `handle` adds the four BFF handle columns. */
async function insertSession(accountId: string, handle: boolean): Promise<Buffer> {
  const tokenHash = randomHash();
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
    handle ? [accountId, tokenHash, randomHash()] : [accountId, tokenHash]
  );
  return tokenHash;
}

describe('secret-CRUD confirmations and the session handle shape', () => {
  it('refuses a UTS-only session without a BFF handle at both ceremony ends', async () => {
    const accountId = await insertAccount(owner);
    const tokenHash = await insertSession(accountId, false);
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

  it('creates and completes a confirmation for a BFF-backed session', async () => {
    const accountId = await insertAccount(owner);
    const tokenHash = await insertSession(accountId, true);
    const challengeHash = randomHash();
    // The owner connection exercises the store logic and the handle CHECK; the app
    // role's column grants on this table are pinned by privileges.test.ts.
    const store = new IdentityStore(owner);

    await expect(
      store.transaction(tx =>
        createSecretCrudConfirmation(tx, {
          sessionTokenHash: tokenHash,
          action: 'secret_crud_approve',
          requestId: crypto.randomUUID(),
          nonce: 'n'.repeat(43),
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
          codeHash: randomHash(),
        })
      )
    ).resolves.toEqual({ outcome: 'confirmed' });
  });
});
