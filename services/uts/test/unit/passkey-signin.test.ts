import { Buffer } from 'node:buffer';
import { encode } from 'cbor2';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  UTS_SECRET_CRUD_CONFIRM_FINISH_PATH,
  type UtsSignInResolveResponse,
} from '@kilocode/uts-contracts';
import { rawToDerSignature } from '../../scripts/attest-standins';
import type { UtsConfig } from '../../src/env';
import { lastMethodCookie } from '../../src/signin/last-method';
import type { ChallengeResult, PasskeyDescriptor } from '../../src/signin/store';
import {
  RegistrationResponseSchema,
  handlePasskeyOptions,
  handlePasskeyVerify,
} from '../../src/signin/passkey/ceremonies';
import { AuthenticationResponseSchema } from '../../src/signin/passkey/assertion';
import { handleSecretCrudConfirmFinish } from '../../src/signin/secret-crud-confirm';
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

/** User present and verified: the flags of a device-bound assertion. */
const UP_UV = 0x05;
/** The backup-eligible (BE) and backup state (BS) flags (WebAuthn section 6.1). */
const BE = 0x08;
const BS = 0x10;

async function assertionOf(
  relyingParty: { rpId?: string; origin?: string } = {},
  flags: number = UP_UV
) {
  const { rpId = config.relyingParty.rpId, origin = config.relyingParty.origins[0] } = relyingParty;
  const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const userHandle = crypto.getRandomValues(new Uint8Array(32));
  const clientData = encoder.encode(
    JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false })
  );
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(rpId))),
    // The flags (user present and verified by default), with a sign count of 1.
    Buffer.from([flags, 0, 0, 0, 1]),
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

/**
 * A `none` attestation of a fresh device-bound ES256 credential, as a browser's registration
 * returns it, from the authenticator `aaguid` names (none by default).
 */
async function registrationOf(aaguid: Uint8Array = new Uint8Array(16)) {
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
    // The AAGUID, then the credential id's length, the id and its public key.
    Buffer.from(aaguid),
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

/**
 * `UTS_STEP_UP_REQUIRE_HARDWARE_PASSKEY` (src/signin/passkey/hardware.ts): off, a step-up offers
 * and admits every passkey of the account exactly as before; on, it offers and admits only a
 * device-bound one, and refuses a synced one before its signature is checked.
 */
describe('hardware passkey step-up rule', () => {
  const cookie = 'A'.repeat(43);
  const hardwareConfig: UtsConfig = { ...config, stepUpRequireHardwarePasskey: true };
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

  async function stepUpOptions(ruleConfig: UtsConfig, created: ChallengeResult) {
    const store = fakeSignIn({ createChallenge: async () => created });
    const response = await handlePasskeyOptions(
      pageJson('/signin/passkey/options', { ceremony: 'step_up' }, { cookie }),
      { ...store.deps, config: ruleConfig }
    );
    return { response, input: store.calls[0]?.input[0] };
  }

  async function stepUpVerify(ruleConfig: UtsConfig, backupEligible: boolean, flags = UP_UV) {
    const assertion = await assertionOf({}, flags);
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
      { ...store.deps, config: ruleConfig }
    );
    return { response, calls: store.calls };
  }

  it('offers every stored passkey, synced or device-bound, and asks for no filter while off', async () => {
    const { response, input } = await stepUpOptions(config, {
      outcome: 'created',
      registration: null,
      passkeys: [synced, deviceBound],
    });
    expect(response.status).toBe(200);
    expect(input).not.toHaveProperty('deviceBoundOnly');
    const { options } = AllowedSchema.parse(await response.json());
    expect(options.allowCredentials.map(item => item.id)).toEqual(['AQ', 'Ag']);
  });

  it('asks the store for device-bound passkeys only and offers what it returns while on', async () => {
    const { response, input } = await stepUpOptions(hardwareConfig, {
      outcome: 'created',
      registration: null,
      passkeys: [deviceBound],
    });
    expect(response.status).toBe(200);
    expect(input).toMatchObject({ ceremony: 'step_up', deviceBoundOnly: true });
    const { options } = AllowedSchema.parse(await response.json());
    expect(options.allowCredentials.map(item => item.id)).toEqual(['Ag']);
  });

  it('answers an account without a device-bound passkey with a non-retryable refusal', async () => {
    const { response } = await stepUpOptions(hardwareConfig, {
      outcome: 'hardware_passkey_required',
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'hardware_passkey_required' });
  });

  it('never filters a sign-in or a registration challenge', async () => {
    for (const ceremony of ['sign_in', 'registration'] as const) {
      const store = fakeSignIn({
        createChallenge: async () => ({ outcome: 'gate_required' }),
      });
      await handlePasskeyOptions(pageJson('/signin/passkey/options', { ceremony }, { cookie }), {
        ...store.deps,
        config: hardwareConfig,
      });
      expect(store.calls[0]?.input[0]).toMatchObject({ ceremony });
      expect(store.calls[0]?.input[0]).not.toHaveProperty('deviceBoundOnly');
    }
  });

  it.each([true, false])(
    'admits a passkey with backup eligibility %s while off, as before',
    async backupEligible => {
      const { response, calls } = await stepUpVerify(config, backupEligible);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ outcome: 'step_up_completed' });
      expect(calls.map(call => call.method)).toEqual(['readAssertion', 'completeStepUp']);
    }
  );

  it('admits a device-bound passkey while on', async () => {
    const { response, calls } = await stepUpVerify(hardwareConfig, false);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: 'step_up_completed' });
    expect(calls.map(call => call.method)).toEqual(['readAssertion', 'completeStepUp']);
  });

  it('refuses a synced passkey while on, records the refusal and completes nothing', async () => {
    const { response, calls } = await stepUpVerify(hardwareConfig, true);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'hardware_passkey_required' });
    expect(calls.map(call => call.method)).toEqual(['readAssertion', 'recordPasskeyFailure']);
    expect(calls[1]?.input.slice(2)).toEqual(['step_up', 'hardware passkey required']);
  });

  it.each([
    ['backup-eligible (BE)', UP_UV | BE],
    ['backed-up (BE and BS)', UP_UV | BE | BS],
  ])(
    'refuses a passkey stored as device-bound whose verified assertion is %s while on',
    async (_flags, flags) => {
      const { response, calls } = await stepUpVerify(hardwareConfig, false, flags);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'hardware_passkey_required' });
      // The signature verified, then the signed flags refused it: no step-up is written.
      expect(calls.map(call => call.method)).toEqual(['readAssertion', 'recordPasskeyFailure']);
      expect(calls[1]?.input.slice(2)).toEqual(['step_up', 'hardware passkey required']);
    }
  );

  it('admits the same backup-eligible assertion while off, as before', async () => {
    const { response, calls } = await stepUpVerify(config, false, UP_UV | BE | BS);
    expect(response.status).toBe(200);
    expect(calls.map(call => call.method)).toEqual(['readAssertion', 'completeStepUp']);
  });

  it('refuses a backed-up assertion without backup eligibility as invalid', async () => {
    // BS without BE is malformed (WebAuthn section 6.1): the library refuses the assertion.
    const { response } = await stepUpVerify(hardwareConfig, false, UP_UV | BS);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'passkey_refused' });
  });

  /** A secret-CRUD confirmation finish of a stored device-bound passkey's assertion. */
  async function secretCrudFinish(ruleConfig: UtsConfig, flags: number) {
    const assertion = await assertionOf({}, flags);
    const requestId = crypto.randomUUID();
    const nonce = 'n'.repeat(43);
    const store = fakeSignIn({
      readSecretCrudConfirmation: async () => ({
        outcome: 'ok',
        confirmation: { id: crypto.randomUUID(), action: 'secret_crud_approve', requestId, nonce },
      }),
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: crypto.randomUUID(),
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
        backupEligible: false,
      }),
      // A completion the test stops at, so the admitted path is visible without a redirect.
      completeSecretCrudConfirmation: async () => ({ outcome: 'challenge_used' }),
      recordPasskeyFailure: async () => undefined,
    });
    const response = await handleSecretCrudConfirmFinish(
      pageJson(
        UTS_SECRET_CRUD_CONFIRM_FINISH_PATH,
        { requestId, nonce, response: assertion.body.response },
        { cookie }
      ),
      { ...store.deps, config: ruleConfig }
    );
    return { response, calls: store.calls };
  }

  it.each([UP_UV | BE, UP_UV | BE | BS])(
    'refuses a secret-CRUD confirmation whose verified assertion has flags %i while on',
    async flags => {
      const { response, calls } = await secretCrudFinish(hardwareConfig, flags);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'hardware_passkey_required' });
      expect(calls.map(call => call.method)).toEqual([
        'readSecretCrudConfirmation',
        'readAssertion',
        'recordPasskeyFailure',
      ]);
      expect(calls[2]?.input.slice(2)).toEqual(['step_up', 'hardware passkey required']);
    }
  );

  it('completes a secret-CRUD confirmation of a device-bound assertion while on', async () => {
    const { calls } = await secretCrudFinish(hardwareConfig, UP_UV);
    expect(calls.map(call => call.method)).toEqual([
      'readSecretCrudConfirmation',
      'readAssertion',
      'completeSecretCrudConfirmation',
    ]);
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
