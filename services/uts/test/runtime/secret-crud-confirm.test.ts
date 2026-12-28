import { Buffer } from 'node:buffer';
import type { SecretCrudChallengeLookupResult } from '@kilocode/sts-contracts';
import {
  UTS_SECRET_CRUD_CONFIRM_FINISH_PATH,
  UTS_SECRET_CRUD_CONFIRM_PATH,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import {
  SECRET_CRUD_CHALLENGE_LOOKUP_TIMEOUT_MS,
  handleSecretCrudConfirmFinish,
  handleSecretCrudConfirmPage,
  handleSecretCrudConfirmStart,
  secretCrudChallengeLookup,
} from '../../src/signin/secret-crud-confirm';
import type { BrowserSession } from '../../src/signin/store';
import { randomCredential } from '../../src/token/credentials';
import type { WebBrokerProof } from '../../src/web-internal';
import { ORIGIN, fakeSignIn, pageJson } from './signin-support';

const COOKIE = randomCredential();
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const NONCE = 'n'.repeat(43);
const QUERY = `request_id=${REQUEST_ID}&nonce=${NONCE}`;

const BROKER_PROOF: WebBrokerProof = {
  key: 'synthetic-uts-secret-crud-test-broker-key',
  caller: 'uts',
  environment: 'production',
};

function disposable<T extends object>(value: T): { result: T; disposed: () => number } {
  let count = 0;
  const disposeKey = Reflect.get(Symbol, 'dispose') as symbol | undefined;
  const result = { ...value } as T;
  if (disposeKey !== undefined) {
    Object.defineProperty(result, disposeKey, {
      value: () => {
        count += 1;
      },
    });
  }
  return { result, disposed: () => count };
}

const CANONICAL: Exclude<SecretCrudChallengeLookupResult, null> = {
  decision: 'approve',
  operation: 'update',
  environment: 'production',
  folder: '/workloads/web',
  key: 'APP_SECRET',
  approverSub: 'oauth/runtime-user',
};

function storeFailure(failure: 'retryable' | 'permanent'): IdentityStoreError {
  return new IdentityStoreError(failure, {
    sqlState: undefined,
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

function finishRequest(): Request {
  const clientDataJSON = Buffer.from(
    JSON.stringify({ type: 'webauthn.get', challenge: randomCredential(), origin: ORIGIN })
  ).toString('base64url');
  return pageJson(
    UTS_SECRET_CRUD_CONFIRM_FINISH_PATH,
    {
      requestId: REQUEST_ID,
      nonce: NONCE,
      response: {
        id: 'AAAA',
        rawId: 'AAAA',
        type: 'public-key',
        clientExtensionResults: {},
        response: { clientDataJSON, authenticatorData: 'AAAA', signature: 'AAAA' },
      },
    },
    { cookie: COOKIE }
  );
}

function session(): BrowserSession {
  return {
    sessionId: crypto.randomUUID(),
    accountId: 'oauth/runtime-user',
    authTime: new Date(Date.now() - 60_000),
    amr: ['passkey'],
    hasHandle: true,
  };
}

describe('secret-crud confirmation', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('opts in to the STS challenge context on the broker lookup', async () => {
    const calls: unknown[] = [];
    const lookup = secretCrudChallengeLookup(
      {
        secretCrudChallenge: async (request, options) => {
          calls.push([request, options]);
          return CANONICAL;
        },
      },
      {
        key: 'synthetic-uts-secret-crud-test-broker-key',
        caller: 'uts',
        environment: 'production',
      }
    );
    expect(lookup).toBeDefined();
    if (!lookup) throw new Error('expected lookup');
    await expect(lookup({ requestId: REQUEST_ID, nonceHash: 'a'.repeat(64) })).resolves.toEqual(
      CANONICAL
    );
    expect(calls).toEqual([
      [{ requestId: REQUEST_ID, nonceHash: 'a'.repeat(64) }, { includeContext: true }],
    ]);
  });

  it('times out a never-settling broker lookup at the lookup deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const lookup = secretCrudChallengeLookup(
      { secretCrudChallenge: () => new Promise(() => undefined) },
      BROKER_PROOF
    );
    if (!lookup) throw new Error('expected lookup');
    let settled = false;
    const pending = lookup({ requestId: REQUEST_ID, nonceHash: 'a'.repeat(64) });
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    const rejection = expect(pending).rejects.toThrow(/timed out/);

    await vi.advanceTimersByTimeAsync(SECRET_CRUD_CHALLENGE_LOOKUP_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the deadline timer after a fast lookup and disposes its RPC result once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { result, disposed } = disposable(CANONICAL);
    const lookup = secretCrudChallengeLookup(
      { secretCrudChallenge: async () => result },
      BROKER_PROOF
    );
    if (!lookup) throw new Error('expected lookup');
    await expect(lookup({ requestId: REQUEST_ID, nonceHash: 'a'.repeat(64) })).resolves.toEqual(
      CANONICAL
    );
    expect(vi.getTimerCount()).toBe(0);
    expect(disposed()).toBe(1);
  });

  it('preserves validation failure and disposal for an invalid broker answer', async () => {
    const { result, disposed } = disposable({ unexpected: true });
    const lookup = secretCrudChallengeLookup(
      { secretCrudChallenge: async () => result as unknown as SecretCrudChallengeLookupResult },
      BROKER_PROOF
    );
    if (!lookup) throw new Error('expected lookup');
    await expect(lookup({ requestId: REQUEST_ID, nonceHash: 'a'.repeat(64) })).rejects.toThrow(
      'Invalid secret challenge broker response'
    );
    expect(disposed()).toBe(1);
  });

  it('disposes a late broker answer exactly once after the lookup deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const deferred = Promise.withResolvers<SecretCrudChallengeLookupResult>();
    const started = Promise.withResolvers<void>();
    const lookup = secretCrudChallengeLookup(
      {
        secretCrudChallenge: () => {
          started.resolve();
          return deferred.promise;
        },
      },
      BROKER_PROOF
    );
    if (!lookup) throw new Error('expected lookup');
    const pending = lookup({ requestId: REQUEST_ID, nonceHash: 'a'.repeat(64) });
    const rejection = expect(pending).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(SECRET_CRUD_CHALLENGE_LOOKUP_TIMEOUT_MS);
    await rejection;
    await started.promise;

    const { result, disposed } = disposable(CANONICAL);
    deferred.resolve(result);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(disposed()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles a late broker rejection after the lookup deadline without unhandled rejection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const deferred = Promise.withResolvers<SecretCrudChallengeLookupResult>();
    const started = Promise.withResolvers<void>();
    const lookup = secretCrudChallengeLookup(
      {
        secretCrudChallenge: () => {
          started.resolve();
          return deferred.promise;
        },
      },
      BROKER_PROOF
    );
    if (!lookup) throw new Error('expected lookup');
    const pending = lookup({ requestId: REQUEST_ID, nonceHash: 'a'.repeat(64) });
    const rejection = expect(pending).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(SECRET_CRUD_CHALLENGE_LOOKUP_TIMEOUT_MS);
    await rejection;
    await started.promise;

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      deferred.reject(new Error('late broker failure'));
      await new Promise<void>(resolve => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  it('page answers a bounded retryable 503 when the broker lookup stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const accountId = `oauth/lookup-timeout-${crypto.randomUUID()}`;
    const { deps } = fakeSignIn({
      readSession: async () => ({ ...session(), accountId }),
    });
    deps.secretCrudChallenge = secretCrudChallengeLookup(
      { secretCrudChallenge: () => new Promise(() => undefined) },
      BROKER_PROOF
    );
    const responsePromise = handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(SECRET_CRUD_CHALLENGE_LOOKUP_TIMEOUT_MS);
    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    const html = await response.text();
    expect(html).toContain('not available right now');
    expect(html).not.toContain('secret-crud-confirm-button');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('start answers a bounded retryable 503 when the broker lookup stalls', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const accountId = `oauth/lookup-timeout-${crypto.randomUUID()}`;
    const { deps } = fakeSignIn({
      readSession: async () => ({ ...session(), accountId }),
    });
    deps.secretCrudChallenge = secretCrudChallengeLookup(
      { secretCrudChallenge: () => new Promise(() => undefined) },
      BROKER_PROOF
    );
    const responsePromise = handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
      }),
      deps
    );
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(SECRET_CRUD_CHALLENGE_LOOKUP_TIMEOUT_MS);
    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answers 405 to a POST before any session is read', async () => {
    const { deps, calls } = fakeSignIn({ readSession: async () => session() });
    deps.secretCrudChallenge = async () => CANONICAL;
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        method: 'POST',
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(405);
    expect(response.headers.get('Allow')).toBe('GET, HEAD');
    expect(calls).toEqual([]);
  });

  it('shows the canonical STS change (never query-supplied fields) to its approver', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    deps.secretCrudChallenge = async () => CANONICAL;
    // A tampered extra query field must not influence what renders.
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}&target=%2Fevil%2FPWN`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('APPROVE');
    expect(html).toContain('UPDATE');
    expect(html).toContain('production');
    expect(html).toContain('/workloads/web');
    expect(html).toContain('APP_SECRET');
    expect(html).toContain(REQUEST_ID);
    expect(html).toContain(NONCE);
    expect(html).not.toContain('PWN');
    expect(html).toContain('secret-crud-confirm-button');
    const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api') ?? '';
    expect(html).toContain(`id="secret-crud-account-settings" href="${webOrigin}/profile" hidden`);
    expect(html).toContain(
      `id="secret-crud-admin-recovery" href="${webOrigin}/admin/secrets?tab=production&amp;reauth_required=1" hidden`
    );
    expect(html).toContain(
      `id="secret-crud-sign-in" href="${webOrigin}/users/sign_in?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction" hidden`
    );
    expect(html).toContain(
      `id="secret-crud-admin-secrets" href="${webOrigin}/admin/secrets?tab=production" hidden`
    );
    expect(html).toContain('<dl class="details">');
    expect(html).toContain(
      `id="secret-crud-confirm" data-request-id="${REQUEST_ID}" data-nonce="${NONCE}" hidden`
    );
  });

  it('renders requester, reason and ticket when STS supplies them, escaped', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    deps.secretCrudChallenge = async () => ({
      ...CANONICAL,
      requesterSub: 'oauth/<script>alert(1)</script>',
      reasonCode: 'incident_remediation',
      ticketRef: 'KILO-123',
    });
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(
      '<dt>Requester</dt><dd><code>oauth/&lt;script&gt;alert(1)&lt;/script&gt;</code></dd>'
    );
    expect(html).toContain('<dt>Reason</dt><dd><code>incident_remediation</code></dd>');
    expect(html).toContain('<dt>Ticket</dt><dd><code>KILO-123</code></dd>');
    expect(html).not.toContain('<script>alert(1)</script>');
  });

  it('renders byte-identical detail rows when STS supplies no requester, reason or ticket', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    deps.secretCrudChallenge = async () => CANONICAL;
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain(
      '<span class="secret-key"><span class="sr-only">Key: </span>APP_SECRET</span>'
    );
    expect(html).toContain('<details class="disclosure">');
    expect(html.match(/<dl class="details">/g)).toHaveLength(1);
    expect(html).toContain(`<dt>Request</dt><dd><code>${REQUEST_ID}</code></dd>`);
    expect(html).not.toContain('<dt>Requester</dt>');
    expect(html).not.toContain('<dt>Reason</dt>');
    expect(html).not.toContain('<dt>Ticket</dt>');
    expect(html).not.toContain('KILO-123');
  });

  it('renders the related-origin passkey CSP, data-rp-id, and unavailable notice', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    deps.secretCrudChallenge = async () => CANONICAL;
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(200);
    const rpId = deps.config.relyingParty.rpId;
    expect(response.headers.get('Content-Security-Policy')).toContain(
      `connect-src 'self' https://${rpId}/.well-known/webauthn`
    );
    const html = await response.text();
    expect(html).toContain(`data-rp-id="${rpId}"`);
    expect(html).toContain('id="passkey-unavailable"');
  });

  it('recovers to Web admin secrets when there is no handle-backed session', async () => {
    // No session at all: recovery goes to Web's explicit re-auth sign-in (which mints
    // the BFF handle), never to a UTS-only sign-in that would strand the operator.
    const anonymous = fakeSignIn({});
    const webOrigin = resourceOriginOf(anonymous.deps.config.environment, 'kilo-api');
    const reauthUrl = `${webOrigin ?? ''}/admin/secrets?tab=production&amp;reauth_required=1`;
    const signInUrl = `${webOrigin ?? ''}/users/sign_in?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction`;
    const anonymousResponse = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}&target=%2Fevil%2FPWN`),
      anonymous.deps
    );
    expect(anonymousResponse.status).toBe(200);
    const anonymousHtml = await anonymousResponse.text();
    expect(anonymousHtml).toContain(`href="${reauthUrl}"`);
    expect(anonymousHtml).toContain(`href="${signInUrl}"`);
    expect(anonymousHtml).toContain('If you are signed out of Kilo, sign in here first');
    expect(anonymousHtml).toContain('sign in again through Kilo');
    expect(anonymousHtml).not.toContain('secret-crud-confirm-button');
    expect(anonymousHtml).not.toContain('PWN');

    // A handle-less UTS session takes the same recovery, before any STS lookup.
    const handleLess = fakeSignIn({
      readSession: async () => ({ ...session(), hasHandle: false }),
    });
    let lookedUp = false;
    handleLess.deps.secretCrudChallenge = async () => {
      lookedUp = true;
      return CANONICAL;
    };
    const handleLessResponse = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      handleLess.deps
    );
    expect(handleLessResponse.status).toBe(200);
    const handleLessHtml = await handleLessResponse.text();
    expect(handleLessHtml).toContain(`href="${reauthUrl}"`);
    expect(handleLessHtml).toContain(`href="${signInUrl}"`);
    expect(handleLessHtml).not.toContain('secret-crud-confirm-button');
    expect(lookedUp).toBe(false);
  });

  it.each([
    { failure: 'retryable', status: 503, retryAfter: '2' },
    { failure: 'permanent', status: 500, retryAfter: null },
  ] satisfies Array<{
    failure: 'retryable' | 'permanent';
    status: number;
    retryAfter: string | null;
  }>)(
    'renders the right exit for a $failure session read error',
    async ({ failure, status, retryAfter }) => {
      const { deps } = fakeSignIn({
        readSession: async () => {
          throw storeFailure(failure);
        },
      });
      const response = await handleSecretCrudConfirmPage(
        new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
          headers: { Cookie: `__Host-uts_session=${COOKIE}` },
        }),
        deps
      );

      expect(response.status).toBe(status);
      expect(response.headers.get('Retry-After')).toBe(retryAfter);
      const html = await response.text();
      const retry = `href="${UTS_SECRET_CRUD_CONFIRM_PATH}?request_id=${REQUEST_ID}&amp;nonce=${NONCE}"`;
      const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api') ?? '';
      const fallback = `href="${webOrigin}/admin/secrets?tab=production"`;
      if (failure === 'retryable') {
        expect(html).toContain(`${retry} class="back-link">Back</a>`);
        expect(html).not.toContain(fallback);
      } else {
        expect(html).toContain(
          `${fallback} class="back-link">Return to the admin secrets page</a>`
        );
        expect(html).not.toContain(retry);
      }
    }
  );

  it('refuses when STS has no live challenge for the nonce', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    deps.secretCrudChallenge = async () => null;
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(400);
    const refusedHtml = await response.text();
    expect(refusedHtml).toContain('Return to the admin secrets page');
    expect(refusedHtml).toContain('If you are signed out of Kilo, sign in here first');
    expect(refusedHtml).toContain(
      `href="${resourceOriginOf(deps.config.environment, 'kilo-api') ?? ''}/admin/secrets?tab=production"`
    );
    expect(refusedHtml).toContain(
      `href="${resourceOriginOf(deps.config.environment, 'kilo-api') ?? ''}/users/sign_in?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction"`
    );
  });

  it('refuses an incomplete confirmation link', async () => {
    const { deps } = fakeSignIn({ readSession: async () => session() });
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?request_id=${REQUEST_ID}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(400);
  });

  it('start binds the confirmation to the canonical action and target', async () => {
    const { deps, calls } = fakeSignIn({
      readSession: async () => session(),
      createSecretCrudConfirmation: async () => ({
        outcome: 'created',
        passkeys: [
          {
            credentialId: new Uint8Array([1, 2, 3]),
            transports: ['internal'],
            backupEligible: true,
          },
        ],
      }),
    });
    deps.secretCrudChallenge = async () => CANONICAL;
    const response = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
      }),
      deps
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { options: { challenge: string } };
    expect(typeof body.options.challenge).toBe('string');
    const created = calls.find(call => call.method === 'createSecretCrudConfirmation');
    expect(created?.input[0]).toMatchObject({
      action: 'secret_crud_approve',
      requestId: REQUEST_ID,
      nonce: NONCE,
      target: '/workloads/web/APP_SECRET',
      rpId: deps.config.relyingParty.rpId,
    });
    expect(calls.map(call => call.method)).not.toContain('createChallenge');
  });

  it('start does not restrict secret-CRUD confirmations to device-bound passkeys', async () => {
    const accountId = `oauth/${crypto.randomUUID()}`;
    const { deps, calls } = fakeSignIn({
      readSession: async () => ({ ...session(), accountId }),
      createSecretCrudConfirmation: async () => ({ outcome: 'no_passkey' }),
    });
    deps.secretCrudChallenge = async () => ({ ...CANONICAL, approverSub: accountId });
    const response = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
      }),
      deps
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'no_passkey' });
    expect(calls.map(call => call.method)).not.toContain('createChallenge');
    expect(calls.find(call => call.method === 'createSecretCrudConfirmation')?.input).toEqual([
      {
        sessionTokenHash: expect.any(Uint8Array),
        action: 'secret_crud_approve',
        requestId: REQUEST_ID,
        nonce: NONCE,
        target: '/workloads/web/APP_SECRET',
        challengeHash: expect.any(Uint8Array),
        rpId: deps.config.relyingParty.rpId,
      },
    ]);
  });

  it('finish evaluates synced passkey assertions normally without hardware refusal', async () => {
    const { deps, calls } = fakeSignIn({
      readSecretCrudConfirmation: async () => ({
        outcome: 'ok',
        confirmation: {
          id: crypto.randomUUID(),
          action: 'secret_crud_approve',
          requestId: REQUEST_ID,
          nonce: NONCE,
        },
      }),
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'oauth/runtime-user',
        publicKey: new Uint8Array([1, 2, 3]),
        signCount: 0n,
        userHandle: new Uint8Array(32),
        transports: [],
        backupEligible: true,
      }),
      recordPasskeyFailure: async () => undefined,
    });
    const response = await handleSecretCrudConfirmFinish(finishRequest(), deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'passkey_refused' });
    expect(calls.map(call => call.method)).toEqual([
      'readSecretCrudConfirmation',
      'readAssertion',
      'recordPasskeyFailure',
    ]);
    expect(calls[2]?.input[3]).toBe('assertion invalid');
  });

  it('start refuses a session that is not the challenge approver', async () => {
    const { deps, calls } = fakeSignIn({ readSession: async () => session() });
    deps.secretCrudChallenge = async () => ({ ...CANONICAL, approverSub: 'oauth/someone-else' });
    const response = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
      }),
      deps
    );
    expect(response.status).toBe(403);
    expect(calls.map(call => call.method)).not.toContain('createSecretCrudConfirmation');
  });

  it('keeps a failed broker call retryable instead of reporting an expired challenge', async () => {
    const { deps, calls } = fakeSignIn({
      readSession: async () => ({ ...session(), accountId: `oauth/${crypto.randomUUID()}` }),
    });
    deps.secretCrudChallenge = async () => {
      throw new Error('RPC failed');
    };
    const response = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
      }),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    expect(calls.map(call => call.method)).not.toContain('createSecretCrudConfirmation');
  });

  it('start without a session cookie is refused before any store call', async () => {
    const { deps, calls } = fakeSignIn({});
    const response = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
      }),
      deps
    );
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it.each([
    { outcome: 'no_session' as const, status: 401, error: 'no_session' },
    { outcome: 'unknown_challenge' as const, status: 400, error: 'unknown_challenge' },
  ])(
    'returns $error for a non-pending confirmation at finish',
    async ({ outcome, status, error }) => {
      const { deps, calls } = fakeSignIn({
        readSecretCrudConfirmation: async () => ({ outcome }),
      });
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.get', challenge: randomCredential(), origin: ORIGIN })
      ).toString('base64url');
      const response = await handleSecretCrudConfirmFinish(
        pageJson(
          UTS_SECRET_CRUD_CONFIRM_FINISH_PATH,
          {
            requestId: REQUEST_ID,
            nonce: NONCE,
            response: {
              id: 'AAAA',
              rawId: 'AAAA',
              type: 'public-key',
              clientExtensionResults: {},
              response: { clientDataJSON, authenticatorData: 'AAAA', signature: 'AAAA' },
            },
          },
          { cookie: COOKIE }
        ),
        deps
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({ error });
      expect(calls.map(call => call.method)).toEqual(['readSecretCrudConfirmation']);
    }
  );

  it('limits STS ledger lookups per signed-in account, before the approver check (B3-25)', async () => {
    const accountId = `oauth/lookup-${crypto.randomUUID()}`;
    const { deps } = fakeSignIn({ readSession: async () => ({ ...session(), accountId }) });
    let lookups = 0;
    deps.secretCrudChallenge = async () => {
      lookups += 1;
      return { ...CANONICAL, approverSub: 'oauth/someone-else' };
    };
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await handleSecretCrudConfirmPage(
        new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
          headers: { Cookie: `__Host-uts_session=${COOKIE}` },
        }),
        deps
      );
      statuses.push(response.status);
      if (attempt === 10) expect(response.headers.get('Retry-After')).not.toBeNull();
    }
    expect(statuses.slice(0, 10).every(status => status === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(lookups).toBe(10);
    // The start shares the account's window: it answers 429 without a lookup too.
    const start = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
      }),
      deps
    );
    expect(start.status).toBe(429);
    expect(lookups).toBe(10);
  });

  it('page retries a retryable session-store failure with the same request_id and nonce', async () => {
    const { deps } = fakeSignIn({
      readSession: async () => {
        throw storeFailure('retryable');
      },
    });
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    const html = await response.text();
    expect(html).toContain('not available right now');
    expect(html).toContain(
      `href="${UTS_SECRET_CRUD_CONFIRM_PATH}?request_id=${REQUEST_ID}&amp;nonce=${NONCE}"`
    );
  });

  it('exits to production secrets after a permanent session-store failure', async () => {
    const { deps } = fakeSignIn({
      readSession: async () => {
        throw storeFailure('permanent');
      },
    });
    const response = await handleSecretCrudConfirmPage(
      new Request(`${ORIGIN}${UTS_SECRET_CRUD_CONFIRM_PATH}?${QUERY}`, {
        headers: { Cookie: `__Host-uts_session=${COOKIE}` },
      }),
      deps
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('Retry-After')).toBeNull();
    const html = await response.text();
    const webOrigin = resourceOriginOf(deps.config.environment, 'kilo-api') ?? '';
    expect(html).toContain('could not complete');
    expect(html).toContain(`href="${webOrigin}/admin/secrets?tab=production"`);
    expect(html).not.toContain(NONCE);
  });

  it('start answers a retryable session-store failure with a bounded 503', async () => {
    const { deps } = fakeSignIn({
      readSession: async () => {
        throw storeFailure('retryable');
      },
    });
    const response = await handleSecretCrudConfirmStart(
      new Request(`${ORIGIN}/confirm/secret-crud/start`, {
        method: 'POST',
        headers: {
          Cookie: `__Host-uts_session=${COOKIE}`,
          Origin: ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
      }),
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
  });

  it.each([
    { failure: 'retryable' as const, status: 503, error: 'temporarily_unavailable' },
    { failure: 'permanent' as const, status: 500, error: 'server_error' },
  ])(
    'start answers a $failure store failure with a bounded $status',
    async ({ failure, status, error }) => {
      const accountId = `oauth/${crypto.randomUUID()}`;
      const { deps, calls } = fakeSignIn({
        readSession: async () => ({ ...session(), accountId }),
        createSecretCrudConfirmation: async () => {
          throw storeFailure(failure);
        },
      });
      deps.secretCrudChallenge = async () => ({ ...CANONICAL, approverSub: accountId });
      const response = await handleSecretCrudConfirmStart(
        new Request(`${ORIGIN}/confirm/secret-crud/start`, {
          method: 'POST',
          headers: {
            Cookie: `__Host-uts_session=${COOKIE}`,
            Origin: ORIGIN,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
        }),
        deps
      );
      expect(response.status).toBe(status);
      expect(response.headers.get('Retry-After')).toBe(failure === 'retryable' ? '2' : null);
      expect(await response.json()).toEqual({ error });
      expect(calls.map(call => call.method)).toContain('createSecretCrudConfirmation');
    }
  );

  it.each([
    { failure: 'retryable' as const, status: 503, error: 'temporarily_unavailable' },
    { failure: 'permanent' as const, status: 500, error: 'server_error' },
  ])(
    'finish answers a $failure store failure with a bounded $status',
    async ({ failure, status, error }) => {
      const { deps } = fakeSignIn({
        readSecretCrudConfirmation: async () => {
          throw storeFailure(failure);
        },
      });
      const response = await handleSecretCrudConfirmFinish(finishRequest(), deps);
      expect(response.status).toBe(status);
      expect(response.headers.get('Retry-After')).toBe(failure === 'retryable' ? '2' : null);
      expect(await response.json()).toEqual({ error });
    }
  );
});
