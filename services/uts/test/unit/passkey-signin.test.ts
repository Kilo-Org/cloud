import { Buffer } from 'node:buffer';
import { encode } from 'cbor2';
import { describe, expect, it } from 'vitest';
import type { UtsSignInResolveResponse } from '@kilocode/uts-contracts';
import { rawToDerSignature } from '../../scripts/attest-standins';
import type { UtsConfig } from '../../src/env';
import { lastMethodCookie } from '../../src/signin/last-method';
import { handlePasskeyOptions, handlePasskeyVerify } from '../../src/signin/passkey/ceremonies';
import { fakeSignIn, pageJson } from '../runtime/signin-support';
import { config, noSignInMethods } from '../runtime/test-env';

/**
 * A passkey sign-in against a real P-256 assertion: the real verification library checks the
 * signature, and the fake store answers with the credential this test generates, so the success
 * path runs as it does in production. It proves a successful sign-in sets the session cookie and
 * names the method for the page's "Last used" badge (src/signin/passkey/ceremonies.ts).
 */
const encoder = new TextEncoder();

/** A COSE `EC2` public key (RFC 9053) for the ES256 signature WebAuthn uses. */
function coseKey(x: Uint8Array, y: Uint8Array): Uint8Array {
  return encode(
    new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, x],
      [-3, y],
    ])
  );
}

async function assertionOf(relyingParty: { rpId?: string; origin?: string } = {}) {
  const { rpId = config.relyingParty.rpId, origin = config.relyingParty.origins[0] } = relyingParty;
  const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const userHandle = crypto.getRandomValues(new Uint8Array(32));
  const clientData = encoder.encode(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false })
  );
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(rpId))),
    // User present and verified, with a sign count of 1.
    Buffer.from([0x05, 0, 0, 0, 1]),
  ]);
  const signed = Buffer.concat([
    authenticatorData,
    Buffer.from(await crypto.subtle.digest('SHA-256', clientData)),
  ]);
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!('privateKey' in pair)) throw new Error('expected an ECDSA key pair');
  const exported = await crypto.subtle.exportKey('raw', pair.publicKey);
  if (!(exported instanceof ArrayBuffer)) throw new Error('expected binary key bytes');
  const raw = new Uint8Array(exported);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, signed)
  );
  const handle = Buffer.from(userHandle).toString('base64url');
  return {
    publicKey: coseKey(raw.subarray(1, 33), raw.subarray(33)),
    userHandle,
    body: {
      ceremony: 'sign_in' as const,
      response: {
        id: 'credential',
        rawId: 'credential',
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: Buffer.from(clientData).toString('base64url'),
          authenticatorData: authenticatorData.toString('base64url'),
          signature: Buffer.from(rawToDerSignature(signature)).toString('base64url'),
          userHandle: handle,
        },
      },
    },
  };
}

/** A `none` attestation of a fresh ES256 credential, as a browser's registration returns it. */
async function registrationOf() {
  const { rpId } = config.relyingParty;
  const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const clientData = encoder.encode(
    JSON.stringify({
      type: 'webauthn.create',
      challenge,
      origin: config.relyingParty.origins[0],
      crossOrigin: false,
    })
  );
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  if (!('publicKey' in pair)) throw new Error('expected an ECDSA key pair');
  const exported = await crypto.subtle.exportKey('raw', pair.publicKey);
  if (!(exported instanceof ArrayBuffer)) throw new Error('expected binary key bytes');
  const raw = new Uint8Array(exported);
  const credentialId = crypto.getRandomValues(new Uint8Array(32));
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(rpId))),
    // User present, verified, and attested credential data; a sign count of 0.
    Buffer.from([0x45, 0, 0, 0, 0]),
    // No AAGUID, then the credential id's length, the id and its public key.
    Buffer.alloc(16),
    Buffer.from([0, credentialId.length]),
    credentialId,
    coseKey(raw.subarray(1, 33), raw.subarray(33)),
  ]);
  const id = Buffer.from(credentialId).toString('base64url');
  return {
    credentialId: id,
    body: {
      ceremony: 'registration' as const,
      name: 'Laptop',
      response: {
        id,
        rawId: id,
        type: 'public-key' as const,
        clientExtensionResults: {},
        response: {
          clientDataJSON: Buffer.from(clientData).toString('base64url'),
          attestationObject: Buffer.from(
            encode({ fmt: 'none', attStmt: {}, authData: new Uint8Array(authenticatorData) })
          ).toString('base64url'),
          transports: ['internal' as const],
        },
      },
    },
  };
}

describe('passkey sign-in', () => {
  it('sets the session and the last-used cookie on a verified assertion', async () => {
    const assertion = await assertionOf();
    const store = fakeSignIn({
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
      }),
      completeSignIn: async () => ({
        outcome: 'signed_in',
        session: {
          sessionId: crypto.randomUUID(),
          accountId: 'account-1',
          authTime: new Date(),
          amr: ['passkey'],
        },
      }),
    });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', assertion.body),
      store.deps
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'signed_in' });
    const cookies = (response.headers.get('Set-Cookie') ?? '').split(/,\s*(?=__Host-)/);
    expect(cookies).toContain(lastMethodCookie('passkey'));
    expect(cookies.some(cookie => cookie.startsWith('__Host-uts_session='))).toBe(true);
    expect(store.calls.map(call => call.method)).toEqual(['readAssertion', 'completeSignIn']);
  });

  it('names the verified address when the account requires SSO, and sets no session', async () => {
    const assertion = await assertionOf();
    const email = 'member@corp.example';
    const store = fakeSignIn({
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
      }),
      completeSignIn: async () => ({ outcome: 'sso_required', email }),
    });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', assertion.body),
      store.deps
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'sso_required', email });
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(store.calls.map(call => call.method)).toEqual(['readAssertion', 'completeSignIn']);
  });

  it('answers a refusal after verification with its reason alone, never the address', async () => {
    const assertion = await assertionOf();
    const store = fakeSignIn({
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
      }),
      completeSignIn: async () => ({ outcome: 'account_inactive' }),
    });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', assertion.body),
      store.deps
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'account_inactive' });
  });

  it('refuses the app host on the browser flow even when it is the relying party', async () => {
    // `WEBAUTHN_ORIGINS` names the pages that run the ceremony. A deployed relying party is the
    // app host, while only the native flow admits `https://<rpId>`, so a page that ran on the app
    // host is refused here.
    const iosConfig: UtsConfig = {
      ...config,
      relyingParty: { rpId: 'app.kilo.ai', origins: ['https://uts.kiloapps.io'] },
    };
    const assertion = await assertionOf({ rpId: 'app.kilo.ai', origin: 'https://app.kilo.ai' });
    const store = fakeSignIn({
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
      }),
      recordPasskeyFailure: async () => undefined,
    });
    const response = await handlePasskeyVerify(pageJson('/signin/passkey/verify', assertion.body), {
      ...store.deps,
      config: iosConfig,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'passkey_refused' });
    expect(store.calls.map(call => call.method)).toEqual(['readAssertion', 'recordPasskeyFailure']);
  });

  it('answers an unknown credential with the refusal status and reason, plus the signal hint (B3-10)', async () => {
    const assertion = await assertionOf();
    const store = fakeSignIn({ readAssertion: async () => ({ outcome: 'unknown_passkey' }) });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', assertion.body),
      store.deps
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'passkey_refused', unknown_credential: true });
  });

  it.each([
    [{ outcome: 'missing' }, { error: 'passkey_refused', unknown_credential: true }],
    // Web holds the credential for an account it refuses: the provider must keep the passkey.
    [{ outcome: 'refused', reason: 'account_blocked' }, { error: 'passkey_refused' }],
    [{ outcome: 'sso_required' }, { error: 'passkey_refused' }],
  ] satisfies [UtsSignInResolveResponse, object][])(
    'hints at an unknown credential only when Web does not hold it either (%o)',
    async (answer, expected) => {
      const assertion = await assertionOf();
      const store = fakeSignIn({ readAssertion: async () => ({ outcome: 'unknown_passkey' }) });
      const response = await handlePasskeyVerify(
        pageJson('/signin/passkey/verify', assertion.body),
        { ...store.deps, methods: { ...noSignInMethods, resolve: async () => answer } }
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(expected);
    }
  );

  it('answers a registration with every passkey the account now accepts', async () => {
    const registration = await registrationOf();
    const accepted = [
      { userId: 'dXNlcg', credentialIds: ['b2xkZXI', registration.credentialId] },
      { userId: 'b3RoZXI', credentialIds: ['dGhpcmQ'] },
    ];
    const passkeyId = crypto.randomUUID();
    const store = fakeSignIn({
      registerPasskey: async () => ({ outcome: 'registered', passkeyId, accepted }),
    });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', registration.body, { cookie: 'A'.repeat(43) }),
      store.deps
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      outcome: 'registered',
      passkey_id: passkeyId,
      accepted: [
        { user_id: 'dXNlcg', credential_ids: ['b2xkZXI', registration.credentialId] },
        { user_id: 'b3RoZXI', credential_ids: ['dGhpcmQ'] },
      ],
    });
    expect(store.calls.map(call => call.method)).toEqual(['registerPasskey']);
  });

  it('limits sign-in verifications per writer before any store call (B3-10)', async () => {
    const assertion = await assertionOf();
    const store = fakeSignIn({ readAssertion: async () => ({ outcome: 'unknown_passkey' }) });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await handlePasskeyVerify(
        pageJson('/signin/passkey/verify', assertion.body, { clientIp: '198.51.100.81' }),
        store.deps
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 10).every(status => status === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(store.calls.filter(call => call.method === 'readAssertion')).toHaveLength(10);
  });

  it('refuses a step-up without a session cookie or a challenge before opening the store (B3-10)', async () => {
    const assertion = await assertionOf();
    const store = fakeSignIn({});
    const stepUp = { ...assertion.body, ceremony: 'step_up' as const };
    const noCookie = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', stepUp),
      store.deps
    );
    expect(noCookie.status).toBe(401);
    expect(await noCookie.json()).toEqual({ error: 'no_session' });
    const badChallenge = {
      ...stepUp,
      response: {
        ...stepUp.response,
        response: { ...stepUp.response.response, clientDataJSON: 'e30' },
      },
    };
    const noChallenge = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', badChallenge, { cookie: 'A'.repeat(43) }),
      store.deps
    );
    expect(noChallenge.status).toBe(400);
    expect(await noChallenge.json()).toEqual({ error: 'unknown_challenge' });
    expect(store.calls).toEqual([]);
  });

  it('limits session ceremony verifications per writer before the store opens', async () => {
    const assertion = await assertionOf();
    const store = fakeSignIn({});
    const stepUp = {
      ...assertion.body,
      ceremony: 'step_up' as const,
      response: {
        ...assertion.body.response,
        response: { ...assertion.body.response.response, clientDataJSON: 'e30' },
      },
    };
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await handlePasskeyVerify(
        pageJson('/signin/passkey/verify', stepUp, {
          cookie: 'A'.repeat(43),
          clientIp: '198.51.100.83',
        }),
        store.deps
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 10).every(status => status === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(store.calls).toEqual([]);
  });

  it('limits session ceremony challenges per writer before the session read (B3-13)', async () => {
    const store = fakeSignIn({
      createChallenge: async () => ({ outcome: 'created', registration: null, passkeys: [] }),
    });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await handlePasskeyOptions(
        pageJson(
          '/signin/passkey/options',
          { ceremony: 'step_up' },
          { cookie: 'A'.repeat(43), clientIp: '198.51.100.82' }
        ),
        store.deps
      );
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 10).every(status => status !== 429)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(store.calls.filter(call => call.method === 'createChallenge')).toHaveLength(10);
  });
});
