import { Buffer } from 'node:buffer';
import { encode } from 'cbor2';
import { describe, expect, it } from 'vitest';
import {
  KILO_MOBILE_CLIENT_ID,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
  UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_EMAIL_START_PATH,
  UTS_NATIVE_NONCE_LABEL,
  UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
} from '@kilocode/uts-contracts';
import { rawToDerSignature } from '../../scripts/attest-standins';
import { handleNativeSignInRequest, type NativeSignInDeps } from '../../src/signin/native/routes';
import type { SignInStore } from '../../src/signin/store';
import type { ProviderSignInStore } from '../../src/signin/providers/store';
import type { SignInMethods } from '../../src/signin/flows';
import { sha256 } from '../../src/token/credentials';
import { exemptOnlyStore, fakeGrants, testScopes } from '../runtime/oauth-support';
import { fakeSignIn } from '../runtime/signin-support';
import { config } from '../runtime/test-env';
import { signInInput } from '../secrets-support';
import type { UtsConfig } from '../../src/env';
import { readSignInConfig, type SignInConfig } from '../../src/signin/providers/config';

/**
 * The native sign-in endpoints of `kilo-mobile`: the challenge, the email start and the token call
 * that settles one proved identity and issues the authorization code its `/token` exchange needs.
 * The stores are fakes that answer the pages' statements, so a test sees exactly what the endpoint
 * asked for; the passkey test runs the real WebAuthn verification.
 */

const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const DPOP_JKT = 'A'.repeat(43);
const CODE_CHALLENGE = 'B'.repeat(43);
const EMAIL = 'user@example.com';

type ProviderCall = { method: keyof ProviderSignInStore; input: unknown[] };

function recorded<Input extends unknown[], Output>(
  method: keyof ProviderSignInStore,
  calls: ProviderCall[],
  run: ((...input: Input) => Promise<Output>) | undefined
): (...input: Input) => Promise<Output> {
  return async (...input) => {
    calls.push({ method, input });
    if (run === undefined) throw new Error(`unexpected ${method} call`);
    return await run(...input);
  };
}

function fakeProviderStore(implementation: Partial<ProviderSignInStore> = {}): {
  store: SignInMethods['store'];
  calls: ProviderCall[];
} {
  const calls: ProviderCall[] = [];
  const store: ProviderSignInStore = {
    startFlow: recorded('startFlow', calls, implementation.startFlow),
    ssoDispatchOf: recorded('ssoDispatchOf', calls, implementation.ssoDispatchOf),
    ssoConnectionCard: recorded('ssoConnectionCard', calls, implementation.ssoConnectionCard),
    readFlow: recorded('readFlow', calls, implementation.readFlow),
    completeFlow: recorded('completeFlow', calls, implementation.completeFlow),
    localSignInOwner: recorded('localSignInOwner', calls, implementation.localSignInOwner),
    startEmail: recorded('startEmail', calls, implementation.startEmail),
    verifyEmailCode: recorded('verifyEmailCode', calls, implementation.verifyEmailCode),
    completeEmailLink: recorded('completeEmailLink', calls, implementation.completeEmailLink),
    finishResolvedEmail: recorded('finishResolvedEmail', calls, implementation.finishResolvedEmail),
    readEmailLink: recorded('readEmailLink', calls, implementation.readEmailLink),
    beginSignUp: recorded('beginSignUp', calls, implementation.beginSignUp),
    readSignUp: recorded('readSignUp', calls, implementation.readSignUp),
    completeSignUp: recorded('completeSignUp', calls, implementation.completeSignUp),
  };
  return { store: work => work(store), calls };
}

const settings = readSignInConfig(signInInput({}), config);

/** The config a deployment that serves native email sign-in runs with. */
const EMAIL_CONFIG: UtsConfig = { ...config, nativeEmailSignin: true };

/** Email sign-in as a deployment wires it: on, with a hash key and a recording mailer. */
const EMAIL_METHOD: SignInMethods['email'] = {
  status: 'on',
  hashKey: new Uint8Array(32),
  delivery: { kind: 'recording', mailer: async () => 'sent' },
};

function nativeDeps(options: {
  grants?: ReturnType<typeof fakeGrants>;
  signIn?: ReturnType<typeof fakeSignIn>;
  providerStore?: SignInMethods['store'];
  email?: SignInMethods['email'];
  methods?: Partial<SignInMethods>;
  scopes?: NativeSignInDeps['scopes'];
  settings?: SignInConfig;
  config?: UtsConfig;
}): NativeSignInDeps {
  const signIn = options.signIn ?? fakeSignIn();
  const activeConfig = options.config ?? config;
  return {
    config: activeConfig,
    grants: (options.grants ?? fakeGrants()).access,
    scopes: options.scopes ?? testScopes,
    signIn: signIn.deps.signIn,
    methods: {
      config: activeConfig,
      settings: options.settings ?? settings,
      store: options.providerStore ?? (() => Promise.reject(new Error('unexpected store'))),
      email: options.email ?? { status: 'off' },
      ...options.methods,
    },
    attestation: { kind: 'unattested_development', store: exemptOnlyStore },
  };
}

function jsonRequest(path: string, body: unknown, method = 'POST'): Request {
  return new Request(`${config.endpoints.issuer}${path}`, {
    method,
    body: method === 'GET' ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

type JsonBody = Record<string, unknown>;

async function call(deps: NativeSignInDeps, path: string, body: unknown, method = 'POST') {
  const response = await handleNativeSignInRequest(jsonRequest(path, body, method), path, deps);
  if (response === null) throw new Error(`no native handler for ${path}`);
  const value: unknown = await response.json();
  if (typeof value !== 'object' || value === null)
    throw new Error('the answer is not a JSON object');
  return { status: response.status, body: value as JsonBody };
}

/** A response field as a string, or a readable failure. */
function text(body: JsonBody, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') throw new Error(`the answer has no string ${field}`);
  return value;
}

/** The grant parameters every token call repeats, as `/authorize` takes them. */
function tokenBody(method: unknown, scopes: readonly string[] = ['kilo-api:profile.read']) {
  return {
    client_id: KILO_MOBILE_CLIENT_ID,
    redirect_uri: MOBILE_REDIRECT,
    code_challenge: CODE_CHALLENGE,
    dpop_jkt: DPOP_JKT,
    scope: scopes,
    ...(typeof method === 'object' && method !== null ? method : {}),
  };
}

describe('native sign-in challenge', () => {
  it('answers passkey options and stores the sign-in challenge', async () => {
    const signIn = fakeSignIn({
      createChallenge: async () => ({ outcome: 'created', registration: null, passkeys: [] }),
    });
    const deps = nativeDeps({ signIn });
    const result = await call(deps, UTS_NATIVE_SIGNIN_CHALLENGE_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      method: 'passkey',
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      method: 'passkey',
      expires_in: UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
    });
    const options = result.body.options;
    if (typeof options !== 'object' || options === null) throw new Error('no passkey options');
    expect(text(options as JsonBody, 'challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = signIn.calls.find(call => call.method === 'createChallenge');
    expect(stored?.input[0]).toMatchObject({
      ceremony: 'sign_in',
      rpId: config.relyingParty.rpId,
      sessionTokenHash: null,
    });
  });

  it('stores a one-time flow and derives the nonce from the challenge', async () => {
    const provider = fakeProviderStore({
      startFlow: async () => ({ outcome: 'started', workosConnectionId: null }),
    });
    const googleSettings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: 'test-google-client',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'test-google-secret',
      }),
      config
    );
    const result = await call(
      nativeDeps({ providerStore: provider.store, settings: googleSettings }),
      UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
      { client_id: KILO_MOBILE_CLIENT_ID, method: 'google' }
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      method: 'google',
      expires_in: UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS,
    });
    expect(result.body.nonce).toBe(
      Buffer.from(
        await sha256(`${UTS_NATIVE_NONCE_LABEL}${text(result.body, 'challenge')}`)
      ).toString('base64url')
    );
    expect(provider.calls[0]?.input[0]).toMatchObject({
      provider: 'google',
      intent: { kind: 'sign_in' },
      ssoDomain: null,
    });
  });

  it('refuses a client other than the mobile app', async () => {
    const result = await call(nativeDeps({}), UTS_NATIVE_SIGNIN_CHALLENGE_PATH, {
      client_id: 'kilo-cli',
      method: 'google',
    });
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
  });
});

describe('native email sign-in', () => {
  it('refuses an organization that requires SSO before storing anything', async () => {
    const provider = fakeProviderStore({ startEmail: async () => ({ outcome: 'sso_required' }) });
    const deps = nativeDeps({
      providerStore: provider.store,
      config: EMAIL_CONFIG,
      email: {
        status: 'on',
        hashKey: new Uint8Array(32),
        delivery: { kind: 'recording', mailer: async () => 'sent' },
      },
    });
    const result = await call(deps, UTS_NATIVE_EMAIL_START_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
    });
    expect(result).toMatchObject({ status: 403, body: { error: 'sso_required' } });
  });

  it('sends the code and reports its life', async () => {
    const sent: unknown[] = [];
    const provider = fakeProviderStore({
      startEmail: async () => ({
        outcome: 'stored',
        withCode: true,
        expiresAt: new Date(Date.now() + 600_000),
      }),
    });
    const deps = nativeDeps({
      providerStore: provider.store,
      config: EMAIL_CONFIG,
      email: {
        status: 'on',
        hashKey: new Uint8Array(32),
        delivery: {
          kind: 'recording',
          mailer: async message => {
            sent.push(message);
            return 'sent';
          },
        },
      },
    });
    const result = await call(deps, UTS_NATIVE_EMAIL_START_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ sent: true, with_code: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: EMAIL });
    expect((sent[0] as { code: string }).code).toMatch(/^\d{6}$/);
  });
});

describe('native email sign-in containment', () => {
  it('refuses the start while the deployment switch is off', async () => {
    const result = await call(nativeDeps({}), UTS_NATIVE_EMAIL_START_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
    });
    expect(result).toMatchObject({ status: 503, body: { error: 'method_unavailable' } });
  });

  it('refuses the code settlement while the deployment switch is off', async () => {
    const result = await call(
      nativeDeps({}),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(result).toMatchObject({ status: 503, body: { error: 'method_unavailable' } });
  });
});

describe('native sign-in token', () => {
  it('issues the authorization code the /token exchange needs', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => 'account-1',
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        email: EMAIL,
        returnTo: '/signin/done',
      }),
      finishResolvedEmail: async () => ({
        outcome: 'signed_in',
        returnTo: '/signin/done',
        signedIn: {
          sessionId: 'session-1',
          accountId: 'account-1',
          accountCreated: false,
          methodLinked: false,
        },
      }),
    });
    const signIn = fakeSignIn({
      readSession: async () => ({
        sessionId: 'session-1',
        accountId: 'account-1',
        authTime: new Date('2026-01-01T00:00:00Z'),
        amr: ['email_code'],
      }),
    });
    const grants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const result = await call(
      nativeDeps({
        grants,
        signIn,
        providerStore: provider.store,
        email: EMAIL_METHOD,
        config: EMAIL_CONFIG,
      }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      {
        ...tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }),
        scope: ['kilo-api:profile.read', 'kilo-api:organizations.read'],
      }
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ iss: config.endpoints.issuer, expires_in: 60 });
    expect(text(result.body, 'code')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const issued = grants.calls.find(call => call.method === 'issueCode');
    expect(issued?.input as JsonBody).toMatchObject({
      client: { kind: 'first_party', clientId: KILO_MOBILE_CLIENT_ID },
      accountId: 'account-1',
      browserSessionId: 'session-1',
      redirectUri: MOBILE_REDIRECT,
      codeChallenge: CODE_CHALLENGE,
      scopes: ['kilo-api:organizations.read', 'kilo-api:profile.read'],
      audiences: ['kilo-api'],
      orgId: null,
      amr: ['email_code'],
    });
    if (issued === undefined) throw new Error('the token call issued no code');
    const issuedInput = issued.input;
    if (typeof issuedInput !== 'object' || issuedInput === null || !('client' in issuedInput)) {
      throw new Error('the issued code names no client');
    }
    const issuedClient = issuedInput.client;
    if (
      typeof issuedClient !== 'object' ||
      issuedClient === null ||
      !('dpopJkt' in issuedClient) ||
      !(issuedClient.dpopJkt instanceof Uint8Array)
    ) {
      throw new Error('the issued code names no DPoP key');
    }
    expect(Buffer.from(issuedClient.dpopJkt)).toEqual(Buffer.from(DPOP_JKT, 'base64url'));
  });

  it('binds an organization grant to the requested organization', async () => {
    const organizationId = crypto.randomUUID();
    const provider = fakeProviderStore({
      localSignInOwner: async () => 'account-1',
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        email: EMAIL,
        returnTo: '/signin/done',
      }),
      finishResolvedEmail: async () => ({
        outcome: 'signed_in',
        returnTo: '/signin/done',
        signedIn: {
          sessionId: 'session-1',
          accountId: 'account-1',
          accountCreated: false,
          methodLinked: false,
        },
      }),
    });
    const grants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: 'member' }),
    });
    const signIn = fakeSignIn({
      readSession: async () => ({
        sessionId: 'session-1',
        accountId: 'account-1',
        authTime: new Date('2026-01-01T00:00:00Z'),
        amr: ['email_code'],
      }),
    });
    const result = await call(
      nativeDeps({
        grants,
        signIn,
        providerStore: provider.store,
        email: EMAIL_METHOD,
        config: EMAIL_CONFIG,
      }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      {
        ...tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }),
        org: organizationId,
      }
    );
    expect(result.status).toBe(200);
    expect(grants.calls.find(call => call.method === 'issueCode')?.input as JsonBody).toMatchObject(
      {
        orgId: organizationId,
      }
    );
  });

  it('reports a wrong code without issuing anything', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => 'account-1',
      verifyEmailCode: async () => ({
        outcome: 'invalid_code',
        entriesLeft: 3,
        returnTo: '/signin/done',
      }),
    });
    const grants = fakeGrants();
    const result = await call(
      nativeDeps({
        grants,
        providerStore: provider.store,
        email: EMAIL_METHOD,
        config: EMAIL_CONFIG,
      }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '000000' })
    );
    expect(result).toMatchObject({
      status: 400,
      body: { error: 'invalid_code', entries_left: 3 },
    });
    expect(grants.calls).toHaveLength(0);
  });

  it('asks for the web sign-up when no account holds the identity', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => undefined,
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        email: EMAIL,
        returnTo: '/signin/done',
      }),
    });
    const result = await call(
      nativeDeps({ providerStore: provider.store, email: EMAIL_METHOD, config: EMAIL_CONFIG }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'link_required' } });
  });

  it('refuses a scope the mobile client may not hold', async () => {
    const grants = fakeGrants();
    const provider = fakeProviderStore();
    const result = await call(
      nativeDeps({ grants, providerStore: provider.store }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }, ['kilo-api:sessions.write'])
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_scope' } });
    expect(provider.calls).toHaveLength(0);
    expect(grants.calls).toHaveLength(0);
  });

  it('refuses a request beyond the per-authorization scope limit', async () => {
    const result = await call(
      nativeDeps({}),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody(
        { method: 'email_otp', email: EMAIL, code: '123456' },
        Array.from(
          { length: UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES + 1 },
          () => 'kilo-api:profile.read'
        )
      )
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
  });

  it('refuses a repeated scope', async () => {
    const result = await call(
      nativeDeps({}),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }, [
        'kilo-api:profile.read',
        'kilo-api:profile.read',
      ])
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_scope' } });
  });

  it('refuses an account-only scope bound to an organization', async () => {
    const result = await call(nativeDeps({}), UTS_NATIVE_SIGNIN_TOKEN_PATH, {
      ...tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }, [
        'kilo-api:delivery.manage',
      ]),
      org: crypto.randomUUID(),
    });
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_scope' } });
  });

  it('refuses a GET', async () => {
    const result = await call(nativeDeps({}), UTS_NATIVE_SIGNIN_TOKEN_PATH, {}, 'GET');
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
  });
});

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

async function passkeyAssertion(origin?: string) {
  const encoder = new TextEncoder();
  const { rpId, origins } = config.relyingParty;
  const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const userHandle = crypto.getRandomValues(new Uint8Array(32));
  const clientData = encoder.encode(
    JSON.stringify({
      type: 'webauthn.get',
      challenge,
      origin: origin ?? origins[0],
      crossOrigin: false,
    })
  );
  const authenticatorData = Buffer.concat([
    Buffer.from(await crypto.subtle.digest('SHA-256', encoder.encode(rpId))),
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
  return {
    publicKey: coseKey(raw.subarray(1, 33), raw.subarray(33)),
    userHandle,
    response: {
      id: 'credential',
      rawId: 'credential',
      type: 'public-key' as const,
      clientExtensionResults: {},
      response: {
        clientDataJSON: Buffer.from(clientData).toString('base64url'),
        authenticatorData: authenticatorData.toString('base64url'),
        signature: Buffer.from(rawToDerSignature(signature)).toString('base64url'),
        userHandle: Buffer.from(userHandle).toString('base64url'),
      },
    },
  };
}

describe('native passkey sign-in', () => {
  it('verifies the assertion and issues the code', async () => {
    const assertion = await passkeyAssertion();
    const store: Partial<SignInStore> = {
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: 'passkey-1',
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
      }),
      completeSignIn: async () => ({
        outcome: 'signed_in',
        session: {
          sessionId: 'session-1',
          accountId: 'account-1',
          authTime: new Date('2026-01-01T00:00:00Z'),
          amr: ['passkey'],
        },
      }),
    };
    const signIn = fakeSignIn(store);
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const result = await call(
      nativeDeps({ grants, signIn }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'passkey', response: assertion.response })
    );
    expect(result.status).toBe(200);
    const issued = grants.calls.find(call => call.method === 'issueCode');
    expect(issued?.input as JsonBody).toMatchObject({
      accountId: 'account-1',
      browserSessionId: 'session-1',
      codeChallenge: CODE_CHALLENGE,
    });
    expect(signIn.calls.some(call => call.method === 'completeSignIn')).toBe(true);
  });

  it('accepts the registered Android origin only for the native flow', async () => {
    const androidOrigin = 'android:apk-key-hash:OYcNOQ5FiE-4sC2lDOSXm-xnss9fadmohHleZf24hec';
    const nativeConfig: UtsConfig = {
      ...config,
      relyingParty: { ...config.relyingParty, androidOrigins: [androidOrigin] },
    };
    const assertion = await passkeyAssertion(androidOrigin);
    const store: Partial<SignInStore> = {
      readAssertion: async () => ({
        outcome: 'ok',
        passkeyId: 'passkey-1',
        accountId: 'account-1',
        publicKey: assertion.publicKey,
        signCount: 0n,
        userHandle: assertion.userHandle,
        transports: [],
      }),
      completeSignIn: async () => ({
        outcome: 'signed_in',
        session: {
          sessionId: 'session-1',
          accountId: 'account-1',
          authTime: new Date('2026-01-01T00:00:00Z'),
          amr: ['passkey'],
        },
      }),
      recordPasskeyFailure: async () => undefined,
    };
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const native = await call(
      nativeDeps({ grants, signIn: fakeSignIn(store), config: nativeConfig }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'passkey', response: assertion.response })
    );
    expect(native.status).toBe(200);
    const browser = await call(
      nativeDeps({ grants, signIn: fakeSignIn(store) }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'passkey', response: assertion.response })
    );
    expect(browser.status).toBe(400);
  });
});
