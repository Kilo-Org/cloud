import { Buffer } from 'node:buffer';
import { encode } from 'cbor2';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { PASSKEY_RP_NAME, type UtsSignInResolveResponse } from '@kilocode/uts-contracts';
import type { UtsConfig } from '../../src/env';
import { lastMethodCookie } from '../../src/signin/last-method';
import type { PasskeyDescriptor, RegistrationInput } from '../../src/signin/store';
import {
  RegistrationResponseSchema,
  handlePasskeyOptions,
  handlePasskeyVerify,
} from '../../src/signin/passkey/ceremonies';
import { AuthenticationResponseSchema } from '../../src/signin/passkey/assertion';

import { fakeSignIn, pageJson } from '../runtime/signin-support';
import { config, noSignInMethods } from '../runtime/test-env';
import {
  BE,
  BS,
  UP_UV,
  passkeyCredential,
  passkeyAssertion as assertionOf,
} from '../passkey-support';

const encoder = new TextEncoder();

/**
 * A `none` attestation of a fresh device-bound credential, as a browser's registration
 * returns it, from the authenticator `aaguid` names (none by default).
 */
async function registrationOf(
  aaguid: Uint8Array = new Uint8Array(16),
  curve: 'P-256' | 'P-384' = 'P-256'
) {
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
  const credential = await passkeyCredential(curve);
  const credentialId = credential.id;
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(rpId))),
    // User present, verified, and attested credential data; a sign count of 0.
    Buffer.from([0x45, 0, 0, 0, 0]),
    // The AAGUID, then the credential id's length, the id and its public key.
    Buffer.from(aaguid),
    Buffer.from([0, credentialId.length]),
    credentialId,
    credential.publicKey,
  ]);
  const id = Buffer.from(credentialId).toString('base64url');
  return {
    credential,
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
  it.each(['P-256', 'P-384'] as const)('registers and signs in with %s', async curve => {
    const registration = await registrationOf(undefined, curve);
    const passkeyId = crypto.randomUUID();
    let saved: RegistrationInput | undefined;
    const store = fakeSignIn({
      registerPasskey: async input => {
        saved = input;
        return { outcome: 'registered', passkeyId, accepted: [] };
      },
      readAssertion: async ({ credentialId }) => {
        if (!saved || !Buffer.from(credentialId).equals(saved.credentialId)) {
          return { outcome: 'unknown_passkey' };
        }
        return {
          outcome: 'ok',
          passkeyId,
          accountId: 'account-1',
          publicKey: saved.publicKey,
          signCount: saved.signCount,
          userHandle: registration.credential.userHandle,
          transports: saved.transports,
          backupEligible: saved.backupEligible,
        };
      },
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
    const enrolled = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', registration.body, { cookie: 'A'.repeat(43) }),
      store.deps
    );
    expect(enrolled.status).toBe(201);
    const assertion = await assertionOf({ credential: registration.credential });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', assertion.body),
      store.deps
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'signed_in' });
    const cookies = (response.headers.get('Set-Cookie') ?? '').split(/,\s*(?=__Host-)/);
    expect(cookies).toContain(lastMethodCookie('passkey'));
    expect(cookies.some(cookie => cookie.startsWith('__Host-uts_session='))).toBe(true);
    expect(store.calls.map(call => call.method)).toEqual([
      'registerPasskey',
      'readAssertion',
      'completeSignIn',
    ]);
  });

  it.each([
    ['omitted', undefined],
    ['null', null],
    ['empty', ''],
  ] as const)(
    'signs in a discoverable assertion when userHandle is %s',
    async (_name, userHandle) => {
      const assertion = await assertionOf();
      const response = {
        ...assertion.response,
        response: { ...assertion.response.response } as {
          clientDataJSON: string;
          authenticatorData: string;
          signature: string;
          userHandle?: unknown;
        },
      };
      if (userHandle === undefined) {
        delete response.response.userHandle;
      } else {
        response.response.userHandle = userHandle;
      }
      const store = fakeSignIn({
        readAssertion: async () => ({
          outcome: 'ok',
          passkeyId: crypto.randomUUID(),
          accountId: 'account-1',
          publicKey: assertion.publicKey,
          signCount: 0n,
          userHandle: assertion.userHandle,
          transports: [],
          backupEligible: true,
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
      const result = await handlePasskeyVerify(
        pageJson('/signin/passkey/verify', { ceremony: 'sign_in', response }),
        store.deps
      );
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ outcome: 'signed_in' });
      expect(result.headers.get('Set-Cookie') ?? '').toContain('__Host-uts_session=');
      expect(store.calls.map(call => call.method)).toEqual(['readAssertion', 'completeSignIn']);
    }
  );

  it('refuses a valid assertion naming a different non-empty user handle', async () => {
    const assertion = await assertionOf();
    const response = {
      ...assertion.response,
      response: { ...assertion.response.response, userHandle: 'b3RoZXItdXNlcg' },
    };
    const store = fakeSignIn({
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
        backupEligible: true,
      }),
      recordPasskeyFailure: async () => undefined,
      completeSignIn: async () => {
        throw new Error('completeSignIn must not be called for a mismatched user handle');
      },
    });
    const result = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', { ceremony: 'sign_in', response }),
      store.deps
    );
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: 'passkey_refused' });
    expect(result.headers.get('Set-Cookie')).toBeNull();
    expect(store.calls.map(call => call.method)).toEqual(['readAssertion', 'recordPasskeyFailure']);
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
        backupEligible: true,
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
        backupEligible: true,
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
        backupEligible: true,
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

  it('offers ES384 first and only ES256 as a registration fallback', async () => {
    const store = fakeSignIn({
      createChallenge: async () => ({
        outcome: 'created',
        registration: { accountEmail: 'user@example.com', userHandle: new Uint8Array(32) },
        passkeys: [],
      }),
    });
    const response = await handlePasskeyOptions(
      pageJson('/signin/passkey/options', { ceremony: 'registration' }, { cookie: 'A'.repeat(43) }),
      store.deps
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      options: {
        rp: { name: PASSKEY_RP_NAME },
        pubKeyCredParams: [
          { type: 'public-key', alg: -35 },
          { type: 'public-key', alg: -7 },
        ],
      },
    });
  });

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

describe('passkey step-up admits synced and device-bound passkeys', () => {
  const cookie = 'A'.repeat(43);
  const synced: PasskeyDescriptor = {
    credentialId: new Uint8Array([1]),
    transports: ['hybrid', 'internal'],
    backupEligible: true,
  };
  const deviceBound: PasskeyDescriptor = {
    credentialId: new Uint8Array([2]),
    transports: ['nfc', 'usb'],
    backupEligible: false,
  };
  const AllowedSchema = z.object({
    options: z.object({ allowCredentials: z.array(z.object({ id: z.string() })) }),
  });

  async function stepUpVerify(backupEligible: boolean, flags = UP_UV) {
    const assertion = await assertionOf({ flags });
    const store = fakeSignIn({
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
        backupEligible,
      }),
      completeStepUp: async () => ({
        outcome: 'completed',
        stepUpId: crypto.randomUUID(),
        expiresAt: new Date('2026-12-18T12:10:00Z'),
        handleUpdated: false,
      }),
      recordPasskeyFailure: async () => undefined,
    });
    const response = await handlePasskeyVerify(
      pageJson('/signin/passkey/verify', { ...assertion.body, ceremony: 'step_up' }, { cookie }),
      { ...store.deps, config }
    );
    return { response, calls: store.calls };
  }

  it('offers every stored passkey, synced or device-bound, without filtering', async () => {
    const store = fakeSignIn({
      createChallenge: async () => ({
        outcome: 'created',
        registration: null,
        passkeys: [synced, deviceBound],
      }),
    });
    const response = await handlePasskeyOptions(
      pageJson('/signin/passkey/options', { ceremony: 'step_up' }, { cookie }),
      { ...store.deps, config }
    );
    expect(response.status).toBe(200);
    expect(store.calls[0]?.input[0]).not.toHaveProperty('deviceBoundOnly');
    const { options } = AllowedSchema.parse(await response.json());
    expect(options.allowCredentials.map(item => item.id)).toEqual(['AQ', 'Ag']);
  });

  it.each([true, false])('admits a passkey with backup eligibility %s', async backupEligible => {
    const { response, calls } = await stepUpVerify(backupEligible);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'step_up_completed' });
    expect(calls.map(call => call.method)).toEqual(['readAssertion', 'completeStepUp']);
  });

  it('admits a synced backup-eligible assertion', async () => {
    const { response, calls } = await stepUpVerify(true, UP_UV | BE | BS);
    expect(response.status).toBe(200);
    expect(calls.map(call => call.method)).toEqual(['readAssertion', 'completeStepUp']);
  });

  it('refuses a backed-up assertion without backup eligibility as invalid', async () => {
    // BS without BE is malformed (WebAuthn section 6.1): the library refuses the assertion.
    const { response } = await stepUpVerify(false, UP_UV | BS);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'passkey_refused' });
  });
});

describe('passkey registration naming', () => {
  /** The verified registration's stored name for a page that sent `name`. */
  async function registeredName(name: string, aaguid: Uint8Array) {
    const registration = await registrationOf(aaguid);
    const store = fakeSignIn({
      registerPasskey: async () => ({
        outcome: 'registered',
        passkeyId: crypto.randomUUID(),
        accepted: [],
      }),
    });
    const response = await handlePasskeyVerify(
      pageJson(
        '/signin/passkey/verify',
        { ...registration.body, name },
        { cookie: 'A'.repeat(43) }
      ),
      store.deps
    );
    expect(response.status).toBe(201);
    return store.calls[0]?.input[0];
  }

  const yubiKey = Buffer.from('cb69481e8ff7403993ec0a2729a154a8', 'hex');

  it('names a passkey sent with the generic default after its authenticator', async () => {
    expect(await registeredName('Passkey', yubiKey)).toMatchObject({
      name: 'YubiKey 5 Series',
      aaguid: 'cb69481e-8ff7-4039-93ec-0a2729a154a8',
      backupEligible: false,
    });
  });

  it.each([
    ['ea9b8d66-4d01-1d21-3ce4-b6b48cb575d4', 'Google Password Manager'],
    ['50726f74-6f6e-5061-7373-50726f746f6e', 'Proton Pass'],
  ])(
    'stores and names an AAGUID without RFC 9562 version or variant nibbles (%s)',
    async (aaguid, name) => {
      expect(
        await registeredName('Passkey', Buffer.from(aaguid.replaceAll('-', ''), 'hex'))
      ).toMatchObject({ name, aaguid });
    }
  );

  it('keeps a name the owner chose, even for a listed authenticator', async () => {
    expect(await registeredName('Work key', yubiKey)).toMatchObject({ name: 'Work key' });
  });

  it('keeps the generic default for an unlisted or zero AAGUID', async () => {
    expect(await registeredName('Passkey', new Uint8Array(16))).toMatchObject({
      name: 'Passkey',
    });
  });
});

describe('a native bridge assertion', () => {
  // iOS `react-native-passkeys` serializes absent optional members as null.
  const native = (
    overrides: Record<string, unknown> = {},
    response: Record<string, unknown> = {}
  ) => ({
    id: 'Y3JlZA',
    rawId: 'Y3JlZA',
    type: 'public-key',
    authenticatorAttachment: null,
    clientExtensionResults: null,
    response: {
      clientDataJSON: 'Y2xpZW50',
      authenticatorData: 'YXV0aA',
      signature: 'c2ln',
      userHandle: null,
      attestationObject: null,
      ...response,
    },
    ...overrides,
  });

  it.each([null, ''])('parses with a %j user handle and null optional members', userHandle => {
    expect(AuthenticationResponseSchema.parse(native({}, { userHandle }))).toEqual({
      id: 'Y3JlZA',
      rawId: 'Y3JlZA',
      type: 'public-key',
      authenticatorAttachment: undefined,
      clientExtensionResults: {},
      response: {
        clientDataJSON: 'Y2xpZW50',
        authenticatorData: 'YXV0aA',
        signature: 'c2ln',
        userHandle: undefined,
      },
    });
  });

  it('reads a null rawId as the id and drops the null attestation object', () => {
    const parsed = AuthenticationResponseSchema.parse(native({ rawId: null }));
    expect(parsed.rawId).toBe('Y3JlZA');
    expect(Object.keys(parsed.response)).not.toContain('attestationObject');
    expect(AuthenticationResponseSchema.parse(native({ rawId: undefined })).rawId).toBe('Y3JlZA');
  });

  it('keeps a real user handle and attachment', () => {
    const parsed = AuthenticationResponseSchema.parse(
      native({ authenticatorAttachment: 'platform' }, { userHandle: 'dXNlcg' })
    );
    expect(parsed.authenticatorAttachment).toBe('platform');
    expect(parsed.response.userHandle).toBe('dXNlcg');
  });

  it.each([
    ['array extension results', native({ clientExtensionResults: [] })],
    ['string extension results', native({ clientExtensionResults: 'x' })],
    ['an unknown attachment', native({ authenticatorAttachment: 'roaming' })],
    ['a missing signature', native({}, { signature: undefined })],
    ['a null signature', native({}, { signature: null })],
    ['a non-base64url signature', native({}, { signature: 'not base64!' })],
    ['a non-base64url user handle', native({}, { userHandle: 'a b' })],
    ['an unknown top-level member', native({ extra: 1 })],
    ['an unknown response member', native({}, { unexpected: 'x' })],
    ['a non-null attestation object', native({}, { attestationObject: 'YXR0' })],
    ['a non-base64url rawId', native({ rawId: 'a b' })],
  ])('rejects %s', (_name, body) => {
    expect(AuthenticationResponseSchema.safeParse(body).success).toBe(false);
  });
});

describe('a native bridge attestation', () => {
  const native = (
    overrides: Record<string, unknown> = {},
    response: Record<string, unknown> = {}
  ) => ({
    id: 'Y3JlZA',
    rawId: 'Y3JlZA',
    type: 'public-key',
    authenticatorAttachment: null,
    clientExtensionResults: null,
    response: {
      clientDataJSON: 'Y2xpZW50',
      attestationObject: 'YXR0',
      authenticatorData: null,
      transports: null,
      publicKeyAlgorithm: null,
      publicKey: null,
      ...response,
    },
    ...overrides,
  });

  it('parses null optional members as absent', () => {
    expect(RegistrationResponseSchema.parse(native())).toEqual({
      id: 'Y3JlZA',
      rawId: 'Y3JlZA',
      type: 'public-key',
      authenticatorAttachment: undefined,
      clientExtensionResults: {},
      response: {
        clientDataJSON: 'Y2xpZW50',
        attestationObject: 'YXR0',
        authenticatorData: undefined,
        transports: undefined,
        publicKeyAlgorithm: undefined,
        publicKey: undefined,
      },
    });
  });

  it('keeps present optional members', () => {
    const parsed = RegistrationResponseSchema.parse(
      native(
        { authenticatorAttachment: 'platform' },
        {
          authenticatorData: 'YXV0aA',
          transports: ['internal', 'hybrid'],
          publicKeyAlgorithm: -7,
          publicKey: 'a2V5',
        }
      )
    );
    expect(parsed.authenticatorAttachment).toBe('platform');
    expect(parsed.response).toMatchObject({
      authenticatorData: 'YXV0aA',
      transports: ['internal', 'hybrid'],
      publicKeyAlgorithm: -7,
      publicKey: 'a2V5',
    });
  });

  it('derives the accepted transports from the shared contract constant', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/uts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof UtsContracts>();
      return {
        ...actual,
        PASSKEY_TRANSPORTS: ['x-drift-check-transport'] as never,
      };
    });
    try {
      const { RegistrationResponseSchema: mockedSchema } =
        await import('../../src/signin/passkey/ceremonies');
      const registration = (transports: string[]) => ({
        id: 'Y3JlZA',
        rawId: 'Y3JlZA',
        type: 'public-key',
        authenticatorAttachment: null,
        clientExtensionResults: null,
        response: {
          clientDataJSON: 'Y2xpZW50',
          attestationObject: 'YXR0',
          transports,
        },
      });
      expect(mockedSchema.safeParse(registration(['x-drift-check-transport'])).success).toBe(true);
      expect(mockedSchema.safeParse(registration(['internal'])).success).toBe(false);
    } finally {
      vi.doUnmock('@kilocode/uts-contracts');
      vi.resetModules();
    }
  });

  it.each([
    ['a null client data', native({}, { clientDataJSON: null })],
    ['a null attestation object', native({}, { attestationObject: null })],
    ['an unknown response member', native({}, { unexpected: 'x' })],
    ['an unknown transport', native({}, { transports: ['carrier-pigeon'] })],
    ['array extension results', native({ clientExtensionResults: [] })],
  ])('rejects %s', (_name, body) => {
    expect(RegistrationResponseSchema.safeParse(body).success).toBe(false);
  });
});
