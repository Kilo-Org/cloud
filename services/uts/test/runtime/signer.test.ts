import { runInDurableObject } from 'cloudflare:test';
import {
  signerOfPublicJwk,
  signerOfTokenKid,
  tokenKid,
  UTS_LOGOUT_TOKEN_JWT_TYPE,
  UtsPublicJwkSchema,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import {
  calculateJwkThumbprint,
  createLocalJWKSet,
  decodeProtectedHeader,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGNING_CONTINUATION_MS } from '../../src/dos/signing-continuations';
import { getSignerStub } from '../../src/dos/stubs';
import type { UtsSignerDO } from '../../src/dos/UtsSignerDO';
import { PrivateJwkSchema } from '../../src/keys/ed25519';
import { signerForGrant } from '../../src/keys/signer-choice';
import {
  KID_REMOVAL_RECEIPT_MS,
  OIDC_ES384_STATE_KEY,
  OidcEs384StateSchema,
  SignerStateSchema,
  type SignerState,
  type StoredSignerState,
} from '../../src/keys/lifecycle';
import { shake256 } from '../../src/keys/shake256';
import { logoutTokenClaims, logoutTokenSignerAccess } from '../../src/token/mint';
import { claims, keySet, resetSigner, restartSigner, fixtureRpcAuth } from './support';
import { config, env } from './test-env';

const DAY = 24 * 60 * 60 * 1000;
const RETIRED_WINDOW = 70 * 60 * 1000;
const SIGNER = 5;

const signer = () => getSignerStub(env, config, SIGNER);

async function storedState(): Promise<StoredSignerState> {
  return await runInDurableObject(signer(), async (_instance, state) =>
    SignerStateSchema.parse(await state.storage.get('signer-state'))
  );
}

async function storedOidcState(): Promise<SignerState> {
  return await runInDurableObject(signer(), async (_instance, state) =>
    OidcEs384StateSchema.parse(await state.storage.get(OIDC_ES384_STATE_KEY))
  );
}

async function storedAlarm(): Promise<number | null> {
  return await runInDurableObject(signer(), (_instance, state) => state.storage.getAlarm());
}

/** The published keys over RPC, as a key-set shard reads them. */
async function published() {
  const result = await signer().publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER), {
    oidcAlgs: true,
  });
  if (result.status !== 'ok') throw new Error(`answered ${result.status}`);
  return result;
}

const allPublishedKids = async () => (await published()).keys.map(key => key.kid);

/** The published token kids; the `ES384` OIDC kids follow them in the answer. */
const publishedKids = async () =>
  (await allPublishedKids()).filter(kid => signerOfTokenKid(kid) !== null);

/** Runs `step` inside the object as if the clock read `at`. */
async function inObjectAt<R>(at: number, step: (instance: UtsSignerDO) => Promise<R>): Promise<R> {
  return await runInDurableObject(signer(), async (instance: UtsSignerDO) => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
    try {
      return await step(instance);
    } finally {
      clock.mockRestore();
    }
  });
}

/** Runs the object's alarm as if the clock read `at`, and returns the alarm it stores next. */
async function alarmAt(at: number): Promise<number | null> {
  await inObjectAt(at, instance => instance.alarm());
  return await storedAlarm();
}

const CLIENT_ID = 'https://client.example.com/oauth/client.json';

/** An ID-token claim set the development signer accepts. */
function idClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: config.endpoints.issuer,
    sub: 'user-test',
    aud: CLIENT_ID,
    iat: now,
    exp: now + 300,
    auth_time: now - 30,
    amr: ['pwd'],
    nonce: 'n-0S6_WzA2Mj',
    at_hash: 'p2LHG4H-8pYDc0hyVOo3iIHvZJUqe9tbj3jESOuXbkY',
    email: 'user@example.com',
    email_verified: true,
    ...overrides,
  };
}

/** An ID-token base claim set, which the combined signer binds `at_hash` to. */
function idBaseClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const { at_hash: _atHash, ...base } = idClaims(overrides);
  return base;
}

async function verify(token: string) {
  return await jwtVerify(token, createLocalJWKSet(await keySet()), {
    issuer: config.endpoints.issuer,
    audience: 'gateway',
    typ: 'at+jwt',
    algorithms: ['ML-DSA-87', 'EdDSA'],
  });
}

beforeEach(async () => {
  await resetSigner(SIGNER);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('signer keys', () => {
  it('publishes a current and a next token and OIDC key under kids of this signer, without private parts', async () => {
    const { signer: index, keys } = await published();
    expect(index).toBe(SIGNER);
    expect(keys.map(key => key.alg)).toEqual(['ML-DSA-87', 'ML-DSA-87', 'ES384', 'ES384']);
    for (const key of keys) {
      expect(UtsPublicJwkSchema.parse(key)).toEqual(key);
      expect(signerOfPublicJwk(key)).toBe(SIGNER);
      expect(Object.keys(key)).not.toContain('d');
    }
  });

  it('publishes the token keys alone to a caller that does not ask for the OIDC keys', async () => {
    const { keys } = await published();
    const tokenKeys = keys.filter(key => key.kty !== 'EC');
    expect(tokenKeys).toHaveLength(2);
    for (const options of [undefined, {}, { oidcAlgs: false }]) {
      expect(
        await signer().publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER), options)
      ).toEqual({ status: 'ok', signer: SIGNER, keys: tokenKeys });
    }
  });

  it('keeps key material in KV, with no signer SQL tables', async () => {
    await published();
    await runInDurableObject(signer(), async (_instance, state) => {
      const tables = state.storage.sql
        .exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .toArray()
        .map(row => row.name)
        .filter(name => !name.startsWith('_cf_') && !name.startsWith('sqlite_'));
      expect(tables).toEqual([]);
    });
    const stored = await storedState();
    const priv = stored.current.privateJwk;
    expect((priv.kty === 'AKP' ? priv.priv : priv.d).length).toBeGreaterThan(0);
  });

  it('keeps its keys across a restart', async () => {
    const before = await published();
    await restartSigner(SIGNER);
    expect(await published()).toEqual(before);
  });

  it('answers misconfigured, and creates no keys, under a name that is not its own signer name', async () => {
    const reason = 'signer object was not created by its signer name';
    for (const name of ['production:signer:01', 'development:feed:01']) {
      const stub = env.UTS_SIGNER_DO.getByName(name);
      expect(await stub.publicKeys()).toEqual({ status: 'misconfigured', reason });
      expect(await stub.sign(claims())).toEqual({ status: 'misconfigured', reason });
      expect(await stub.signMany([claims()])).toEqual({ status: 'misconfigured', reason });
      expect(await stub.signManyWithIdToken([claims()], idBaseClaims())).toEqual({
        status: 'misconfigured',
        reason,
      });
      expect(await stub.signIdToken(idClaims())).toEqual({ status: 'misconfigured', reason });
      expect(await stub.removeKid('uts-token-01-unknown')).toEqual({
        status: 'misconfigured',
        reason,
      });
      const stored = await runInDurableObject(stub, async (_instance, state) => ({
        keys: [...(await state.storage.list()).keys()],
        alarm: await state.storage.getAlarm(),
      }));
      expect(stored).toEqual({ keys: [], alarm: null });
    }
  });

  it('creates its keys under its own signer name, unscoped in development', async () => {
    const result = await env.UTS_SIGNER_DO.getByName('development:signer:02').publicKeys(
      fixtureRpcAuth('signer', 'publicKeys', 2)
    );
    expect(result).toMatchObject({ status: 'ok', signer: 2 });
  });

  it("refuses stored keys in any object but that signer's object of this environment", async () => {
    const state = await storedState();
    const reason = `stored state names signer ${SIGNER}, but this is not that signer's development object`;
    // Another signer's object, and this signer's object of another environment.
    try {
      for (const name of ['development:signer:06', 'production:signer:05']) {
        const stub = () => env.UTS_SIGNER_DO.getByName(name);
        await runInDurableObject(stub(), async (_instance, object) => {
          await object.storage.deleteAlarm();
          await object.storage.deleteAll();
          await object.storage.put('signer-state', state);
        });
        await runInDurableObject(stub(), (_instance, object) => object.abort('test restart')).catch(
          () => undefined
        );
        expect(await stub().publicKeys()).toEqual({ status: 'misconfigured', reason });
        expect(await stub().sign(claims())).toEqual({ status: 'misconfigured', reason });
        expect(await stub().removeKid(state.current.kid)).toEqual({
          status: 'misconfigured',
          reason,
        });
      }
    } finally {
      await resetSigner(6);
    }
  });

  it('loads its stored keys when opened by its raw id, which carries no name, as an alarm does', async () => {
    const before = await published();
    const id = env.UTS_SIGNER_DO.idFromString(signer().id.toString());
    await restartSigner(SIGNER);
    expect(
      await env.UTS_SIGNER_DO.get(id).publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER), {
        oidcAlgs: true,
      })
    ).toEqual(before);
  });

  it('schedules its alarm for the next rotation', async () => {
    const state = await storedState();
    expect(await storedAlarm()).toBe(state.current.activatedAt + 30 * DAY);
  });
});

describe('RPC surface', () => {
  it('serves only its RPC methods; every other member stays out of reach of a binding holder', async () => {
    const stub = signer();
    for (const name of [
      'ready',
      'load',
      'advanceStored',
      'bootstrap',
      'commit',
      'transition',
      'current',
      'settled',
      'scheduleAlarm',
      'refusalFor',
      'admit',
      'admitIdToken',
      'config',
      'phase',
    ]) {
      const member: unknown = Reflect.get(stub, name);
      if (typeof member !== 'function') throw new Error(`the stub has no callable ${name}`);
      await expect(
        Promise.resolve().then(() => Reflect.apply(member, stub, [])),
        name
      ).rejects.toThrow(/does not implement/);
    }
    const stored = await storedState();
    expect(await publishedKids()).toEqual([stored.current.kid, stored.next.kid]);
  });

  it('accepts a committed batch and its continuation over RPC', async () => {
    const claim = claims();
    const continuation = {
      key: crypto.getRandomValues(new Uint8Array(32)),
      expiresAt: Date.now() + SIGNING_CONTINUATION_MS,
    };
    const result = await signer().signCommittedBatch(
      [claim],
      continuation,
      fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
    );
    try {
      expect(result).toMatchObject({ status: 'signed', tokens: [expect.any(String)] });
    } finally {
      result[Symbol.dispose]?.();
    }
  });
});

describe('signing', () => {
  it('signs an at+jwt with ML-DSA-87 under the current kid that verifies against the key set', async () => {
    const result = await signer().sign(claims(), fixtureRpcAuth('signer', 'sign', SIGNER));
    if (result.status !== 'signed') throw new Error(`not signed: ${result.status}`);
    expect(decodeProtectedHeader(result.token)).toEqual({
      alg: 'ML-DSA-87',
      typ: 'at+jwt',
      kid: (await storedState()).current.kid,
    });
    const { payload } = await verify(result.token);
    expect(payload.scope).toBe('gateway:models.read');
  });

  it('refuses claim sets a verifier must never see', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      [{ ...claims(), aud: undefined }, 'invalid_claims'],
      [{ ...claims(), scope: 'a b' }, 'invalid_claims'],
      [{ ...claims(), extra: 'claim' }, 'invalid_claims'],
      [claims({ iat: now, exp: now + 3601 }), 'invalid_claims'],
      [claims({ iss: 'https://uts.kiloapps.io' }), 'issuer_mismatch'],
      [claims({ env: 'production' }), 'environment_mismatch'],
      [claims({ iat: now - 120, exp: now + 600 }), 'issued_at_out_of_range'],
      [claims({ iat: now - 30, exp: now - 1 }), 'already_expired'],
      [claims({ iat: now - 30, exp: now }), 'already_expired'],
      [claims({ iat: now + 59, exp: now + 3659 }), 'expires_too_late'],
    ] as const;
    for (const [input, reason] of cases) {
      expect(await signer().sign(input, fixtureRpcAuth('signer', 'sign', SIGNER))).toEqual({
        status: 'refused',
        reason,
      });
    }
  });

  it('signs a batch with tokens in order', async () => {
    const scopes = ['gateway:models.read', 'gateway:chat.write', 'gateway:usage.read'];
    const result = await signer().signMany(
      scopes.map(scope => claims({ scope })),
      fixtureRpcAuth('signer', 'signMany', SIGNER)
    );
    if (result.status !== 'signed') throw new Error(`not signed: ${result.status}`);
    const { current } = await storedState();
    expect(result.kid).toBe(current.kid);
    expect(result.tokens).toHaveLength(3);
    for (const [index, token] of result.tokens.entries()) {
      expect(decodeProtectedHeader(token).kid).toBe(current.kid);
      expect((await verify(token)).payload.scope).toBe(scopes[index]);
    }
  });

  it('refuses the whole batch when one claim set is refused, and a batch outside 1 to 8', async () => {
    expect(
      await signer().signMany(
        [claims(), claims({ iss: 'https://uts.kiloapps.io' }), claims()],
        fixtureRpcAuth('signer', 'signMany', SIGNER)
      )
    ).toEqual({ status: 'refused', reason: 'issuer_mismatch' });
    expect(
      await signer().signMany(
        [claims(), { ...claims(), extra: 'claim' }],
        fixtureRpcAuth('signer', 'signMany', SIGNER)
      )
    ).toEqual({
      status: 'refused',
      reason: 'invalid_claims',
    });
    for (const batch of [[], Array.from({ length: 9 }, () => claims()), claims()]) {
      expect(await signer().signMany(batch, fixtureRpcAuth('signer', 'signMany', SIGNER))).toEqual({
        status: 'refused',
        reason: 'invalid_batch',
      });
    }
    expect(
      await signer().signMany(
        Array.from({ length: 8 }, () => claims()),
        fixtureRpcAuth('signer', 'signMany', SIGNER)
      )
    ).toMatchObject({
      status: 'signed',
    });
  });
});

describe('ID tokens', () => {
  it('signs a JWT with EdDSA under the current kid that verifies against the key set', async () => {
    const result = await signer().signIdToken(
      idClaims(),
      fixtureRpcAuth('signer', 'signIdToken', SIGNER)
    );
    if (result.status !== 'signed') throw new Error(`not signed: ${result.status}`);
    const { current } = await storedState();
    expect(result.kid).toBe(current.kid);
    expect(decodeProtectedHeader(result.token)).toEqual({
      alg: 'ML-DSA-87',
      typ: 'JWT',
      kid: current.kid,
    });
    const { payload } = await jwtVerify(result.token, createLocalJWKSet(await keySet()), {
      issuer: config.endpoints.issuer,
      audience: CLIENT_ID,
      typ: 'JWT',
      algorithms: ['ML-DSA-87'],
    });
    expect(payload).toEqual(
      idClaims({ iat: payload.iat, exp: payload.exp, auth_time: payload.auth_time })
    );
  });

  it('signs ID and Logout Tokens with ES384 under the separate OIDC key only when asked', async () => {
    const { current } = await storedOidcState();
    const verifyEs384 = async (token: string, typ: string) =>
      await jwtVerify(token, createLocalJWKSet(await keySet()), {
        issuer: config.endpoints.issuer,
        audience: CLIENT_ID,
        typ,
        algorithms: ['ES384'],
      });
    const id = await signer().signIdToken(
      idClaims({ at_hash: 'h'.repeat(32) }),
      fixtureRpcAuth('signer', 'signIdToken', SIGNER),
      { alg: 'ES384' }
    );
    if (id.status !== 'signed') throw new Error(`not signed: ${id.status}`);
    expect(decodeProtectedHeader(id.token)).toEqual({ alg: 'ES384', typ: 'JWT', kid: current.kid });
    await verifyEs384(id.token, 'JWT');

    const logout = logoutTokenClaims(
      config,
      { clientId: CLIENT_ID, subject: 'user-test', sid: crypto.randomUUID() },
      Math.floor(Date.now() / 1000)
    );
    const auth = fixtureRpcAuth('signer', 'signLogoutToken', SIGNER);
    const signed = await signer().signLogoutToken(logout, auth, { alg: 'ES384' });
    if (signed.status !== 'signed') throw new Error(`not signed: ${signed.status}`);
    expect(signed.kid).toBe(current.kid);
    await verifyEs384(signed.token, UTS_LOGOUT_TOKEN_JWT_TYPE);

    // Without the option both keep the default key.
    const defaultKid = (await storedState()).current.kid;
    expect(await signer().signLogoutToken(logout, auth)).toMatchObject({ kid: defaultKid });
    expect(
      await signer().signIdToken(idClaims(), fixtureRpcAuth('signer', 'signIdToken', SIGNER), {})
    ).toMatchObject({ kid: defaultKid });
  });

  it('refuses a token for a client that asked for ML-DSA-87 while its current key is EdDSA', async () => {
    const idAuth = () => fixtureRpcAuth('signer', 'signIdToken', SIGNER);
    const logoutAuth = () => fixtureRpcAuth('signer', 'signLogoutToken', SIGNER);
    const logout = () =>
      logoutTokenClaims(
        config,
        { clientId: CLIENT_ID, subject: 'user-test', sid: crypto.randomUUID() },
        Math.floor(Date.now() / 1000)
      );
    const mlDsa = { alg: 'ML-DSA-87' } as const;
    expect(await signer().signIdToken(idClaims(), idAuth(), mlDsa)).toMatchObject({
      status: 'signed',
    });

    const state = await storedState();
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    const privateJwk = PrivateJwkSchema.parse(await exportJWK(pair.privateKey));
    if (privateJwk.kty !== 'OKP') throw new Error('expected an Ed25519 key');
    const { kty, crv, x } = privateJwk;
    const kid = tokenKid(SIGNER, await calculateJwkThumbprint({ kty, crv, x }));
    const publicJwk = UtsPublicJwkSchema.parse({ kty, crv, x, kid, alg: 'EdDSA', use: 'sig' });
    const draining = SignerStateSchema.parse({
      ...state,
      current: { kid, publicJwk, privateJwk, activatedAt: state.current.activatedAt },
    });
    await runInDurableObject(signer(), (_instance, object) =>
      object.storage.put('signer-state', draining)
    );
    await restartSigner(SIGNER);

    const combinedAuth = () => fixtureRpcAuth('signer', 'signManyWithIdToken', SIGNER);
    const refused = { status: 'refused', reason: 'alg_mismatch' };
    expect(await signer().signIdToken(idClaims(), idAuth(), mlDsa)).toEqual(refused);
    expect(await signer().signLogoutToken(logout(), logoutAuth(), mlDsa)).toEqual(refused);
    expect(
      await signer().signManyWithIdToken([claims()], idBaseClaims(), combinedAuth(), mlDsa)
    ).toEqual(refused);
    // A client that names no algorithm still gets the draining key.
    expect(await signer().signIdToken(idClaims(), idAuth())).toMatchObject({
      status: 'signed',
      kid,
    });
    expect(
      await signer().signManyWithIdToken([claims()], idBaseClaims(), combinedAuth())
    ).toMatchObject({ status: 'signed', kid });
    // The mint answers a retryable failure, never the EdDSA token.
    const claimSet = logout();
    if (claimSet === null) throw new Error('no logout claims');
    let sid: string;
    do sid = crypto.randomUUID();
    while (signerForGrant(sid) !== SIGNER);
    expect(await logoutTokenSignerAccess(env, config)({ ...claimSet, sid }, mlDsa)).toEqual({
      status: 'unavailable',
    });
  });

  it('refuses the same claim sets under ES384', async () => {
    const auth = fixtureRpcAuth('signer', 'signIdToken', SIGNER);
    expect(await signer().signIdToken(claims(), auth, { alg: 'ES384' })).toEqual({
      status: 'refused',
      reason: 'invalid_claims',
    });
    expect(
      await signer().signIdToken(idClaims({ iss: 'https://uts.kiloapps.io' }), auth, {
        alg: 'ES384',
      })
    ).toEqual({ status: 'refused', reason: 'issuer_mismatch' });
  });

  it('signs an ID token without nonce or email', async () => {
    const result = await signer().signIdToken(
      idClaims({ nonce: undefined, email: undefined, email_verified: undefined }),
      fixtureRpcAuth('signer', 'signIdToken', SIGNER)
    );
    expect(result).toMatchObject({ status: 'signed' });
  });

  it('keeps the access-token and ID-token signing paths disjoint', async () => {
    expect(
      await signer().signMany([idClaims()], fixtureRpcAuth('signer', 'signMany', SIGNER))
    ).toEqual({ status: 'refused', reason: 'invalid_claims' });
    expect(await signer().sign(idClaims(), fixtureRpcAuth('signer', 'sign', SIGNER))).toEqual({
      status: 'refused',
      reason: 'invalid_claims',
    });
    expect(
      await signer().signIdToken(claims(), fixtureRpcAuth('signer', 'signIdToken', SIGNER))
    ).toEqual({ status: 'refused', reason: 'invalid_claims' });
  });

  it('refuses access tokens and ID tokens whose exp equals the current second', async () => {
    const at = Date.now();
    const now = Math.floor(at / 1000);
    const access = claims({ iat: now - 30, exp: now });
    const id = idClaims({ iat: now - 30, exp: now });
    expect(
      await inObjectAt(at, instance =>
        instance.sign(access, fixtureRpcAuth('signer', 'sign', SIGNER))
      )
    ).toEqual({ status: 'refused', reason: 'already_expired' });
    expect(
      await inObjectAt(at, instance =>
        instance.signIdToken(id, fixtureRpcAuth('signer', 'signIdToken', SIGNER))
      )
    ).toEqual({ status: 'refused', reason: 'already_expired' });
  });

  it('refuses ID-token claim sets a relying party must never see', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      [idClaims({ aud: 'gateway' }), 'invalid_claims'],
      [idClaims({ aud: 'kilo-cli' }), 'invalid_claims'],
      [idClaims({ iat: now, exp: now + 601 }), 'invalid_claims'],
      [idClaims({ iat: now, exp: now }), 'invalid_claims'],
      [idClaims({ extra: 'claim' }), 'invalid_claims'],
      [idClaims({ scope: 'gateway:models.read' }), 'invalid_claims'],
      [idClaims({ amr: [] }), 'invalid_claims'],
      [idClaims({ at_hash: 'xsZZrUssMXjL3FBlzoSh2g' }), 'invalid_claims'],
      [idClaims({ at_hash: undefined }), 'invalid_claims'],
      [idClaims({ nonce: '' }), 'invalid_claims'],
      [idClaims({ nonce: 'a'.repeat(513) }), 'invalid_claims'],
      [idClaims({ nonce: 'line\nbreak' }), 'invalid_claims'],
      [idClaims({ email_verified: undefined }), 'invalid_claims'],
      [idClaims({ email: undefined }), 'invalid_claims'],
      [idClaims({ iss: 'https://uts.kiloapps.io' }), 'issuer_mismatch'],
      [idClaims({ iat: now - 120, exp: now + 300 }), 'issued_at_out_of_range'],
      [idClaims({ iat: now - 30, exp: now }), 'already_expired'],
      [idClaims({ iat: now + 59, exp: now + 659 }), 'expires_too_late'],
    ] as const;
    for (const [input, reason] of cases) {
      expect(
        await signer().signIdToken(input, fixtureRpcAuth('signer', 'signIdToken', SIGNER)),
        JSON.stringify(input)
      ).toEqual({ status: 'refused', reason });
    }
  });

  it('refuses a caller whose RPC auth names another method', async () => {
    expect(
      await signer().signIdToken(idClaims(), fixtureRpcAuth('signer', 'signMany', SIGNER))
    ).toEqual({ status: 'refused', reason: 'unauthorized' });
    expect(
      await signer().signManyWithIdToken(
        [claims()],
        idBaseClaims(),
        fixtureRpcAuth('signer', 'signMany', SIGNER)
      )
    ).toEqual({ status: 'refused', reason: 'unauthorized' });
    expect(
      await signer().signManyWithIdToken(
        [claims()],
        idBaseClaims(),
        fixtureRpcAuth('signer', 'signManyWithIdToken', SIGNER)
      )
    ).toMatchObject({ status: 'signed' });
  });

  it('signs an access-token batch and its ID token with one key and an algorithm-matched at_hash', async () => {
    const accessClaims = [
      claims({ scope: 'gateway:models.read' }),
      claims({ scope: 'gateway:chat.write' }),
    ];
    const result = await signer().signManyWithIdToken(
      accessClaims,
      idBaseClaims(),
      fixtureRpcAuth('signer', 'signManyWithIdToken', SIGNER)
    );
    if (result.status !== 'signed') throw new Error(`not signed: ${result.status}`);
    const { current } = await storedState();
    expect(result.kid).toBe(current.kid);
    expect(result.tokens).toHaveLength(2);
    for (const token of result.tokens) {
      expect(decodeProtectedHeader(token).kid).toBe(current.kid);
      expect(decodeProtectedHeader(token).alg).toBe('ML-DSA-87');
    }
    const idHeader = decodeProtectedHeader(result.idToken);
    expect(idHeader).toEqual({ alg: 'ML-DSA-87', typ: 'JWT', kid: current.kid });
    expect(idHeader.alg).toBe(decodeProtectedHeader(result.tokens[0]).alg);
    expect(idHeader.kid).toBe(decodeProtectedHeader(result.tokens[0]).kid);
    const { payload } = await jwtVerify(result.idToken, createLocalJWKSet(await keySet()), {
      issuer: config.endpoints.issuer,
      audience: CLIENT_ID,
      typ: 'JWT',
      algorithms: ['ML-DSA-87'],
    });
    const digest = shake256(new TextEncoder().encode(result.tokens[0]), 64);
    expect(payload.at_hash).toBe(Buffer.from(digest.subarray(0, 32)).toString('base64url'));
    expect(payload).toMatchObject({
      iss: config.endpoints.issuer,
      sub: 'user-test',
      aud: CLIENT_ID,
      nonce: 'n-0S6_WzA2Mj',
      email: 'user@example.com',
      email_verified: true,
    });
    expect(payload).not.toHaveProperty('scope');
    expect(payload).not.toHaveProperty('env');
  });

  it('signs access tokens under the token key and an ES384 ID token under the OIDC key in one RPC', async () => {
    const result = await signer().signManyWithIdToken(
      [claims({ scope: 'gateway:models.read' })],
      idBaseClaims(),
      fixtureRpcAuth('signer', 'signManyWithIdToken', SIGNER),
      { alg: 'ES384' }
    );
    if (result.status !== 'signed') throw new Error(`not signed: ${result.status}`);
    const tokenKey = (await storedState()).current;
    const oidcKey = (await storedOidcState()).current;
    expect(result.kid).toBe(tokenKey.kid);
    expect(decodeProtectedHeader(result.tokens[0])).toMatchObject({
      alg: 'ML-DSA-87',
      kid: tokenKey.kid,
    });
    expect(decodeProtectedHeader(result.idToken)).toEqual({
      alg: 'ES384',
      typ: 'JWT',
      kid: oidcKey.kid,
    });
    const { payload } = await jwtVerify(result.idToken, createLocalJWKSet(await keySet()), {
      issuer: config.endpoints.issuer,
      audience: CLIENT_ID,
      typ: 'JWT',
      algorithms: ['ES384'],
    });
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-384', new TextEncoder().encode(result.tokens[0]))
    );
    expect(payload.at_hash).toBe(Buffer.from(digest.subarray(0, 24)).toString('base64url'));
  });

  it('refuses an entire combined batch when either an access-token or ID-token claim set is invalid', async () => {
    const auth = fixtureRpcAuth('signer', 'signManyWithIdToken', SIGNER);
    expect(
      await signer().signManyWithIdToken(
        [claims(), claims({ iss: 'https://uts.kiloapps.io' })],
        idBaseClaims(),
        auth
      )
    ).toEqual({ status: 'refused', reason: 'issuer_mismatch' });
    expect(
      await signer().signManyWithIdToken([claims()], idBaseClaims({ aud: 'gateway' }), auth)
    ).toEqual({ status: 'refused', reason: 'invalid_claims' });
    expect(await signer().signManyWithIdToken([claims()], idClaims(), auth)).toEqual({
      status: 'refused',
      reason: 'invalid_claims',
    });
    expect(await signer().signManyWithIdToken([], idBaseClaims(), auth)).toEqual({
      status: 'refused',
      reason: 'invalid_batch',
    });
    expect(
      await signer().signManyWithIdToken(
        [claims()],
        idBaseClaims({ exp: Math.floor(Date.now() / 1000) + 700 }),
        auth
      )
    ).toEqual({ status: 'refused', reason: 'invalid_claims' });
  });
});

describe('rotation', () => {
  it('rotates by alarm, publishes the new next key at once, and keeps the retired key 70 minutes', async () => {
    const start = await storedState();
    const firstKid = start.current.kid;
    const secondKid = start.next.kid;
    const t0 = start.current.activatedAt;

    expect(await alarmAt(t0 + 30 * DAY)).toBe(t0 + 30 * DAY + RETIRED_WINDOW);
    const rotated = await storedState();
    expect(rotated.current.kid).toBe(secondKid);
    expect(rotated.next.publishedAt).toBe(t0 + 30 * DAY);
    expect(rotated.next.activatesAt).toBe(t0 + 60 * DAY);
    const thirdKid = rotated.next.kid;
    expect(await publishedKids()).toEqual([secondKid, thirdKid, firstKid]);

    const signed = await signer().sign(claims(), fixtureRpcAuth('signer', 'sign', SIGNER));
    if (signed.status !== 'signed') throw new Error(`not signed: ${signed.status}`);
    expect(signed.kid).toBe(secondKid);
    await verify(signed.token);

    expect(await alarmAt(t0 + 30 * DAY + RETIRED_WINDOW)).toBe(
      t0 + 30 * DAY + RETIRED_WINDOW + DAY
    );
    expect(await publishedKids()).toEqual([secondKid, thirdKid]);
    expect(await alarmAt(t0 + 30 * DAY + RETIRED_WINDOW + DAY)).toBe(t0 + 60 * DAY);
  });

  it('rotates the OIDC keys by the same alarm and signs under the new key', async () => {
    const start = await storedOidcState();
    await alarmAt(start.next.activatesAt);
    const rotated = await storedOidcState();
    expect(rotated.current.kid).toBe(start.next.kid);
    expect((await allPublishedKids()).filter(kid => signerOfTokenKid(kid) === null)).toEqual([
      rotated.current.kid,
      rotated.next.kid,
      start.current.kid,
    ]);
    const signed = await signer().signIdToken(
      idClaims({ at_hash: 'h'.repeat(32) }),
      fixtureRpcAuth('signer', 'signIdToken', SIGNER),
      { alg: 'ES384' }
    );
    expect(signed).toMatchObject({ status: 'signed', kid: start.next.kid });
  });

  it('applies a change whose alarm never ran at the next call, and stores the following alarm', async () => {
    const start = await storedState();
    const overdue = start.current.activatedAt + 30 * DAY + 1;
    const answered = await inObjectAt(
      overdue,
      async instance => await instance.publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER))
    );
    expect(answered).toMatchObject({ status: 'ok' });
    const after = await storedState();
    expect(after.current.kid).toBe(start.next.kid);
    expect(await storedAlarm()).toBe(overdue + RETIRED_WINDOW);
  });

  it('rotates first when an overdue next key is removed, so the expired key stops signing', async () => {
    const start = await storedState();
    const overdue = start.next.activatesAt + 1;
    const removed = await inObjectAt(
      overdue,
      async instance =>
        await instance.removeKid(start.next.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER))
    );
    expect(removed).toMatchObject({ status: 'removed', removal: { kid: start.next.kid } });
    const after = await storedState();
    expect([start.current.kid, start.next.kid]).not.toContain(after.current.kid);
    expect(after.current.activatedAt).toBe(overdue);
    expect(after.retired.map(key => key.kid)).toEqual([start.current.kid]);
  });

  it('signs under the next key when the rotation is overdue at signing time', async () => {
    const start = await storedState();
    const overdue = start.current.activatedAt + 30 * DAY + 1;
    const signed = await inObjectAt(
      overdue,
      async instance => await instance.sign(claims(), fixtureRpcAuth('signer', 'sign', SIGNER))
    );
    expect(signed).toMatchObject({ status: 'signed', kid: start.next.kid });
  });

  it('sets a lost alarm again on the next key read past the confirm interval', async () => {
    const state = await storedState();
    await runInDurableObject(signer(), (_instance, objectState) =>
      objectState.storage.deleteAlarm()
    );
    expect(await storedAlarm()).toBeNull();
    await inObjectAt(
      Date.now() + 60_000,
      async instance => await instance.publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER))
    );
    expect(await storedAlarm()).toBe(state.next.activatesAt);
  });
});

function pauseSigning() {
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const sign = crypto.subtle.sign.bind(crypto.subtle);
  let paused = false;
  const spy = vi.spyOn(crypto.subtle, 'sign').mockImplementation(async (...args) => {
    if (!paused && args[1].algorithm.name === 'ML-DSA-87') {
      paused = true;
      entered.resolve();
      await resume.promise;
    }
    return await sign(...args);
  });
  return { entered: entered.promise, release: resume.resolve, spy };
}

it.each([
  { operation: 'single', transition: 'remove' },
  { operation: 'batch', transition: 'remove' },
  { operation: 'batch', transition: 'rotate' },
  { operation: 'committed batch', transition: 'remove' },
] as const)(
  'rechecks $operation signing after $transition completes during crypto',
  async ({ operation, transition }) => {
    const start = await storedState();
    await runInDurableObject(signer(), async instance => {
      const { entered, release, spy } = pauseSigning();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start.next.activatesAt - 1);
      try {
        const signing =
          operation === 'single'
            ? instance.sign(claims(), fixtureRpcAuth('signer', 'sign', SIGNER))
            : operation === 'batch'
              ? instance.signMany([claims()], fixtureRpcAuth('signer', 'signMany', SIGNER))
              : instance.signCommittedBatch(
                  [claims()],
                  {
                    key: crypto.getRandomValues(new Uint8Array(32)),
                    expiresAt: Date.now() + SIGNING_CONTINUATION_MS,
                  },
                  fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
                );
        try {
          await entered;
          if (transition === 'remove') {
            expect(
              await instance.removeKid(
                start.current.kid,
                fixtureRpcAuth('signer', 'removeKid', SIGNER)
              )
            ).toMatchObject({
              status: 'removed',
            });
          } else {
            clock.mockReturnValue(start.next.activatesAt);
            await instance.alarm();
          }
          const keys = await instance.publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER));
          if (keys.status !== 'ok') throw new Error(`key read answered ${keys.status}`);
          expect(keys.keys[0].kid).toBe(start.next.kid);
          const kids = keys.keys.map(key => key.kid);
          if (transition === 'remove') expect(kids).not.toContain(start.current.kid);
          else expect(kids).toContain(start.current.kid);
        } finally {
          release();
        }
        expect(await signing).toMatchObject(
          transition === 'remove'
            ? { status: 'unavailable' }
            : { status: 'signed', kid: start.current.kid }
        );
      } finally {
        spy.mockRestore();
        clock.mockRestore();
      }
    });
  }
);

it('returns the winning batch when the first signer RPC overlaps the retry across rotation', async () => {
  const start = await storedState();
  const at = start.next.activatesAt;
  await inObjectAt(at - 1, async instance => {
    const batch = [claims()];
    const continuation = {
      key: crypto.getRandomValues(new Uint8Array(32)),
      expiresAt: at + SIGNING_CONTINUATION_MS - 1,
    };
    const { entered, release, spy } = pauseSigning();
    try {
      const first = instance.signCommittedBatch(
        batch,
        continuation,
        fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
      );
      await entered;
      vi.mocked(Date.now).mockReturnValue(at);
      await instance.alarm();
      const winner = await instance.signCommittedBatch(
        batch,
        continuation,
        fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
      );
      release();
      expect(winner).toMatchObject({ status: 'signed', kid: start.next.kid });
      expect(await first).toEqual(winner);
    } finally {
      release();
      spy.mockRestore();
    }
  });
});

it('recovers exactly the same sealed issuance after rotation and restart, but not after removal or expiry', async () => {
  const start = await storedState();
  const at = start.next.activatesAt;
  const batch = await inObjectAt(at - 1, async () => [claims()]);
  const continuation = {
    key: crypto.getRandomValues(new Uint8Array(32)),
    expiresAt: at + SIGNING_CONTINUATION_MS - 1,
  };
  const original = await inObjectAt(at - 1, instance =>
    instance.signCommittedBatch(
      batch,
      continuation,
      fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
    )
  );
  if (original.status !== 'signed') throw new Error(`not signed: ${original.status}`);
  expect(original.kid).toBe(start.current.kid);
  const receipt = await runInDurableObject(signer(), (_instance, object) =>
    object.storage.kv.get<{ iv: ArrayBuffer; ciphertext: ArrayBuffer }>(
      `signing-receipt:${batch[0].jti}`
    )
  );
  if (receipt === undefined) throw new Error('expected a stored signing receipt');
  expect(receipt.iv.byteLength).toBe(12);
  expect(new TextDecoder().decode(receipt.ciphertext)).not.toContain(original.tokens[0]);
  await alarmAt(at);
  await restartSigner(SIGNER);

  await inObjectAt(at + 1, async instance => {
    expect(
      await instance.signCommittedBatch(
        batch,
        continuation,
        fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
      )
    ).toEqual(original);
    expect(
      await instance.signCommittedBatch(
        [{ ...batch[0], sub: 'changed' }],
        continuation,
        fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
      )
    ).toEqual({
      status: 'refused',
      reason: 'invalid_continuation',
    });
    expect(
      await instance.signCommittedBatch(
        batch,
        { ...continuation, key: new Uint8Array(32) },
        fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
      )
    ).toEqual({ status: 'refused', reason: 'invalid_continuation' });
    expect(
      await instance.removeKid(original.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER))
    ).toMatchObject({ status: 'removed' });
    expect(
      await instance.signCommittedBatch(
        batch,
        continuation,
        fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
      )
    ).toEqual({
      status: 'unavailable',
    });
  });
  expect(
    await inObjectAt(continuation.expiresAt, instance =>
      instance.signCommittedBatch(
        batch,
        continuation,
        fixtureRpcAuth('signer', 'signCommittedBatch', SIGNER)
      )
    )
  ).toEqual({ status: 'unavailable' });
  await alarmAt(continuation.expiresAt);
  await runInDurableObject(signer(), (_instance, object) => {
    expect([...object.storage.kv.list({ prefix: 'signing-receipt:' })]).toEqual([]);
    expect([...object.storage.kv.list({ prefix: 'signing-expiry:' })]).toEqual([]);
  });
});

describe('emergency removal', () => {
  it('does not admit new signatures or stale alarm repairs during a removal', async () => {
    const start = await storedState();
    await runInDurableObject(signer(), async (instance, object) => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const transaction = object.storage.transaction.bind(object.storage);
      const pause = vi.spyOn(object.storage, 'transaction').mockImplementationOnce(async work => {
        entered.resolve();
        await resume.promise;
        return await transaction(work);
      });
      try {
        const removal = instance.removeKid(
          start.current.kid,
          fixtureRpcAuth('signer', 'removeKid', SIGNER)
        );
        await entered.promise;
        const signing = instance.sign(claims(), fixtureRpcAuth('signer', 'sign', SIGNER));
        const keys = instance.publicKeys(fixtureRpcAuth('signer', 'publicKeys', SIGNER));
        const repeat = instance.removeKid(
          start.current.kid,
          fixtureRpcAuth('signer', 'removeKid', SIGNER)
        );
        resume.resolve();
        const [removed, signed, published, repeated] = await Promise.all([
          removal,
          signing,
          keys,
          repeat,
        ]);
        if (removed.status !== 'removed' || published.status !== 'ok') {
          throw new Error('mutation failed');
        }
        expect(signed).toMatchObject({ status: 'signed', kid: start.next.kid });
        expect(published.keys.map(key => key.kid)).not.toContain(start.current.kid);
        expect(repeated).toEqual(removed);
        expect(await object.storage.getAlarm()).toBe(
          removed.removal.removedAt + KID_REMOVAL_RECEIPT_MS
        );
      } finally {
        resume.resolve();
        pause.mockRestore();
      }
    });
  });

  it('removes the current kid, signs under the published next key, and publishes a new next key', async () => {
    const start = await storedState();
    const result = await signer().removeKid(
      start.current.kid,
      fixtureRpcAuth('signer', 'removeKid', SIGNER)
    );
    if (result.status !== 'removed') throw new Error(`answered ${result.status}`);
    expect(result.removal.kid).toBe(start.current.kid);
    expect(result.removal.signer).toBe(SIGNER);
    expect(result.removal.revokeUntil - result.removal.removedAt).toBe(RETIRED_WINDOW);
    // The receipt matches the pre-PR 4-field schema while its alarm outlives the feed entry.
    expect(Object.keys(result.removal).sort()).toEqual([
      'kid',
      'removedAt',
      'revokeUntil',
      'signer',
    ]);

    const after = await storedState();
    expect(after.current.kid).toBe(start.next.kid);
    expect(after.next.activatesAt).toBe(after.current.activatedAt + 30 * DAY);
    expect(await publishedKids()).toEqual([start.next.kid, after.next.kid]);
    const signed = await signer().sign(claims(), fixtureRpcAuth('signer', 'sign', SIGNER));
    if (signed.status !== 'signed') throw new Error(`not signed: ${signed.status}`);
    expect(signed.kid).toBe(start.next.kid);
  });

  it('after a storage exposure, signs under a key created after it: next first, then current', async () => {
    const exposed = await storedState();
    await signer().removeKid(exposed.next.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER));
    const fresh = (await storedState()).next.kid;
    await signer().removeKid(exposed.current.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER));
    const kids = await publishedKids();
    expect(kids[0]).toBe(fresh);
    expect(kids).not.toContain(exposed.current.kid);
    expect(kids).not.toContain(exposed.next.kid);
  });

  it('answers unknown_kid for a kid it does not hold', async () => {
    expect(
      await signer().removeKid(
        'uts-token-05-unknown',
        fixtureRpcAuth('signer', 'removeKid', SIGNER)
      )
    ).toEqual({ status: 'unknown_kid' });
  });

  it('keeps the removal across a restart', async () => {
    const start = await storedState();
    await signer().removeKid(start.current.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER));
    await restartSigner(SIGNER);
    expect(await publishedKids()).not.toContain(start.current.kid);
  });

  it('answers a repeated removal with the stored entry and changes nothing, also after a restart', async () => {
    const start = await storedState();
    const first = await signer().removeKid(
      start.current.kid,
      fixtureRpcAuth('signer', 'removeKid', SIGNER)
    );
    if (first.status !== 'removed') throw new Error(`answered ${first.status}`);
    const removedState = await storedState();
    expect(removedState.removed).toEqual([first.removal]);
    expect(
      await signer().removeKid(start.current.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER))
    ).toEqual(first);
    await restartSigner(SIGNER);
    expect(
      await signer().removeKid(start.current.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER))
    ).toEqual(first);
    expect(await storedState()).toEqual(removedState);
  });

  it('removes the key once when a retry follows a call that failed on its alarm write', async () => {
    const start = await storedState();
    await expect(
      runInDurableObject(signer(), async (instance: UtsSignerDO, object) => {
        const transaction = object.storage.transaction.bind(object.storage);
        const inject = vi.spyOn(object.storage, 'transaction').mockImplementationOnce(work =>
          transaction(async txn => {
            const fail = vi
              .spyOn(txn, 'setAlarm')
              .mockRejectedValueOnce(new Error('alarm write failed'));
            try {
              return await work(txn);
            } finally {
              fail.mockRestore();
            }
          })
        );
        try {
          await instance.removeKid(
            start.current.kid,
            fixtureRpcAuth('signer', 'removeKid', SIGNER)
          );
        } finally {
          inject.mockRestore();
        }
      })
    ).rejects.toThrow('alarm write failed');
    // A failed transaction must not publish a new key or leave one in storage.
    expect(await storedState()).toEqual(start);
    expect(await publishedKids()).toContain(start.current.kid);
    const retry = await signer().removeKid(
      start.current.kid,
      fixtureRpcAuth('signer', 'removeKid', SIGNER)
    );
    if (retry.status !== 'removed') throw new Error(`answered ${retry.status}`);
    const after = await storedState();
    expect(after.current.kid).toBe(start.next.kid);
    expect(after.removed).toEqual([retry.removal]);
    expect(await storedAlarm()).toBe(retry.removal.removedAt + KID_REMOVAL_RECEIPT_MS);
    expect(
      await signer().removeKid(start.current.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER))
    ).toEqual(retry);
  });

  it('drops the stored entry by alarm after the key-set hold, long after its revokeUntil', async () => {
    const start = await storedState();
    const first = await signer().removeKid(
      start.current.kid,
      fixtureRpcAuth('signer', 'removeKid', SIGNER)
    );
    if (first.status !== 'removed') throw new Error(`answered ${first.status}`);
    const retainedUntil = first.removal.removedAt + KID_REMOVAL_RECEIPT_MS;
    expect(await storedAlarm()).toBe(retainedUntil);
    expect(retainedUntil - first.removal.revokeUntil).toBe(KID_REMOVAL_RECEIPT_MS - RETIRED_WINDOW);
    const following = await alarmAt(retainedUntil);
    expect((await storedState()).removed).toEqual([]);
    expect(following).toBe(
      Math.min((await storedState()).next.activatesAt, (await storedOidcState()).next.activatesAt)
    );
    expect(
      await signer().removeKid(start.current.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER))
    ).toEqual({ status: 'unknown_kid' });
  });

  it('answers a removal retried 71 minutes later with the original receipt', async () => {
    const start = await storedState();
    const first = await signer().removeKid(
      start.current.kid,
      fixtureRpcAuth('signer', 'removeKid', SIGNER)
    );
    if (first.status !== 'removed') throw new Error(`answered ${first.status}`);
    const later = first.removal.removedAt + 71 * 60 * 1000;
    // Past the feed entry's own window, so the receipt is the only thing that can answer.
    expect(later).toBeGreaterThan(first.removal.revokeUntil);
    const retried = await inObjectAt(later, instance =>
      instance.removeKid(start.current.kid, fixtureRpcAuth('signer', 'removeKid', SIGNER))
    );
    expect(retried).toEqual({ status: 'removed', removal: first.removal });
    expect((await storedState()).removed).toEqual([first.removal]);
  });
});
