import { UTS_SECRET_CRUD_CONFIRM_PATH } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import {
  handleSecretCrudConfirmPage,
  handleSecretCrudConfirmStart,
} from '../../src/signin/secret-crud-confirm';
import type { BrowserSession } from '../../src/signin/store';
import { randomCredential } from '../../src/token/credentials';
import { ORIGIN, fakeSignIn } from './signin-support';

const COOKIE = randomCredential();
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const NONCE = 'n'.repeat(43);
const QUERY = `action=secret_crud_approve&request_id=${REQUEST_ID}&nonce=${NONCE}&target=%2Fworkloads%2Fweb%2FAPP_SECRET`;

function session(): BrowserSession {
  return {
    sessionId: crypto.randomUUID(),
    accountId: 'oauth/runtime-user',
    authTime: new Date(Date.now() - 60_000),
    amr: ['passkey'],
  };
}

describe('secret-crud confirmation page and start', () => {
  it('shows the exact decision, target and nonce to a signed-in operator', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('APPROVE');
    expect(html).toContain('/workloads/web/APP_SECRET');
    expect(html).toContain(REQUEST_ID);
    expect(html).toContain(NONCE);
    expect(html).toContain('secret-crud-confirm-button');
  });

  it('refuses an incomplete confirmation link', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?action=secret_crud_approve`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(400);
  });

  it('start records the confirmation and a step-up challenge for the session', async () => {
    const { deps, calls } = fakeSignIn({
      createSecretCrudConfirmation: async () => ({ outcome: 'created' }),
      createChallenge: async () => ({
        outcome: 'created',
        registration: null,
        passkeys: [{ credentialId: new Uint8Array([1, 2, 3]), transports: ['internal'] }],
      }),
    });
    const response = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'secret_crud_approve',
          requestId: REQUEST_ID,
          nonce: NONCE,
          target: '/workloads/web/APP_SECRET',
        }),
      }),
      deps
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { options: { challenge: string } };
    expect(typeof body.options.challenge).toBe('string');
    expect(calls.map(call => call.method)).toEqual([
      'createSecretCrudConfirmation',
      'createChallenge',
    ]);
    expect(calls[0].input[0]).toMatchObject({
      action: 'secret_crud_approve',
      requestId: REQUEST_ID,
      nonce: NONCE,
      target: '/workloads/web/APP_SECRET',
    });
  });

  it('start without a session cookie is refused before any store call', async () => {
    const { deps, calls } = fakeSignIn({});
    const response = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'secret_crud_approve',
          requestId: REQUEST_ID,
          nonce: NONCE,
          target: '/workloads/web/APP_SECRET',
        }),
      }),
      deps
    );
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });
});
