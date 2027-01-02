import { Buffer } from 'node:buffer';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  UTS_ATTESTATION_REFUSAL_HEADER,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
  UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS,
  UTS_NATIVE_EMAIL_START_PATH,
  UTS_NATIVE_NONCE_LABEL,
  UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
  UTS_NATIVE_SIGNIN_TOKEN_PATH,
  UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  emailStartAttestationChallengeInput,
} from '@kilocode/uts-contracts';
import type { AttestationSettings } from '../../src/attest/config';
import type { AttestationGateDeps, AttestationService } from '../../src/attest/gate';
import type { PlayDecode } from '../../src/attest/play-integrity';
import type { AppAttestKey, AttestationAccess, AttestationStore } from '../../src/attest/store';
import {
  clientDataHashOf,
  playIntegrityToken,
  playVerdict,
  standInAppAttestCa,
  standInAppAttestDevice,
} from '../../scripts/attest-standins';
import { authorityUnavailable } from '../../src/signin/identity-settlement';
import {
  handleNativeSignInRequest,
  NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS,
  NATIVE_SETTLING_CHALLENGE_LEASE_MS,
  type NativeSignInDeps,
} from '../../src/signin/native/routes';
import type { EmailNetworkStartCount } from '../../src/signin/rate-store';
import type { SignInStore } from '../../src/signin/store';
import type {
  ProviderSignInStore,
  StartEmailInput,
  StartEmailResult,
} from '../../src/signin/providers/store';
import type { SignInMailer } from '../../src/signin/email/mailer';
import type { SignInMethods } from '../../src/signin/flows';
import {
  AUTHORITY_CALL_DEADLINE_MS,
  ssoAuthorityForDomain,
  type SsoAuthority,
} from '../../src/sso-authority/ports';
import { sha256 } from '../../src/token/credentials';
import { exemptOnlyStore, fakeGrants, storeFailure, testScopes } from '../runtime/oauth-support';
import {
  CONNECT_DEADLINE_MS,
  IdentityStoreError,
  OPERATION_DEADLINE_MS,
  SHARED_OPERATION_DEADLINE_MS,
} from '../../src/db/client';
import { PROVIDER_TIMEOUT_MS } from '../../src/notices/transports';
import { fakeSignIn } from '../runtime/signin-support';
import { config } from '../runtime/test-env';
import { signInInput } from '../secrets-support';
import { passkeyAssertion } from '../passkey-support';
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
    settleEmailStart: recorded(
      'settleEmailStart',
      calls,
      implementation.settleEmailStart ?? (async () => undefined)
    ),
    readFlow: recorded('readFlow', calls, implementation.readFlow),
    reserveExchangeAttempt: recorded(
      'reserveExchangeAttempt',
      calls,
      implementation.reserveExchangeAttempt
    ),
    consumeFlow: recorded('consumeFlow', calls, implementation.consumeFlow),
    completeFlow: recorded('completeFlow', calls, implementation.completeFlow),
    localSignInOwner: recorded('localSignInOwner', calls, implementation.localSignInOwner),
    ...(implementation.localSignInOwnerAccount === undefined
      ? {}
      : {
          localSignInOwnerAccount: recorded(
            'localSignInOwnerAccount',
            calls,
            implementation.localSignInOwnerAccount
          ),
        }),
    startEmail: recorded('startEmail', calls, implementation.startEmail),
    verifyEmailCode: recorded('verifyEmailCode', calls, implementation.verifyEmailCode),
    readRecoveryDeadline: recorded(
      'readRecoveryDeadline',
      calls,
      implementation.readRecoveryDeadline
    ),
    completeEmailLink: recorded('completeEmailLink', calls, implementation.completeEmailLink),
    finishResolvedEmail: recorded('finishResolvedEmail', calls, implementation.finishResolvedEmail),
    readEmailLink: recorded('readEmailLink', calls, implementation.readEmailLink),
    beginSignUp: recorded('beginSignUp', calls, implementation.beginSignUp),
    readSignUp: recorded('readSignUp', calls, implementation.readSignUp),
    consumeSignUp: recorded('consumeSignUp', calls, implementation.consumeSignUp),
    completeSignUp: recorded('completeSignUp', calls, implementation.completeSignUp),
  };
  return { store: work => work(store), calls };
}

const settings = readSignInConfig(signInInput({}), config);

/** The config a deployment that serves native email sign-in runs with. */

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
  attestation?: AttestationService;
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
    attestation: options.attestation ?? { kind: 'unattested_development', store: exemptOnlyStore },
  };
}

/** A sign-in store whose `email` challenges live in memory, as the flow row's pair does. */
function emailChallengeStore() {
  const live = new Set<string>();
  const pairOf = (input: { stateHash: Uint8Array; binderHash: Uint8Array }) =>
    `${Buffer.from(input.stateHash).toString('base64')}:${Buffer.from(input.binderHash).toString('base64')}`;
  return {
    createEmailChallenge: async (input: { stateHash: Uint8Array; binderHash: Uint8Array }) => {
      live.add(pairOf(input));
    },
    consumeEmailChallenge: async (input: { stateHash: Uint8Array; binderHash: Uint8Array }) =>
      live.delete(pairOf(input)),
  };
}

/** Issues one `email` challenge through the endpoint and reads the pair it answered. */
async function issueEmailChallenge(deps: NativeSignInDeps) {
  const result = await call(deps, UTS_NATIVE_SIGNIN_CHALLENGE_PATH, {
    client_id: KILO_MOBILE_CLIENT_ID,
    method: 'email',
  });
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({
    method: 'email',
    expires_in: UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS,
  });
  return {
    challenge_id: text(result.body, 'challenge_id'),
    challenge: text(result.body, 'challenge'),
  };
}

const APP_ID = 'ABCDE12345.com.example.kilo';
const PACKAGE = 'com.example.kilo';
const DIGEST = new Uint8Array(32).fill(0x5a);

/** A verified attestation service with the stand-in App Attest root and a Play Integrity decode. */
async function verifiedAttestation(
  store: AttestationAccess,
  decode: PlayDecode,
  releaseStore?: () => void
) {
  const ca = await standInAppAttestCa();
  const settings: AttestationSettings = {
    appAttest: { appId: APP_ID, rootCertificate: ca.root, environments: ['production'] },
    play: {
      auth: {
        kind: 'service_account_key',
        key: { clientEmail: 'sa@example.com', privateKeyId: 'c'.repeat(40), privateKeyPem: '' },
      },
      endpoints: { tokenUri: 'http://127.0.0.1:9/token', apiBase: 'http://127.0.0.1:9/v1' },
      expectation: { packageName: PACKAGE, certificateDigests: [DIGEST] },
    },
    e2e: null,
  };
  const gate: AttestationGateDeps = {
    environment: config.environment,
    settings,
    decode,
    store,
    ...(releaseStore === undefined ? {} : { releaseStore }),
    inFlight: new Map(),
    now: Date.now,
  };
  const attestation: AttestationService = { kind: 'verified', gate };
  return { attestation, ca };
}

type KeyCall =
  | { method: 'appAttestKey'; keyId: Uint8Array }
  | { method: 'registerAppAttestKey'; keyId: Uint8Array; publicKey: Uint8Array }
  | { method: 'advanceAppAttestKey'; keyId: Uint8Array; signCount: number };

/** An attestation store that records the key statements and reads the key it is given. */
function keyStore(
  stored: AppAttestKey | null = null,
  failure?: Error,
  decodeBudget = true
): {
  access: AttestationAccess;
  calls: KeyCall[];
} {
  const calls: KeyCall[] = [];
  const store: AttestationStore = {
    claim: async () => {
      throw new Error('unexpected claim');
    },
    claimPlayAttestation: async () => {
      throw new Error('unexpected claimPlayAttestation');
    },
    settle: async () => {
      throw new Error('unexpected settle');
    },
    exempt: async () => {
      throw new Error('unexpected exempt');
    },
    appAttestKey: async keyId => {
      calls.push({ method: 'appAttestKey', keyId });
      return stored;
    },
    registerAppAttestKey: async input => {
      calls.push({ method: 'registerAppAttestKey', ...input });
      if (failure !== undefined) throw failure;
      return 'registered';
    },
    advanceAppAttestKey: async input => {
      calls.push({ method: 'advanceAppAttestKey', ...input });
      if (failure !== undefined) throw failure;
      return true;
    },
    countEmailStartPlayDecode: async () => decodeBudget,
  };
  return { access: work => work(store), calls };
}

/** The challenge and client data hash the platform signs for an email start. */
async function emailProofTarget(challenge: string) {
  const requestHash = Buffer.from(
    await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(emailStartAttestationChallengeInput(challenge))
    )
  ).toString('hex');
  const clientDataHash = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(requestHash))
  );
  return { requestHash, clientDataHash };
}

const unexpectedDecode: PlayDecode = async () => {
  throw new Error('unexpected decode');
};

/** Dependencies of an email start whose platform proofs the stand-ins answer. */
function emailStartDeps(options: {
  attestation: AttestationService;
  startEmail?: (input: StartEmailInput) => Promise<StartEmailResult>;
  settleEmailStart?: ProviderSignInStore['settleEmailStart'];
  mailer?: SignInMailer;
  /** The network's send count; allowed unless the test caps the network. */
  countNetworkStart?: () => Promise<EmailNetworkStartCount>;
  /** The network's device-proof count; allowed unless the test caps the network. */
  countAttestation?: () => Promise<EmailNetworkStartCount>;
}) {
  const challenges = emailChallengeStore();
  const signIn = fakeSignIn({
    ...challenges,
    countEmailNetworkStart: options.countNetworkStart ?? (async () => ({ allowed: true })),
    countEmailStartAttestationAttempt:
      options.countAttestation ?? (async () => ({ allowed: true })),
  });
  const provider = fakeProviderStore({
    startEmail:
      options.startEmail ??
      (async () => ({
        outcome: 'stored',
        id: '11111111-1111-4111-8111-111111111111',
        withCode: true,
        expiresAt: new Date(Date.now() + 600_000),
      })),
    ...(options.settleEmailStart === undefined
      ? {}
      : { settleEmailStart: options.settleEmailStart }),
  });
  const deps = nativeDeps({
    signIn,
    providerStore: provider.store,
    email: {
      status: 'on',
      hashKey: new Uint8Array(32),
      delivery: { kind: 'recording', mailer: options.mailer ?? (async () => 'sent') },
    },
    attestation: options.attestation,
  });
  return { deps, signIn, provider };
}

function emailStartBody(
  challenge: { challenge_id: string; challenge: string },
  attestation?: Record<string, unknown>
) {
  return {
    client_id: KILO_MOBILE_CLIENT_ID,
    email: EMAIL,
    challenge_id: challenge.challenge_id,
    challenge: challenge.challenge,
    ...(attestation === undefined ? {} : { attestation }),
  };
}

/**
 * Each call arrives from its own connecting address: the anonymous write limit allows 10 shared
 * sign-in starts a minute per writer, and the unit tests issue far more than that in one run.
 */
let caller = 0;

function jsonRequest(path: string, body: unknown, method = 'POST', signal?: AbortSignal): Request {
  caller += 1;
  const clientIp = `10.${(caller >> 16) & 0xff}.${(caller >> 8) & 0xff}.${caller & 0xff}`;
  return new Request(`${config.endpoints.issuer}${path}`, {
    method,
    body: method === 'GET' ? undefined : JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': clientIp },
    ...(signal === undefined ? {} : { signal }),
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

async function callWithSignal(
  deps: NativeSignInDeps,
  path: string,
  body: unknown,
  signal?: AbortSignal
) {
  const response = await handleNativeSignInRequest(
    jsonRequest(path, body, 'POST', signal),
    path,
    deps
  );
  if (response === null) throw new Error(`no native handler for ${path}`);
  const value: unknown = await response.json();
  if (typeof value !== 'object' || value === null)
    throw new Error('the answer is not a JSON object');
  return { status: response.status, headers: response.headers, body: value as JsonBody };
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

const SETTLED_EMAIL = {
  outcome: 'signed_in' as const,
  returnTo: '/signin/done',
  signedIn: {
    sessionId: 'session-1',
    accountId: 'account-1',
    accountCreated: false,
    methodLinked: false,
    authTime: new Date('2026-02-02T00:00:00Z'),
    amr: ['email_code'] as const,
  },
};

/**
 * A local SSO policy stub: while the fault is injected it answers as Web does when its resolve
 * endpoint returns 502 (`retry`), and clearing the fault answers `not_found`.
 */
function faultInjectingSsoStub() {
  let fault: '502' | 'clear' = 'clear';
  const calls: Array<Parameters<SsoAuthority>[0]> = [];
  const sso: SsoAuthority = async input => {
    calls.push(input);
    return fault === '502' ? { outcome: 'retry' } : { outcome: 'not_found' };
  };
  return {
    sso,
    calls,
    inject502: () => {
      fault = '502';
    },
    clear: () => {
      fault = 'clear';
    },
  };
}

/** A single-use OTP stand-in: each hashed code redeems once, then answers invalid_code. */
function singleUseEmailCodes() {
  const consumed = new Set<string>();
  const verifyEmailCode: ProviderSignInStore['verifyEmailCode'] = async input => {
    const key = Buffer.from(input.codeHash).toString('base64');
    if (consumed.has(key)) {
      return { outcome: 'invalid_code', entriesLeft: 0, bound: true, returnTo: '/signin/done' };
    }
    consumed.add(key);
    return {
      outcome: 'redeemed_email',
      turnstilePassed: false,
      bound: true,
      email: EMAIL,
      returnTo: '/signin/done',
    };
  };
  return { verifyEmailCode, consumed };
}

/** Dependencies of an email OTP settlement that reads a local SSO policy stub after redemption. */
function emailOtpFaultDeps(options: {
  sso: SsoAuthority;
  verifyEmailCode: ProviderSignInStore['verifyEmailCode'];
  localSignInOwner?: ProviderSignInStore['localSignInOwner'];
  finishResolvedEmail?: ProviderSignInStore['finishResolvedEmail'];
  resolve?: SignInMethods['resolve'];
}) {
  const provider = fakeProviderStore({
    localSignInOwner: options.localSignInOwner ?? (async () => 'account-1'),
    verifyEmailCode: options.verifyEmailCode,
    finishResolvedEmail:
      options.finishResolvedEmail ??
      (async () => {
        const authority = await ssoAuthorityForDomain(options.sso, 'example.com');
        if (authority.kind === 'unavailable') throw authorityUnavailable();
        return SETTLED_EMAIL;
      }),
  });
  const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
  const deps = nativeDeps({
    grants,
    providerStore: provider.store,
    email: EMAIL_METHOD,
    ...(options.resolve === undefined ? {} : { methods: { resolve: options.resolve } }),
  });
  return { deps, grants, provider };
}

/** The fakes of a token call whose email code settles an existing account. */
function settlingEmailDeps(issueCode?: () => Promise<never>) {
  const grants = fakeGrants({
    issueCode: issueCode ?? (async () => ({ outcome: 'issued', orgRole: null })),
  });
  const provider = fakeProviderStore({
    localSignInOwner: async () => 'account-1',
    verifyEmailCode: async () => ({
      outcome: 'redeemed_email',
      turnstilePassed: false,
      bound: true,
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
        authTime: new Date(),
        amr: ['email_code'] as const,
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
  const deps = nativeDeps({
    grants,
    signIn,
    providerStore: provider.store,
    email: EMAIL_METHOD,
  });
  return { grants, deps };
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

describe('native client admission', () => {
  const refusedAttestation: AttestationService = { kind: 'refused', problems: [] };
  const refusal = {
    status: 401,
    body: {
      error: 'invalid_client',
      error_description: 'this environment is not configured to attest this client',
    },
  };

  const cases: [string, string, unknown][] = [
    [
      'challenge',
      UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
      { client_id: KILO_MOBILE_CLIENT_ID, method: 'google' },
    ],
    [
      'email start',
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody({ challenge_id: 'A'.repeat(43), challenge: 'B'.repeat(43) }),
    ],
    [
      'token',
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }),
    ],
  ];
  it.each(cases)(
    'refuses the %s endpoint where the environment cannot attest the mobile client',
    async (_name, path, body) => {
      const response = await handleNativeSignInRequest(
        jsonRequest(path, body),
        path,
        nativeDeps({ attestation: refusedAttestation })
      );
      expect(response).not.toBeNull();
      if (response === null) throw new Error(`no native handler for ${path}`);
      expect(response.status).toBe(refusal.status);
      expect(response.headers.get('WWW-Authenticate')).toBe(
        'OAuth-Client-Attestation realm="uts", error="invalid_client"'
      );
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual(refusal.body);
    }
  );

  it('leaves non-401 refusals without a WWW-Authenticate challenge', async () => {
    const invalid = await handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_SIGNIN_CHALLENGE_PATH, { client_id: KILO_MOBILE_CLIENT_ID }),
      UTS_NATIVE_SIGNIN_CHALLENGE_PATH,
      nativeDeps({})
    );
    expect(invalid).not.toBeNull();
    if (invalid === null) throw new Error('no native handler for the challenge path');
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('WWW-Authenticate')).toBeNull();
  });
});

describe('native email sign-in', () => {
  it('answers a single-use challenge and consumes it once', async () => {
    const { deps, signIn, provider } = emailStartDeps({
      attestation: { kind: 'unattested_development', store: exemptOnlyStore },
    });
    const challenge = await issueEmailChallenge(deps);
    expect(signIn.calls.map(call => call.method)).toContain('createEmailChallenge');
    const result = await call(deps, UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge));
    expect(result.status).toBe(200);
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(1);
    // The same pair cannot start a second email: the flow row is consumed once.
    const replay = await call(deps, UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge));
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(1);
  });

  it('refuses an organization that requires SSO before storing anything', async () => {
    const { deps } = emailStartDeps({
      attestation: { kind: 'unattested_development', store: exemptOnlyStore },
      startEmail: async () => ({ outcome: 'sso_required' }),
    });
    const challenge = await issueEmailChallenge(deps);
    const result = await call(deps, UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge));
    expect(result).toMatchObject({ status: 403, body: { error: 'sso_required' } });
  });

  it('sends the code and reports its life', async () => {
    const sent: unknown[] = [];
    const { deps } = emailStartDeps({
      attestation: { kind: 'unattested_development', store: exemptOnlyStore },
      mailer: async message => {
        sent.push(message);
        return 'sent';
      },
    });
    const challenge = await issueEmailChallenge(deps);
    const result = await call(deps, UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge));
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ sent: true, with_code: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: EMAIL });
    const message = sent[0];
    if (typeof message !== 'object' || message === null || !('code' in message)) {
      throw new Error('the mail carries no code');
    }
    expect(message.code).toMatch(/^\d{6}$/);
  });

  it('returns the response before settlement finishes and tracks it for background execution', async () => {
    let settleStarted!: () => void;
    const started = new Promise<void>(resolve => {
      settleStarted = resolve;
    });
    let finishSettle!: () => void;
    const settlement = new Promise<void>(resolve => {
      finishSettle = resolve;
    });
    const { deps } = emailStartDeps({
      attestation: { kind: 'unattested_development', store: exemptOnlyStore },
      settleEmailStart: async () => {
        settleStarted();
        await settlement;
      },
    });
    const tracked: Promise<unknown>[] = [];
    deps.methods.background = work => {
      tracked.push(work);
    };
    const challenge = await issueEmailChallenge(deps);
    const pending = handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge)),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    let responded = false;
    const response = pending.then(value => {
      responded = true;
      return value;
    });
    try {
      await started;
      for (let index = 0; index < 50; index++) await Promise.resolve();
      expect(responded).toBe(true);
      expect(tracked).toHaveLength(1);
    } finally {
      finishSettle();
    }
    const answer = await response;
    expect(answer?.status).toBe(200);
    expect(await answer?.json()).toMatchObject({ sent: true });
    await tracked[0];
  });

  it('logs the mail failure reason without the recipient when native delivery fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { deps } = emailStartDeps({
        attestation: { kind: 'unattested_development', store: exemptOnlyStore },
        mailer: async () => ({ outcome: 'retryable', reason: 'http_502' }),
      });
      const challenge = await issueEmailChallenge(deps);
      const result = await call(deps, UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge));
      expect(result.status).toBe(503);
      const logged = errorSpy.mock.calls.map(([line]) => String(line));
      expect(logged.map(line => JSON.parse(line))).toContainEqual({
        event: 'uts.signin.mail_failed',
        result: 'retryable',
        reason: 'http_502',
      });
      expect(logged.join('\n')).not.toContain(EMAIL);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('answers a capped send network as 429 with its window left, and mails nothing', async () => {
    const sent: unknown[] = [];
    const { deps, provider } = emailStartDeps({
      attestation: { kind: 'unattested_development', store: exemptOnlyStore },
      startEmail: async () => ({ outcome: 'rate_limited', retryAfterSeconds: 1234 }),
      mailer: async message => {
        sent.push(message);
        return 'sent';
      },
    });
    const challenge = await issueEmailChallenge(deps);
    const response = await handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge)),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    if (response === null) throw new Error('no native email start handler');
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('1234');
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(1);
    expect(sent).toHaveLength(0);
  });

  it('answers a retryable 503 when the send count cannot be stored', async () => {
    const { deps } = emailStartDeps({
      attestation: { kind: 'unattested_development', store: exemptOnlyStore },
      startEmail: async () => {
        throw storeFailure('retryable');
      },
    });
    const challenge = await issueEmailChallenge(deps);
    const response = await handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge)),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    if (response === null) throw new Error('no native email start handler');
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).not.toBeNull();
  });
});

describe('native email sign-in containment', () => {
  it('refuses the start while the deployment switch is off', async () => {
    const result = await call(nativeDeps({}), UTS_NATIVE_EMAIL_START_PATH, {
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
      challenge_id: 'A'.repeat(43),
      challenge: 'B'.repeat(43),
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

describe('native email start attestation', () => {
  it('requires a device proof in a verified environment, before consuming the challenge', async () => {
    const store = keyStore();
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    const { deps, signIn } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const result = await call(deps, UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge));
    expect(result).toMatchObject({ status: 400, body: { error: 'attestation_required' } });
    expect(store.calls).toEqual([]);
    expect(signIn.calls.map(call => call.method)).not.toContain('consumeEmailChallenge');
  });

  it('refuses a challenge that was never issued, before any verifier', async () => {
    const store = keyStore();
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    const { deps } = emailStartDeps({ attestation: service.attestation });
    await issueEmailChallenge(deps);
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(
        { challenge_id: 'A'.repeat(43), challenge: 'B'.repeat(43) },
        {
          type: 'play_integrity',
          proof: playIntegrityToken(),
        }
      )
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(store.calls).toEqual([]);
  });

  it('answers the recipient rule only after the challenge is spent (B3-12)', async () => {
    const { deps, provider } = emailStartDeps({
      attestation: { kind: 'unattested_development', store: exemptOnlyStore },
    });
    const allowList: SignInMethods['email'] = {
      status: 'on',
      hashKey: new Uint8Array(32),
      delivery: {
        kind: 'mailgun',
        mailer: async () => 'sent',
        turnstile: async () => 'passed',
        siteKey: 'site-key',
        recipients: {
          kind: 'allow_list',
          addresses: new Set(),
          domains: new Set(['allowed.test']),
        },
      },
    };
    const listed = { ...deps, methods: { ...deps.methods, email: allowList } };
    // A bogus challenge gets the challenge refusal, never the allow-list answer or device refusal header.
    const bogusResponse = await handleNativeSignInRequest(
      jsonRequest(
        UTS_NATIVE_EMAIL_START_PATH,
        emailStartBody({ challenge_id: 'A'.repeat(43), challenge: 'B'.repeat(43) })
      ),
      UTS_NATIVE_EMAIL_START_PATH,
      listed
    );
    expect(bogusResponse?.status).toBe(400);
    expect(bogusResponse?.headers.get(UTS_ATTESTATION_REFUSAL_HEADER)).toBeNull();
    expect(await bogusResponse?.json()).toMatchObject({ error: 'invalid_grant' });
    // A spent, valid challenge for an address outside the list gets the recipient refusal.
    const challenge = await issueEmailChallenge(listed);
    const refused = await call(listed, UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge));
    expect(refused).toMatchObject({ status: 403, body: { error: 'recipient_not_allowed' } });
    expect(provider.calls).toHaveLength(0);
  });

  it('verifies an App Attest key over the challenge and stores it', async () => {
    const store = keyStore();
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    const { deps, provider } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const device = await standInAppAttestDevice(service.ca, APP_ID);
    const { clientDataHash } = await emailProofTarget(challenge.challenge);
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(challenge, {
        type: 'app_attest_key',
        proof: await device.attest(clientDataHash),
        key_id: device.keyId,
      })
    );
    expect(result.status).toBe(200);
    const registered = store.calls.find(call => call.method === 'registerAppAttestKey');
    if (registered?.method !== 'registerAppAttestKey') throw new Error('the key was not stored');
    expect(registered.publicKey).toHaveLength(65);
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(1);
  });

  it('sets X-Kilo-Attestation-Refused on malformed or refused Play Integrity email start proofs', async () => {
    const store = keyStore();
    const service = await verifiedAttestation(store.access, async () => ({
      status: 'decoded',
      verdict: {
        ...playVerdict({
          requestHash: '0'.repeat(64),
          packageName: PACKAGE,
          certificateDigest: Buffer.from(DIGEST).toString('base64url'),
          appRecognitionVerdict: 'UNRECOGNIZED_VERSION',
          deviceRecognitionVerdict: [],
        }),
        requestDetails: {
          requestPackageName: PACKAGE,
          requestHash: '0'.repeat(64),
          timestampMillis: Date.now(),
        },
      },
    }));
    const { deps } = emailStartDeps({ attestation: service.attestation });
    const c1 = await issueEmailChallenge(deps);
    const malformed = await handleNativeSignInRequest(
      jsonRequest(
        UTS_NATIVE_EMAIL_START_PATH,
        emailStartBody(c1, { type: 'play_integrity', proof: 'not-a-jwe' })
      ),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    expect(malformed?.status).toBe(400);
    expect(malformed?.headers.get(UTS_ATTESTATION_REFUSAL_HEADER)).toBe('1');
    expect(await malformed?.json()).toMatchObject({ error: 'invalid_grant' });

    const c2 = await issueEmailChallenge(deps);
    const refused = await handleNativeSignInRequest(
      jsonRequest(
        UTS_NATIVE_EMAIL_START_PATH,
        emailStartBody(c2, { type: 'play_integrity', proof: playIntegrityToken() })
      ),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    expect(refused?.status).toBe(400);
    expect(refused?.headers.get(UTS_ATTESTATION_REFUSAL_HEADER)).toBe('1');
    expect(await refused?.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('asks for a new key when the assertion names one UTS does not hold, and spends the challenge', async () => {
    const store = keyStore(null);
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    const { deps, provider } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const device = await standInAppAttestDevice(service.ca, APP_ID);
    const { clientDataHash } = await emailProofTarget(challenge.challenge);
    const body = emailStartBody(challenge, {
      type: 'app_attest_assertion',
      proof: await device.assert(clientDataHash),
      key_id: device.keyId,
    });
    const first = await call(deps, UTS_NATIVE_EMAIL_START_PATH, body);
    expect(first).toMatchObject({ status: 400, body: { error: 'attestation_required' } });
    expect(store.calls.map(call => call.method)).toEqual(['appAttestKey']);
    // The app must request a fresh challenge: this one is spent, and no second verifier runs.
    const replay = await call(deps, UTS_NATIVE_EMAIL_START_PATH, body);
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(store.calls.map(call => call.method)).toEqual(['appAttestKey']);
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(0);
  });

  it('verifies an assertion of a stored key and advances its counter', async () => {
    const registration = keyStore();
    const first = await verifiedAttestation(registration.access, unexpectedDecode);
    const device = await standInAppAttestDevice(first.ca, APP_ID);
    const firstRun = emailStartDeps({ attestation: first.attestation });
    const firstChallenge = await issueEmailChallenge(firstRun.deps);
    const attested = await call(
      firstRun.deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(firstChallenge, {
        type: 'app_attest_key',
        proof: await device.attest(
          (await emailProofTarget(firstChallenge.challenge)).clientDataHash
        ),
        key_id: device.keyId,
      })
    );
    expect(attested.status).toBe(200);
    const registered = registration.calls.find(call => call.method === 'registerAppAttestKey');
    if (registered?.method !== 'registerAppAttestKey') throw new Error('the key was not stored');

    const store = keyStore({ publicKey: registered.publicKey, signCount: 0 });
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    const { deps } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const { clientDataHash } = await emailProofTarget(challenge.challenge);
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(challenge, {
        type: 'app_attest_assertion',
        proof: await device.assert(clientDataHash),
        key_id: device.keyId,
      })
    );
    expect(result.status).toBe(200);
    const advanced = store.calls.find(call => call.method === 'advanceAppAttestKey');
    if (advanced?.method !== 'advanceAppAttestKey') throw new Error('the counter was not advanced');
    expect(advanced.signCount).toBe(1);
  });

  it.each([
    ['a classic compact JWE', () => playIntegrityToken()],
    ['an opaque Standard Integrity token', () => Buffer.alloc(600, 0xa5).toString('base64url')],
  ])('accepts a Play Integrity verdict for this challenge as %s', async (_label, mint) => {
    const store = keyStore();
    // The verdict must name the hash of the challenge the start consumes, so the decode reads the
    // target of the challenge the run actually issued.
    let target: string | null = null;
    const verified = await verifiedAttestation(store.access, async () => {
      if (target === null) throw new Error('no challenge target');
      return {
        status: 'decoded',
        verdict: {
          ...playVerdict({
            requestHash: target,
            packageName: PACKAGE,
            certificateDigest: Buffer.from(DIGEST).toString('base64url'),
          }),
          requestDetails: {
            requestPackageName: PACKAGE,
            requestHash: target,
            timestampMillis: Date.now(),
          },
        },
      };
    });
    const verifiedRun = emailStartDeps({ attestation: verified.attestation });
    const live = await issueEmailChallenge(verifiedRun.deps);
    target = (await emailProofTarget(live.challenge)).requestHash;
    const token = mint();
    const result = await call(
      verifiedRun.deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(live, { type: 'play_integrity', proof: token })
    );
    expect(result.status).toBe(200);
  });

  it.each([
    ['too short', 'not-a-jwe'],
    ['whitespace', `${'A'.repeat(40)} ${'B'.repeat(40)}`],
    ['a non-base64url character', `${'A'.repeat(40)}+${'B'.repeat(40)}`],
    ['an empty segment', `${'A'.repeat(40)}..${'B'.repeat(40)}`],
    ['a trailing dot', `${'A'.repeat(80)}.`],
  ])('refuses a Play token with %s before any decode or network charge', async (_label, proof) => {
    let decodes = 0;
    const store = keyStore();
    const service = await verifiedAttestation(store.access, async () => {
      decodes += 1;
      throw new Error('unexpected decode');
    });
    const { deps, provider, signIn } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(challenge, { type: 'play_integrity', proof })
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(decodes).toBe(0);
    // A malformed proof spends none of the shared network's few daily attestation attempts.
    expect(signIn.calls.map(call => call.method)).not.toContain(
      'countEmailStartAttestationAttempt'
    );
    expect(provider.calls).toHaveLength(0);
  });

  it('answers a capped proof network as 429 before the decode or any send', async () => {
    let decodes = 0;
    const store = keyStore();
    const service = await verifiedAttestation(store.access, async () => {
      decodes += 1;
      throw new Error('unexpected decode');
    });
    const { deps, provider, signIn } = emailStartDeps({
      attestation: service.attestation,
      countAttestation: async () => ({ allowed: false, retryAfterSeconds: 900 }),
    });
    const challenge = await issueEmailChallenge(deps);
    const response = await handleNativeSignInRequest(
      jsonRequest(
        UTS_NATIVE_EMAIL_START_PATH,
        emailStartBody(challenge, { type: 'play_integrity', proof: playIntegrityToken() })
      ),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    if (response === null) throw new Error('no native email start handler');
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('900');
    expect(decodes).toBe(0);
    expect(signIn.calls.map(call => call.method)).toContain('countEmailStartAttestationAttempt');
    expect(signIn.calls.map(call => call.method)).not.toContain('countEmailNetworkStart');
    expect(provider.calls).toHaveLength(0);
  });

  it('does not exhaust the network day after one refused Play Integrity verdict', async () => {
    let decodes = 0;
    let dayAttempts = 0;
    // The legacy day-stop a refused verdict used to call, modelled on the shared counter the
    // route charges: raising it to the cap makes the next Play attempt answer 429 on old code.
    const fakeStore: AttestationStore & {
      stopEmailStartAttestationsForDay: () => Promise<void>;
    } = {
      claim: async () => {
        throw new Error('unexpected claim');
      },
      claimPlayAttestation: async () => {
        throw new Error('unexpected claimPlayAttestation');
      },
      settle: async () => {
        throw new Error('unexpected settle');
      },
      exempt: async () => {
        throw new Error('unexpected exempt');
      },
      appAttestKey: async () => null,
      registerAppAttestKey: async () => 'registered' as const,
      advanceAppAttestKey: async () => true,
      countEmailStartPlayDecode: async () => true,
      stopEmailStartAttestationsForDay: async () => {
        dayAttempts = 3;
      },
    };
    const service = await verifiedAttestation(
      work => work(fakeStore),
      async () => {
        decodes += 1;
        return { status: 'invalid_token' as const };
      }
    );
    const { deps, provider } = emailStartDeps({
      attestation: service.attestation,
      countAttestation: async () => {
        if (dayAttempts >= 3) return { allowed: false, retryAfterSeconds: 3600 };
        dayAttempts += 1;
        return { allowed: true };
      },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const challenge = await issueEmailChallenge(deps);
      const result = await call(
        deps,
        UTS_NATIVE_EMAIL_START_PATH,
        emailStartBody(challenge, { type: 'play_integrity', proof: playIntegrityToken() })
      );
      // Each refused verdict spends only its own counted attempt: the next start on the same
      // network still reaches a decode instead of answering 429 for the rest of the day.
      expect(result).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    }
    expect(decodes).toBe(2);
    expect(dayAttempts).toBe(2);
    expect(provider.calls).toHaveLength(0);
  });

  it('does not charge an App Attest proof to the Play Integrity network budget', async () => {
    const store = keyStore();
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    let playAttempts = 0;
    const { deps, provider } = emailStartDeps({
      attestation: service.attestation,
      countAttestation: async () => {
        playAttempts += 1;
        return { allowed: false, retryAfterSeconds: 900 };
      },
    });
    const challenge = await issueEmailChallenge(deps);
    const device = await standInAppAttestDevice(service.ca, APP_ID);
    const { clientDataHash } = await emailProofTarget(challenge.challenge);
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(challenge, {
        type: 'app_attest_key',
        proof: await device.attest(clientDataHash),
        key_id: device.keyId,
      })
    );
    // Even with the Play Integrity network budget spent, the iOS proof spends no decode and
    // the start goes through.
    expect(result.status).toBe(200);
    expect(playAttempts).toBe(0);
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(1);
  });

  it.each([
    ['late in the Pacific day', '2026-12-11T07:30:00Z', 1800],
    ['late in the UTC day', '2026-12-11T23:30:00Z', 30_600],
    ['just past Pacific midnight', '2026-12-11T08:30:00Z', 84_600],
    ['on the day daylight time starts', '2026-03-08T09:00:00Z', 79_200],
  ])(
    'B3-30: answers 429 until the next Pacific midnight %s, before any decode or send',
    async (_name, now, retryAfter) => {
      let decodes = 0;
      const store = keyStore(null, undefined, false);
      const service = await verifiedAttestation(store.access, async () => {
        decodes += 1;
        throw new Error('unexpected decode');
      });
      const { deps, provider } = emailStartDeps({ attestation: service.attestation });
      const challenge = await issueEmailChallenge(deps);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(now));
      let response: Response | null;
      try {
        response = await handleNativeSignInRequest(
          jsonRequest(
            UTS_NATIVE_EMAIL_START_PATH,
            emailStartBody(challenge, { type: 'play_integrity', proof: playIntegrityToken() })
          ),
          UTS_NATIVE_EMAIL_START_PATH,
          deps
        );
      } finally {
        vi.useRealTimers();
      }
      if (response === null) throw new Error('no native email start handler');
      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe(String(retryAfter));
      expect(decodes).toBe(0);
      expect(provider.calls).toHaveLength(0);
    }
  );

  it('never spends a send slot when the proof is refused', async () => {
    const store = keyStore(null);
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    const { deps, provider, signIn } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const device = await standInAppAttestDevice(service.ca, APP_ID);
    const { clientDataHash } = await emailProofTarget(challenge.challenge);
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(challenge, {
        type: 'app_attest_assertion',
        proof: await device.assert(clientDataHash),
        key_id: device.keyId,
      })
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'attestation_required' } });
    expect(signIn.calls.map(call => call.method)).not.toContain('countEmailNetworkStart');
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(0);
  });

  it('answers a retryable 503 when the key statement cannot be stored', async () => {
    const store = keyStore(null, storeFailure('retryable'));
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    const { deps, provider } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const device = await standInAppAttestDevice(service.ca, APP_ID);
    const response = await handleNativeSignInRequest(
      jsonRequest(
        UTS_NATIVE_EMAIL_START_PATH,
        emailStartBody(challenge, {
          type: 'app_attest_key',
          proof: await device.attest((await emailProofTarget(challenge.challenge)).clientDataHash),
          key_id: device.keyId,
        })
      ),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    if (response === null) throw new Error('no native email start handler');
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).not.toBeNull();
    expect(provider.calls).toHaveLength(0);
  });

  it('refuses a proof bound to another domain, so a code proof can never start an email', async () => {
    const store = keyStore();
    const service = await verifiedAttestation(store.access, unexpectedDecode);
    const { deps, provider } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const device = await standInAppAttestDevice(service.ca, APP_ID);
    // The code exchange's label over the same raw value: a different nonce, so a different device.
    const codeLabelHash = await clientDataHashOf(challenge.challenge);
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(challenge, {
        type: 'app_attest_key',
        proof: await device.attest(codeLabelHash),
        key_id: device.keyId,
      })
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(store.calls).toEqual([]);
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(0);
  });

  it('answers a retryable 503 while the attestation policy cannot be read', async () => {
    const { deps, signIn } = emailStartDeps({ attestation: { kind: 'unavailable' } });
    const challenge = await issueEmailChallenge(deps);
    const response = await handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_EMAIL_START_PATH, emailStartBody(challenge)),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    if (response === null) throw new Error('no native email start handler');
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).not.toBeNull();
    expect(signIn.calls.map(call => call.method)).not.toContain('consumeEmailChallenge');
  });

  it('answers a retryable 503 while Google cannot be asked, and the challenge stays spent', async () => {
    const store = keyStore();
    const service = await verifiedAttestation(store.access, async () => ({
      status: 'unavailable',
      reason: 'quota',
    }));
    const { deps, provider } = emailStartDeps({ attestation: service.attestation });
    const challenge = await issueEmailChallenge(deps);
    const body = emailStartBody(challenge, {
      type: 'play_integrity',
      proof: playIntegrityToken(),
    });
    const response = await handleNativeSignInRequest(
      jsonRequest(UTS_NATIVE_EMAIL_START_PATH, body),
      UTS_NATIVE_EMAIL_START_PATH,
      deps
    );
    if (response === null) throw new Error('no native email start handler');
    expect(response.status).toBe(503);
    const replay = await call(deps, UTS_NATIVE_EMAIL_START_PATH, body);
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(provider.calls.filter(call => call.method === 'startEmail')).toHaveLength(0);
  });
});

describe('native sign-in token', () => {
  it('prefetches the local email method once and forwards it to finishResolvedEmail', async () => {
    const method = { id: 'account-1', email: EMAIL, importedAt: null };
    const provider = fakeProviderStore({
      localSignInOwnerAccount: async () => method,
      localSignInOwner: async () => 'unexpected-local-owner',
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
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
          authTime: new Date(),
          amr: ['email_code'] as const,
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
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const result = await call(
      nativeDeps({ grants, signIn, providerStore: provider.store, email: EMAIL_METHOD }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(result.status).toBe(200);
    expect(provider.calls.map(entry => entry.method)).not.toContain('localSignInOwner');
    expect(provider.calls.filter(entry => entry.method === 'localSignInOwnerAccount')).toHaveLength(
      1
    );
    expect(
      provider.calls.find(entry => entry.method === 'finishResolvedEmail')?.input[0]
    ).toMatchObject({
      expectedAccount: 'account-1',
      prefetchedMethod: method,
    });
  });

  it('forwards the prefetched method and null session SSO to completeFlow for native OIDC', async () => {
    const origin = 'http://127.0.0.1:9011';
    const challenge = 'J'.repeat(43);
    const settings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
        SIGNIN_DEV_ENDPOINTS: JSON.stringify({
          oidc: {
            google: {
              issuers: [origin],
              authorization: `${origin}/authorize`,
              token: `${origin}/token`,
              jwks: `${origin}/native-prefetch-jwks`,
            },
          },
        }),
      }),
      config
    );
    const flow = {
      intent: 'sign_in' as const,
      returnTo: '/signin/done',
      connection: null,
      organization: null,
      appOrganizationId: null,
    };
    const method = { id: 'account-1', email: EMAIL, importedAt: null };
    const provider = fakeProviderStore({
      readFlow: async () => flow,
      localSignInOwnerAccount: async () => method,
      localSignInOwner: async () => 'unexpected-local-owner',
      completeFlow: async () => ({
        outcome: 'signed_in',
        returnTo: '/signin/done',
        signedIn: {
          sessionId: 'session-1',
          accountId: 'account-1',
          accountCreated: false,
          methodLinked: false,
          authTime: new Date('2026-02-02T00:00:00Z'),
          amr: ['native'] as const,
        },
      }),
    });
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const signIn = fakeSignIn({
      readSession: async () => ({
        sessionId: 'session-1',
        accountId: 'account-1',
        authTime: new Date('2026-01-01T00:00:00Z'),
        amr: ['native'],
      }),
    });
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k-prefetch', alg: 'RS256', use: 'sig' };
    const nonce = Buffer.from(await sha256(`${UTS_NATIVE_NONCE_LABEL}${challenge}`)).toString(
      'base64url'
    );
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      iss: origin,
      aud: 'google-client',
      sub: 'user-1',
      nonce,
      iat: now,
      exp: now + 300,
      email: EMAIL,
      email_verified: true,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'k-prefetch', typ: 'JWT' })
      .sign(privateKey);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ keys: [jwk] }));
    try {
      const result = await call(
        nativeDeps({ grants, signIn, providerStore: provider.store, settings }),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({
          method: 'google',
          id_token: idToken,
          challenge_id: 'K'.repeat(43),
          challenge,
        })
      );
      expect(result.status).toBe(200);
    } finally {
      fetchSpy.mockRestore();
    }
    expect(provider.calls.map(entry => entry.method)).not.toContain('localSignInOwner');
    expect(provider.calls.filter(entry => entry.method === 'localSignInOwnerAccount')).toHaveLength(
      1
    );
    expect(provider.calls.find(entry => entry.method === 'completeFlow')?.input[0]).toMatchObject({
      expectedAccount: 'account-1',
      prefetchedMethod: method,
      sessionSso: null,
    });
  });

  it('accepts Google native ID tokens for configured SIGNIN_GOOGLE_NATIVE_CLIENT_IDS and rejects unregistered audiences or malformed config', async () => {
    const origin = 'http://127.0.0.1:9019';
    const mobileWebClientId = '1000529458754-mobileweb.apps.googleusercontent.com';
    const mobileIosClientId = '1000529458754-mobileios.apps.googleusercontent.com';
    const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
    const jwk = {
      ...(await exportJWK(publicKey)),
      kid: 'k-native-google',
      alg: 'RS256',
      use: 'sig',
    };
    const challenge = 'M'.repeat(43);
    const nonce = Buffer.from(await sha256(`${UTS_NATIVE_NONCE_LABEL}${challenge}`)).toString(
      'base64url'
    );
    const devEndpoints = JSON.stringify({
      oidc: {
        google: {
          issuers: [origin],
          authorization: `${origin}/authorize`,
          token: `${origin}/token`,
          jwks: `${origin}/native-google-aud-jwks`,
        },
      },
    });
    const settings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: '1000529458754-browserweb.apps.googleusercontent.com',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
        SIGNIN_GOOGLE_NATIVE_CLIENT_IDS: `${mobileWebClientId},${mobileIosClientId}`,
        SIGNIN_DEV_ENDPOINTS: devEndpoints,
      }),
      config
    );
    expect(settings.providers.google.status).toBe('on');

    const badSettings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: '1000529458754-browserweb.apps.googleusercontent.com',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
        SIGNIN_GOOGLE_NATIVE_CLIENT_IDS: 'not-a-google-client-id',
      }),
      config
    );
    expect(badSettings.providers.google).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_GOOGLE_NATIVE_CLIENT_IDS'],
    });

    const whitespaceSettings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: '1000529458754-browserweb.apps.googleusercontent.com',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
        SIGNIN_GOOGLE_NATIVE_CLIENT_IDS: '   ',
      }),
      config
    );
    expect(whitespaceSettings.providers.google).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_GOOGLE_NATIVE_CLIENT_IDS'],
    });

    const orphanedSettings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_NATIVE_CLIENT_IDS: mobileIosClientId,
      }),
      config
    );
    expect(orphanedSettings.providers.google).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_GOOGLE_CLIENT_ID'],
    });

    const now = Math.floor(Date.now() / 1000);
    const signForAudience = (aud: string, tokenNonce = nonce) =>
      new SignJWT({
        iss: origin,
        aud,
        sub: 'google-sub-native',
        nonce: tokenNonce,
        iat: now,
        exp: now + 300,
        email: EMAIL,
        email_verified: true,
      })
        .setProtectedHeader({ alg: 'RS256', kid: 'k-native-google', typ: 'JWT' })
        .sign(privateKey);

    const makeDeps = () => {
      const flow = {
        intent: 'sign_in' as const,
        returnTo: '/signin/done',
        connection: null,
        organization: null,
        appOrganizationId: null,
      };
      const provider = fakeProviderStore({
        readFlow: async () => flow,
        localSignInOwnerAccount: async () => ({ id: 'account-1', email: EMAIL, importedAt: null }),
        completeFlow: async () => ({
          outcome: 'signed_in',
          returnTo: '/signin/done',
          signedIn: {
            sessionId: 'session-1',
            accountId: 'account-1',
            accountCreated: false,
            methodLinked: false,
            authTime: new Date('2026-02-02T00:00:00Z'),
            amr: ['native'] as const,
          },
        }),
      });
      const signIn = fakeSignIn({
        readSession: async () => ({
          sessionId: 'session-1',
          accountId: 'account-1',
          authTime: new Date('2026-01-01T00:00:00Z'),
          amr: ['native'],
        }),
      });
      const grants = fakeGrants({
        issueCode: async () => ({ outcome: 'issued', orgRole: null }),
      });
      return nativeDeps({ grants, signIn, providerStore: provider.store, settings });
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ keys: [jwk] }));
    try {
      const iosResult = await call(
        makeDeps(),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({
          method: 'google',
          id_token: await signForAudience(mobileIosClientId),
          challenge_id: 'N'.repeat(43),
          challenge,
        })
      );
      expect(iosResult.status).toBe(200);

      const androidResult = await call(
        makeDeps(),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({
          method: 'google',
          id_token: await signForAudience(mobileWebClientId),
          challenge_id: 'P'.repeat(43),
          challenge,
        })
      );
      expect(androidResult.status).toBe(200);

      const unknownAudResult = await call(
        makeDeps(),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({
          method: 'google',
          id_token: await signForAudience('999999999-foreign.apps.googleusercontent.com'),
          challenge_id: 'Q'.repeat(43),
          challenge,
        })
      );
      expect(unknownAudResult.status).toBe(400);

      const wrongNonceResult = await call(
        makeDeps(),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({
          method: 'google',
          id_token: await signForAudience(mobileIosClientId, 'wrong-nonce'),
          challenge_id: 'R'.repeat(43),
          challenge,
        })
      );
      expect(wrongNonceResult.status).toBe(400);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('issues the authorization code the /token exchange needs', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => 'account-1',
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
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
          authTime: new Date('2026-02-02T00:00:00Z'),
          amr: ['email_code'] as const,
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
      authTime: new Date('2026-02-02T00:00:00Z'),
      amr: ['email_code'],
    });
    // The code binds the session the settlement inserted, never a second session read.
    expect(signIn.calls.some(call => call.method === 'readSession')).toBe(false);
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
        turnstilePassed: false,
        bound: true,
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
          authTime: new Date(),
          amr: ['email_code'] as const,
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

  it.each([
    [false, { error: 'invalid_code', error_description: 'that code is not right' }],
    [true, { error: 'invalid_code', error_description: 'that code is not right', entries_left: 3 }],
  ])(
    'reports a wrong code (bound %s) without issuing anything, with entries left only for a bound code',
    async (bound, body) => {
      const provider = fakeProviderStore({
        localSignInOwner: async () => 'account-1',
        verifyEmailCode: async () => ({
          outcome: 'invalid_code',
          entriesLeft: 3,
          returnTo: '/signin/done',
          bound,
        }),
      });
      const grants = fakeGrants();
      const result = await call(
        nativeDeps({
          grants,
          providerStore: provider.store,
          email: EMAIL_METHOD,
        }),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({ method: 'email_otp', email: EMAIL, code: '000000' })
      );
      // An unbound miss and an unbound wrong guess answer the same body (B3-03).
      expect(result).toEqual(expect.objectContaining({ status: 400, body }));
      expect(grants.calls).toHaveLength(0);
      // The app holds no browser binder and follows no stored path.
      expect(
        provider.calls.find(call => call.method === 'verifyEmailCode')?.input[0]
      ).toMatchObject({
        binderHashes: [],
        redeemOnly: true,
      });
    }
  );

  it('reads the challenge before the ID token, so a spent challenge never reaches a verifier (B3-11)', async () => {
    const provider = fakeProviderStore({ readFlow: async () => null });
    const result = await call(
      nativeDeps({ providerStore: provider.store }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({
        method: 'google',
        id_token: 'not.a.token',
        challenge_id: 'A'.repeat(43),
        challenge: 'B'.repeat(43),
      })
    );
    // Google is not configured here: verifying the token first would answer method_unavailable.
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(provider.calls.map(call => call.method)).toEqual(['readFlow']);
  });

  it('lets one completion of a challenge run at a time in the isolate', async () => {
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const { promise: reading, resolve: readStarted } = Promise.withResolvers<void>();
    const provider = fakeProviderStore({
      readFlow: async () => {
        readStarted();
        await gate;
        return null;
      },
    });
    const deps = nativeDeps({ providerStore: provider.store });
    const body = tokenBody({
      method: 'google',
      id_token: 'not.a.token',
      challenge_id: 'C'.repeat(43),
      challenge: 'D'.repeat(43),
    });
    const first = call(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
    await reading;
    const replay = await call(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    open();
    expect(await first).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(provider.calls.map(call => call.method)).toEqual(['readFlow']);
  });

  it.each([
    ['a 503', '503', () => new Response('down', { status: 503 })],
    ['a 429', '429', () => new Response('slow down', { status: 429 })],
    ['truncated JSON', 'truncated', () => new Response('{"keys":[', { status: 200 })],
  ])(
    'answers 503 when Google keys answer %s, and keeps the challenge',
    async (_name, slug, jwks) => {
      const flow = {
        intent: 'sign_in' as const,
        returnTo: '/signin/done',
        connection: null,
        organization: null,
        appOrganizationId: null,
      };
      const origin = 'http://127.0.0.1:9005';
      const provider = fakeProviderStore({ readFlow: async () => flow });
      const deps = nativeDeps({
        providerStore: provider.store,
        settings: readSignInConfig(
          signInInput({
            SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
            SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
            SIGNIN_DEV_ENDPOINTS: JSON.stringify({
              oidc: {
                google: {
                  issuers: [origin],
                  authorization: `${origin}/authorize`,
                  token: `${origin}/token`,
                  jwks: `${origin}/native-outage-${slug}`,
                },
              },
            }),
          }),
          config
        ),
      });
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const idToken = `${part({ alg: 'RS256', kid: 'k1' })}.${part({ sub: 'user-1' })}.c2ln`;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jwks());
      try {
        const response = await handleNativeSignInRequest(
          jsonRequest(
            UTS_NATIVE_SIGNIN_TOKEN_PATH,
            tokenBody({
              method: 'google',
              id_token: idToken,
              challenge_id: 'E'.repeat(43),
              challenge: 'F'.repeat(43),
            })
          ),
          UTS_NATIVE_SIGNIN_TOKEN_PATH,
          deps
        );
        expect(response?.status).toBe(503);
        expect(response?.headers.get('Retry-After')).toBe('1');
        expect(await response?.json()).toMatchObject({ error: 'temporarily_unavailable' });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      } finally {
        fetchSpy.mockRestore();
      }
      expect(provider.calls.map(entry => entry.method)).toEqual(['readFlow']);
    }
  );

  it('asks for the cooldown wait when a new key id arrives just after a key set fetch', async () => {
    const flow = {
      intent: 'sign_in' as const,
      returnTo: '/signin/done',
      connection: null,
      organization: null,
      appOrganizationId: null,
    };
    // Its own key set URL: the isolate keeps each key set, and other tests read Google's.
    const origin = 'http://127.0.0.1:9004';
    const deps = nativeDeps({
      providerStore: fakeProviderStore({ readFlow: async () => flow }).store,
      settings: readSignInConfig(
        signInInput({
          SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
          SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
          SIGNIN_DEV_ENDPOINTS: JSON.stringify({
            oidc: {
              google: {
                issuers: [origin],
                authorization: `${origin}/authorize`,
                token: `${origin}/token`,
                jwks: `${origin}/native-cooldown-jwks`,
              },
            },
          }),
        }),
        config
      ),
    });
    const { publicKey } = await generateKeyPair('RS256', { extractable: true });
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const settle = (kid: string) =>
      handleNativeSignInRequest(
        jsonRequest(
          UTS_NATIVE_SIGNIN_TOKEN_PATH,
          tokenBody({
            method: 'google',
            id_token: `${part({ alg: 'RS256', kid })}.${part({ sub: 'user-1' })}.c2ln`,
            challenge_id: 'G'.repeat(43),
            challenge: 'H'.repeat(43),
          })
        ),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        deps
      );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => Response.json({ keys: [jwk] }));
    try {
      // A bad signature under a known key is refused, and leaves the key set warm.
      const refused = await settle('k1');
      expect(refused?.status).toBe(400);
      expect(await refused?.json()).toMatchObject({ error: 'invalid_grant' });

      const response = await settle('k2');
      expect(response?.status).toBe(503);
      expect(response?.headers.get('Retry-After')).toBe('30');
      expect(await response?.json()).toMatchObject({ error: 'temporarily_unavailable' });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('limits token settlements per writer before any statement runs (B3-11)', async () => {
    const provider = fakeProviderStore({ readFlow: async () => null });
    const deps = nativeDeps({ providerStore: provider.store });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      const response = await handleNativeSignInRequest(
        new Request(`${config.endpoints.issuer}${UTS_NATIVE_SIGNIN_TOKEN_PATH}`, {
          method: 'POST',
          body: JSON.stringify(
            tokenBody({
              method: 'google',
              id_token: 'not.a.token',
              challenge_id: 'A'.repeat(43),
              challenge: 'B'.repeat(43),
            })
          ),
          headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.77' },
        }),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        deps
      );
      statuses.push(response?.status ?? 0);
      if (attempt === 10) expect(response?.headers.get('Retry-After')).not.toBeNull();
    }
    expect(statuses.slice(0, 10).every(status => status === 400)).toBe(true);
    expect(statuses[10]).toBe(429);
    expect(provider.calls).toHaveLength(10);
  });

  it('names an exhausted code and stopped codes apart', async () => {
    const cases = [
      { stored: { outcome: 'code_locked', returnTo: '/signin/done' }, error: 'code_locked' },
      { stored: { outcome: 'codes_stopped' }, error: 'codes_stopped' },
    ] as const;
    for (const { stored, error } of cases) {
      const provider = fakeProviderStore({ verifyEmailCode: async () => stored });
      const result = await call(
        nativeDeps({
          grants: fakeGrants(),
          providerStore: provider.store,
          email: EMAIL_METHOD,
        }),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({ method: 'email_otp', email: EMAIL, code: '000000' })
      );
      expect(result).toMatchObject({ status: 403, body: { error, entries_left: 0 } });
    }
  });

  it('asks for the web sign-up when no account holds the identity', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => undefined,
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        email: EMAIL,
        returnTo: '/signin/done',
      }),
    });
    const result = await call(
      nativeDeps({ providerStore: provider.store, email: EMAIL_METHOD }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'link_required' } });
  });

  it('reports an existing unverified-email account as email_unverified instead of link_required', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => undefined,
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        email: EMAIL,
        returnTo: '/signin/done',
      }),
    });
    const grants = fakeGrants();
    const resolve = vi.fn(async () => ({
      outcome: 'mailbox_step_up' as const,
      accountId: 'acct-step-up',
      providers: ['gitlab'],
    }));
    const result = await call(
      nativeDeps({
        grants,
        providerStore: provider.store,
        email: EMAIL_METHOD,
        methods: { resolve },
      }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(resolve).toHaveBeenCalledWith(
      { provider: 'email', subject: EMAIL },
      expect.objectContaining({ oauthStepUp: true })
    );
    expect(result).toMatchObject({ status: 403, body: { error: 'email_unverified' } });
    expect(provider.calls.map(call => call.method)).not.toContain('finishResolvedEmail');
    expect(grants.calls).toHaveLength(0);
  });

  it('reports an email collision with another account method as method_in_use instead of link_required', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => undefined,
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        email: EMAIL,
        returnTo: '/signin/done',
      }),
    });
    const grants = fakeGrants();
    const resolve = vi.fn(async () => ({
      outcome: 'email_in_use' as const,
      providers: ['github'],
    }));
    const result = await call(
      nativeDeps({
        grants,
        providerStore: provider.store,
        email: EMAIL_METHOD,
        methods: { resolve },
      }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(result).toMatchObject({ status: 409, body: { error: 'method_in_use' } });
    expect(provider.calls.map(call => call.method)).not.toContain('finishResolvedEmail');
    expect(grants.calls).toHaveLength(0);
  });

  it('still returns account_blocked when email lazy import refuses the account', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => undefined,
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
        email: EMAIL,
        returnTo: '/signin/done',
      }),
    });
    const resolve = vi.fn(async () => ({ outcome: 'refused' as const }));
    const result = await call(
      nativeDeps({ providerStore: provider.store, email: EMAIL_METHOD, methods: { resolve } }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(result).toMatchObject({ status: 403, body: { error: 'account_blocked' } });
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

  it('accepts exactly UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES scopes and refuses one more', async () => {
    const { grants, deps: base } = settlingEmailDeps();
    const deps = { ...base, scopes: () => base.scopes('kilo-api:profile.read') };
    const allScopes = Array.from(
      { length: UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES + 1 },
      (_, i) => `kilo-api:scope${i}.read`
    ).sort();
    const overLimit = await call(
      deps,
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }, allScopes)
    );
    expect(overLimit).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
    expect(grants.calls).toHaveLength(0);

    const atLimit = allScopes.slice(0, UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES);
    const ok = await call(
      deps,
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }, atLimit)
    );
    expect(ok.status).toBe(200);
    expect(grants.calls).toHaveLength(1);
    expect(grants.calls[0]?.input).toMatchObject({ scopes: atLimit });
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

  it('admits the personal mobile organization scopes without an organization', async () => {
    // The app signs in with no `org`, so an organization claim here would refuse the whole grant.
    // The Web receiver re-reads the target organization and the caller's live membership instead.
    const { grants, deps } = settlingEmailDeps();
    const scopes = ['kilo-api:organizations.create', 'kilo-api:organizations.write'];
    const result = await call(
      deps,
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }, scopes)
    );
    expect(result.status).toBe(200);
    const issued = grants.calls.find(entry => entry.method === 'issueCode');
    expect(issued?.input as JsonBody).toMatchObject({ scopes, orgId: null });
  });

  it('refuses org-bound mobile pending-interactions beside another scope before settling', async () => {
    const grants = fakeGrants();
    const provider = fakeProviderStore();
    const result = await call(
      nativeDeps({ grants, providerStore: provider.store }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      {
        ...tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }, [
          KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
          'kilo-api:profile.read',
        ]),
        org: crypto.randomUUID(),
      }
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_scope' } });
    expect(provider.calls).toHaveLength(0);
    expect(grants.calls).toHaveLength(0);
  });

  it('refuses a single-scope org-bound mobile pending-interactions request before settling', async () => {
    const grants = fakeGrants();
    const provider = fakeProviderStore();
    const result = await call(
      nativeDeps({ grants, providerStore: provider.store }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      {
        ...tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' }, [
          KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
        ]),
        org: crypto.randomUUID(),
      }
    );
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_scope' } });
    expect(provider.calls).toHaveLength(0);
    expect(grants.calls).toHaveLength(0);
  });

  it('refuses a GET', async () => {
    const result = await call(nativeDeps({}), UTS_NATIVE_SIGNIN_TOKEN_PATH, {}, 'GET');
    expect(result).toMatchObject({ status: 400, body: { error: 'invalid_request' } });
  });

  it('classifies and logs a grant-store failure during code issuance', async () => {
    const failure = new IdentityStoreError('retryable', {
      sqlState: '08006',
      constraint: 'grant_codes_pkey',
      table: 'grant_codes',
      systemCode: 'ECONNREFUSED',
    });
    const { deps } = settlingEmailDeps(async () => {
      throw failure;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await handleNativeSignInRequest(
        jsonRequest(
          UTS_NATIVE_SIGNIN_TOKEN_PATH,
          tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
        ),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        deps
      );
      if (result === null) throw new Error('no native token handler');
      expect(result.status).toBe(400);
      expect(result.headers.get('Retry-After')).toBeNull();
      expect(await result.json()).toMatchObject({
        error: 'invalid_grant',
        error_description:
          'the sign-in was completed but its authorization code could not be issued; sign in again',
      });
      const events = errorSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as JsonBody);
      expect(events).toContainEqual({
        event: 'uts.oauth.store_failed',
        endpoint: 'native_sign_in',
        failure: 'retryable',
        sqlState: '08006',
        constraint: 'grant_codes_pkey',
        systemCode: 'ECONNREFUSED',
      });
      expect(errorSpy.mock.calls).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('logs the error class without the message for a non-store code issuance failure', async () => {
    const message = 'secret-credential-material';
    const { deps } = settlingEmailDeps(async () => {
      throw new Error(message);
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await handleNativeSignInRequest(
        jsonRequest(
          UTS_NATIVE_SIGNIN_TOKEN_PATH,
          tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
        ),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        deps
      );
      if (result === null) throw new Error('no native token handler');
      expect(result.status).toBe(400);
      expect(result.headers.get('Retry-After')).toBeNull();
      expect(await result.json()).toMatchObject({ error: 'invalid_grant' });
      const events = errorSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as JsonBody);
      expect(events).toContainEqual({
        event: 'uts.oauth.failed',
        endpoint: 'native_sign_in',
        error: 'Error',
      });
      expect(errorSpy.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain(message);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe('native email OTP fault injection', () => {
  it('returns invalid_code without Retry-After when the SSO policy stub answers 502 after OTP redemption, then recovers with a fresh OTP', async () => {
    const sso = faultInjectingSsoStub();
    sso.inject502();
    const codes = singleUseEmailCodes();
    const { deps, grants, provider } = emailOtpFaultDeps({
      sso: sso.sso,
      verifyEmailCode: codes.verifyEmailCode,
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = await handleNativeSignInRequest(
        jsonRequest(
          UTS_NATIVE_SIGNIN_TOKEN_PATH,
          tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
        ),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        deps
      );
      if (first === null) throw new Error('no native token handler');
      expect(first.status).toBe(400);
      expect(first.headers.get('Retry-After')).toBeNull();
      expect(await first.json()).toMatchObject({ error: 'invalid_code' });
      expect(provider.calls.filter(call => call.method === 'verifyEmailCode')).toHaveLength(1);
      expect(sso.calls).toHaveLength(1);
      expect(grants.calls).toHaveLength(0);
      const events = errorSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as JsonBody);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'uts.oauth.store_failed',
          endpoint: 'native_sign_in',
          failure: 'retryable',
          sqlState: '40001',
        })
      );

      // The consumed OTP stays unusable once the fault clears; a fresh OTP succeeds.
      sso.clear();
      const stale = await call(
        deps,
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
      );
      expect(stale).toMatchObject({ status: 400, body: { error: 'invalid_code' } });
      expect(sso.calls).toHaveLength(1);
      const fresh = await call(
        deps,
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({ method: 'email_otp', email: EMAIL, code: '654321' })
      );
      expect(fresh.status).toBe(200);
      expect(sso.calls).toHaveLength(2);
      expect(grants.calls.filter(call => call.method === 'issueCode')).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('returns invalid_code without Retry-After when resolvedAccount throws after OTP redemption', async () => {
    const sso = faultInjectingSsoStub();
    const codes = singleUseEmailCodes();
    const resolve = vi.fn(async () => {
      throw authorityUnavailable();
    });
    const { deps, grants, provider } = emailOtpFaultDeps({
      sso: sso.sso,
      verifyEmailCode: codes.verifyEmailCode,
      localSignInOwner: async () => undefined,
      resolve,
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await handleNativeSignInRequest(
        jsonRequest(
          UTS_NATIVE_SIGNIN_TOKEN_PATH,
          tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
        ),
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        deps
      );
      if (response === null) throw new Error('no native token handler');
      expect(response.status).toBe(400);
      expect(response.headers.get('Retry-After')).toBeNull();
      expect(await response.json()).toMatchObject({ error: 'invalid_code' });
      expect(resolve).toHaveBeenCalledTimes(1);
      expect(provider.calls.map(call => call.method)).toEqual([
        'verifyEmailCode',
        'localSignInOwner',
      ]);
      expect(grants.calls).toHaveLength(0);
      const events = errorSpy.mock.calls.map(([line]) => JSON.parse(String(line)) as JsonBody);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: 'uts.oauth.store_failed',
          endpoint: 'native_sign_in',
          failure: 'retryable',
          sqlState: '40001',
        })
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('keeps the retryable 503 with Retry-After when verifyEmailCode fails before OTP redemption', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => 'account-1',
      verifyEmailCode: async () => {
        throw storeFailure('retryable');
      },
      finishResolvedEmail: async () => {
        throw new Error('unexpected finish');
      },
    });
    const resolve = vi.fn(async () => ({ outcome: 'ready' as const, accountId: 'account-1' }));
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const deps = nativeDeps({
      grants,
      providerStore: provider.store,
      email: EMAIL_METHOD,
      methods: { resolve },
    });
    const response = await handleNativeSignInRequest(
      jsonRequest(
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
      ),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      deps
    );
    if (response === null) throw new Error('no native token handler');
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).not.toBeNull();
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(resolve).not.toHaveBeenCalled();
    expect(provider.calls.map(call => call.method)).toEqual(['verifyEmailCode']);
    expect(grants.calls).toHaveLength(0);
  });

  it.each([
    ['sso_required', 403, { outcome: 'sso_required', returnTo: '/signin/done' }],
    ['account_blocked', 403, { outcome: 'account_blocked', returnTo: '/signin/done' }],
    ['email_unverified', 403, { outcome: 'email_unverified', returnTo: '/signin/done' }],
    ['link_required', 400, { outcome: 'link_required', returnTo: '/signin/done' }],
  ] as const)(
    'keeps the terminal %s refusal from finishResolvedEmail after OTP redemption',
    async (error, status, settled) => {
      const sso = faultInjectingSsoStub();
      const codes = singleUseEmailCodes();
      const { deps, grants } = emailOtpFaultDeps({
        sso: sso.sso,
        verifyEmailCode: codes.verifyEmailCode,
        finishResolvedEmail: async () => settled,
      });
      const result = await call(
        deps,
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
      );
      expect(result).toMatchObject({ status, body: { error } });
      expect(grants.calls).toHaveLength(0);
    }
  );
});

/** A store that recognises the assertion this test generated and signs its account in. */
function signingInStore(passkey: {
  publicKey: Uint8Array;
  userHandle: Uint8Array;
}): Partial<SignInStore> {
  return {
    readAssertion: async () => ({
      outcome: 'ok',
      passkeyId: 'passkey-1',
      accountId: 'account-1',
      publicKey: passkey.publicKey,
      signCount: 0n,
      userHandle: passkey.userHandle,
      transports: [],
      backupEligible: true,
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
        backupEligible: true,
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

  it('names the Devices page when the account hits the grant cap', async () => {
    const assertion = await passkeyAssertion();
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'grant_limit' }) });
    const result = await call(
      nativeDeps({ grants, signIn: fakeSignIn(signingInStore(assertion)) }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'passkey', response: assertion.response })
    );
    expect(result).toMatchObject({
      status: 400,
      body: {
        error: 'grant_limit',
        error_description:
          'too many active sign-ins; sign out of a device at http://localhost:3000/account/sessions and try again in about 20 minutes',
      },
    });
  });

  it('accepts the registered Android origin only for the native flow', async () => {
    const androidOrigin = 'android:apk-key-hash:OYcNOQ5FiE-4sC2lDOSXm-xnss9fadmohHleZf24hec';
    const nativeConfig: UtsConfig = {
      ...config,
      relyingParty: { ...config.relyingParty, androidOrigins: [androidOrigin] },
    };
    const assertion = await passkeyAssertion({ origin: androidOrigin });
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const native = await call(
      nativeDeps({ grants, signIn: fakeSignIn(signingInStore(assertion)), config: nativeConfig }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'passkey', response: assertion.response })
    );
    expect(native.status).toBe(200);
    const browser = await call(
      nativeDeps({ grants, signIn: fakeSignIn(signingInStore(assertion)) }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'passkey', response: assertion.response })
    );
    expect(browser.status).toBe(400);
  });

  it('accepts the iOS platform origin only while the app host is the relying party', async () => {
    // In production `WEBAUTHN_RP_ID` is the app host and `WEBAUTHN_ORIGINS` the issuer host:
    // iOS reports the assertion's origin as `https://app.kilo.ai`, which no browser page runs on.
    const iosOrigin = 'https://app.kilo.ai';
    const iosConfig: UtsConfig = {
      ...config,
      relyingParty: { rpId: 'app.kilo.ai', origins: ['https://uts.kiloapps.io'] },
    };
    const assertion = await passkeyAssertion({ origin: iosOrigin, rpId: 'app.kilo.ai' });
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const native = await call(
      nativeDeps({ grants, signIn: fakeSignIn(signingInStore(assertion)), config: iosConfig }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'passkey', response: assertion.response })
    );
    expect(native.status).toBe(200);
    expect(native.body).toMatchObject({ iss: config.endpoints.issuer, expires_in: 60 });
    // A deployment whose issuer is the relying party never admits the app host.
    const wrongOrigin = await call(
      nativeDeps({ grants, signIn: fakeSignIn(signingInStore(assertion)) }),
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'passkey', response: assertion.response })
    );
    expect(wrongOrigin).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
  });
});

/** Records one native request's identity-store scope, release, and DB/external ordering. */
function trackStoreScope(deps: NativeSignInDeps) {
  const state = {
    held: false,
    scopeCalls: 0,
    releases: 0,
    events: [] as string[],
  };
  deps.withStoreScope = async work => {
    state.scopeCalls++;
    state.events.push('scope:start');
    try {
      return await work();
    } finally {
      state.events.push('scope:end');
    }
  };
  const release = () => {
    state.releases++;
    state.held = false;
    state.events.push('release');
  };
  deps.releaseStore = release;
  return {
    state,
    release,
    markDb(label: string) {
      state.held = true;
      state.events.push(`db:${label}`);
    },
    heldDuring(label: string) {
      state.events.push(`external:${label}:held=${state.held}`);
      return state.held;
    },
  };
}

describe('native sign-in identity-store connection scope', () => {
  it('wraps email start once and releases before the decode and mail delivery', async () => {
    const store = keyStore();
    let target: string | null = null;
    // eslint-disable-next-line prefer-const -- assigned after the attestation callbacks close over it
    let tracker: ReturnType<typeof trackStoreScope> | undefined;
    let heldDuringDecode: boolean | undefined;
    let heldDuringMail: boolean | undefined;
    const service = await verifiedAttestation(
      store.access,
      async () => {
        if (target === null) throw new Error('no challenge target');
        heldDuringDecode = tracker?.heldDuring('decode');
        return {
          status: 'decoded',
          verdict: {
            ...playVerdict({
              requestHash: target,
              packageName: PACKAGE,
              certificateDigest: Buffer.from(DIGEST).toString('base64url'),
            }),
            requestDetails: {
              requestPackageName: PACKAGE,
              requestHash: target,
              timestampMillis: Date.now(),
            },
          },
        };
      },
      () => tracker?.release()
    );
    const { deps } = emailStartDeps({
      attestation: service.attestation,
      mailer: async () => {
        heldDuringMail = tracker?.heldDuring('mail');
        return 'sent';
      },
    });
    const challenge = await issueEmailChallenge(deps);
    target = (await emailProofTarget(challenge.challenge)).requestHash;
    tracker = trackStoreScope(deps);
    const originalSignIn = deps.signIn;
    deps.signIn = work => {
      tracker?.markDb('signIn');
      return originalSignIn(work);
    };
    const originalProvider = deps.methods.store;
    deps.methods.store = work => {
      tracker?.markDb('provider');
      return originalProvider(work);
    };
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(challenge, {
        type: 'play_integrity',
        proof: playIntegrityToken(),
      })
    );
    expect(result.status).toBe(200);
    expect(tracker.state.scopeCalls).toBe(1);
    expect(tracker.state.releases).toBe(2);
    expect(heldDuringDecode).toBe(false);
    expect(heldDuringMail).toBe(false);
    const events = tracker.state.events;
    expect(events[0]).toBe('scope:start');
    expect(events.at(-1)).toBe('scope:end');
    expect(events.indexOf('release')).toBeLessThan(events.indexOf('external:decode:held=false'));
    expect(events.lastIndexOf('release')).toBeLessThan(events.indexOf('external:mail:held=false'));
  });

  it('keeps one connection through an App Attest email start until mail delivery', async () => {
    const store = keyStore();
    // eslint-disable-next-line prefer-const -- assigned after the attestation callbacks close over it
    let tracker: ReturnType<typeof trackStoreScope> | undefined;
    const access: AttestationAccess = work => {
      tracker?.markDb('attestation');
      return store.access(work);
    };
    const service = await verifiedAttestation(access, unexpectedDecode, () => tracker?.release());
    let heldDuringMail: boolean | undefined;
    const { deps } = emailStartDeps({
      attestation: service.attestation,
      mailer: async () => {
        heldDuringMail = tracker?.heldDuring('mail');
        return 'sent';
      },
    });
    const challenge = await issueEmailChallenge(deps);
    const device = await standInAppAttestDevice(service.ca, APP_ID);
    const { clientDataHash } = await emailProofTarget(challenge.challenge);
    tracker = trackStoreScope(deps);
    const originalSignIn = deps.signIn;
    deps.signIn = work => {
      tracker?.markDb('signIn');
      return originalSignIn(work);
    };
    const originalProvider = deps.methods.store;
    deps.methods.store = work => {
      tracker?.markDb('provider');
      return originalProvider(work);
    };
    const result = await call(
      deps,
      UTS_NATIVE_EMAIL_START_PATH,
      emailStartBody(challenge, {
        type: 'app_attest_key',
        proof: await device.attest(clientDataHash),
        key_id: device.keyId,
      })
    );
    expect(result.status).toBe(200);
    expect(tracker.state.scopeCalls).toBe(1);
    expect(tracker.state.releases).toBe(1);
    expect(heldDuringMail).toBe(false);
    const events = tracker.state.events;
    expect(events[0]).toBe('scope:start');
    expect(events.at(-1)).toBe('scope:end');
    const releaseAt = events.indexOf('release');
    expect(releaseAt).toBeGreaterThan(events.indexOf('db:attestation'));
    expect(releaseAt).toBeGreaterThan(events.indexOf('db:provider'));
    expect(releaseAt).toBeLessThan(events.indexOf('external:mail:held=false'));
  });

  it('releases before Web account resolution in native token and reacquires for settlement', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => undefined,
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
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
          authTime: new Date(),
          amr: ['email_code'] as const,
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
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    // eslint-disable-next-line prefer-const -- assigned after the resolve callback closes over it
    let tracker: ReturnType<typeof trackStoreScope> | undefined;
    let heldDuringResolve: boolean | undefined;
    const resolve = vi.fn(async () => {
      heldDuringResolve = tracker?.heldDuring('resolve');
      return { outcome: 'ready' as const, accountId: 'account-1' };
    });
    const deps = nativeDeps({
      grants,
      signIn,
      providerStore: provider.store,
      email: EMAIL_METHOD,
      methods: { resolve },
    });
    tracker = trackStoreScope(deps);
    const originalProvider = deps.methods.store;
    deps.methods.store = work => {
      tracker?.markDb('provider');
      return originalProvider(work);
    };
    const originalGrants = deps.grants;
    deps.grants = work => {
      tracker?.markDb('grants');
      return originalGrants(work);
    };
    const result = await call(
      deps,
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(result.status).toBe(200);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(heldDuringResolve).toBe(false);
    expect(tracker.state.scopeCalls).toBe(1);
    expect(tracker.state.releases).toBe(1);
    const events = tracker.state.events;
    expect(events[0]).toBe('scope:start');
    expect(events.at(-1)).toBe('scope:end');
    expect(events.indexOf('release')).toBeLessThan(events.indexOf('external:resolve:held=false'));
    expect(events.indexOf('external:resolve:held=false')).toBeLessThan(
      events.lastIndexOf('db:provider')
    );
  });

  it('reuses one scoped connection across sequential token DB calls without external lookups', async () => {
    const provider = fakeProviderStore({
      localSignInOwner: async () => 'account-1',
      verifyEmailCode: async () => ({
        outcome: 'redeemed_email',
        turnstilePassed: false,
        bound: true,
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
          authTime: new Date(),
          amr: ['email_code'] as const,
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
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const deps = nativeDeps({
      grants,
      signIn,
      providerStore: provider.store,
      email: EMAIL_METHOD,
    });
    const tracker = trackStoreScope(deps);
    const originalProvider = deps.methods.store;
    deps.methods.store = work => {
      tracker.markDb('provider');
      return originalProvider(work);
    };
    const result = await call(
      deps,
      UTS_NATIVE_SIGNIN_TOKEN_PATH,
      tokenBody({ method: 'email_otp', email: EMAIL, code: '123456' })
    );
    expect(result.status).toBe(200);
    expect(tracker.state.scopeCalls).toBe(1);
    expect(tracker.state.releases).toBe(0);
    expect(
      tracker.state.events.filter(event => event === 'db:provider').length
    ).toBeGreaterThanOrEqual(3);
    expect(tracker.state.events[0]).toBe('scope:start');
    expect(tracker.state.events.at(-1)).toBe('scope:end');
  });

  it('releases before the provider JWKS fetch in native Apple/Google sign-in', async () => {
    const googleSettings = readSignInConfig(
      signInInput({
        SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
        SIGNIN_GOOGLE_CLIENT_SECRET: 'google-secret',
      }),
      config
    );
    const provider = fakeProviderStore({
      readFlow: async () => ({}) as never,
    });
    const deps = nativeDeps({
      settings: googleSettings,
      providerStore: provider.store,
    });
    // eslint-disable-next-line prefer-const -- assigned after the provider store wrapper closes over it
    let tracker: ReturnType<typeof trackStoreScope> | undefined;
    let heldDuringFetch: boolean | undefined;
    let fetches = 0;
    deps.methods.store = (work => {
      tracker?.markDb('provider');
      return provider.store(work);
    }) as SignInMethods['store'];
    tracker = trackStoreScope(deps);
    const now = Math.floor(Date.now() / 1000);
    const idToken = `${Buffer.from(
      JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })
    ).toString('base64url')}.${Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        sub: 'user-1',
        aud: 'google-client',
        iat: now,
        exp: now + 300,
      })
    ).toString('base64url')}.sig`;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetches++;
      heldDuringFetch = tracker?.heldDuring('jwks');
      throw new Error('network down');
    }) as typeof fetch;
    try {
      const result = await call(
        deps,
        UTS_NATIVE_SIGNIN_TOKEN_PATH,
        tokenBody({
          method: 'google',
          id_token: idToken,
          challenge_id: 'A'.repeat(43),
          challenge: 'B'.repeat(43),
        })
      );
      expect(result.status).toBeGreaterThanOrEqual(400);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(fetches).toBeGreaterThan(0);
    expect(heldDuringFetch).toBe(false);
    expect(tracker.state.scopeCalls).toBe(1);
    expect(tracker.state.releases).toBe(1);
    expect(tracker.state.events[0]).toBe('scope:start');
    expect(tracker.state.events.at(-1)).toBe('scope:end');
  });
});

describe('native sign-in in-flight lease recovery', () => {
  const STORED_EMAIL = {
    outcome: 'stored' as const,
    id: '11111111-1111-4111-8111-111111111111',
    withCode: true,
    expiresAt: new Date('2030-01-01T00:00:00Z'),
  };

  function emailInFlightDeps(options: {
    consumeEmailChallenge: SignInStore['consumeEmailChallenge'];
    startEmail: ProviderSignInStore['startEmail'];
    mailer?: SignInMailer;
  }) {
    const signIn = fakeSignIn({
      consumeEmailChallenge: options.consumeEmailChallenge,
      countEmailNetworkStart: async () => ({ allowed: true }),
      countEmailStartAttestationAttempt: async () => ({ allowed: true }),
    });
    const provider = fakeProviderStore({ startEmail: options.startEmail });
    const deps = nativeDeps({
      signIn,
      providerStore: provider.store,
      email: {
        status: 'on',
        hashKey: new Uint8Array(32),
        delivery: { kind: 'recording', mailer: options.mailer ?? (async () => 'sent') },
      },
      attestation: { kind: 'unattested_development', store: exemptOnlyStore },
    });
    return { deps, signIn, provider };
  }

  function emailInFlightBody(challengeId: string) {
    return {
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
      challenge_id: challengeId,
      challenge: 'B'.repeat(43),
    };
  }

  function googleInFlightBody(challengeId: string) {
    return tokenBody({
      method: 'google',
      id_token: 'not.a.token',
      challenge_id: challengeId,
      challenge: 'C'.repeat(43),
    });
  }

  it('releases an email start lease on abort and returns invalid_grant for the consumed challenge', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let consumeCalls = 0;
    let mails = 0;
    const { deps, provider } = emailInFlightDeps({
      consumeEmailChallenge: async () => {
        consumeCalls += 1;
        return consumeCalls === 1;
      },
      startEmail: async () => {
        started.resolve();
        await gate.promise;
        return STORED_EMAIL;
      },
      mailer: async () => {
        mails += 1;
        return 'sent';
      },
    });
    const body = emailInFlightBody('Q'.repeat(43));
    const controller = new AbortController();
    const first = callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body, controller.signal);
    await started.promise;

    const duplicate = await callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body);
    expect(duplicate.status).toBe(503);
    expect(duplicate.body).toMatchObject({ error: 'temporarily_unavailable' });
    expect(duplicate.headers.get('Retry-After')).not.toBeNull();

    controller.abort();
    const retry = await callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body);
    expect(retry).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(consumeCalls).toBe(2);

    gate.resolve();
    const firstResult = await first;
    expect(firstResult).toMatchObject({
      status: 503,
      body: { error: 'temporarily_unavailable' },
    });
    expect(provider.calls.filter(entry => entry.method === 'startEmail')).toHaveLength(1);
    expect(mails).toBe(0);
  });

  it('reclaims a silently canceled email start lease after its TTL', async () => {
    const base = Date.now();
    let now = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let consumeCalls = 0;
      const { deps } = emailInFlightDeps({
        consumeEmailChallenge: async () => {
          consumeCalls += 1;
          return consumeCalls === 1;
        },
        startEmail: async () => {
          started.resolve();
          await gate.promise;
          return STORED_EMAIL;
        },
      });
      const body = emailInFlightBody('R'.repeat(43));
      const first = callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body);
      await started.promise;

      now = base + NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS - 1;
      const held = await callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body);
      expect(held.status).toBe(503);
      expect(consumeCalls).toBe(1);

      now = base + NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS;
      const reclaimed = await callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body);
      expect(reclaimed).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      expect(consumeCalls).toBe(2);

      gate.resolve();
      expect((await first).status).toBe(200);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps a newer email start lease when a stale request releases late', async () => {
    const base = Date.now();
    let now = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const firstStarted = Promise.withResolvers<void>();
      const firstGate = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      const secondGate = Promise.withResolvers<void>();
      let startCalls = 0;
      let consumeCalls = 0;
      const { deps } = emailInFlightDeps({
        consumeEmailChallenge: async () => {
          consumeCalls += 1;
          return true;
        },
        startEmail: async () => {
          const index = startCalls++;
          if (index === 0) {
            firstStarted.resolve();
            await firstGate.promise;
          } else if (index === 1) {
            secondStarted.resolve();
            await secondGate.promise;
          }
          return STORED_EMAIL;
        },
      });
      const body = emailInFlightBody('S'.repeat(43));
      const first = callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body);
      await firstStarted.promise;

      now = base + NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS;
      const second = callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body);
      await secondStarted.promise;

      now = base + NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS + 10;
      firstGate.resolve();
      expect((await first).status).toBe(200);

      const third = await callWithSignal(deps, UTS_NATIVE_EMAIL_START_PATH, body);
      expect(third.status).toBe(503);
      expect(third.body).toMatchObject({ error: 'temporarily_unavailable' });
      expect(consumeCalls).toBe(2);
      expect(startCalls).toBe(2);

      secondGate.resolve();
      expect((await second).status).toBe(200);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('releases a settling challenge lease on abort and stops after the flow read', async () => {
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let readCalls = 0;
    const provider = fakeProviderStore({
      readFlow: async () => {
        const index = readCalls++;
        if (index === 0) {
          started.resolve();
          await gate.promise;
        }
        return null;
      },
    });
    const deps = nativeDeps({ providerStore: provider.store });
    const body = googleInFlightBody('T'.repeat(43));
    const controller = new AbortController();
    const first = callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body, controller.signal);
    await started.promise;

    const duplicate = await callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
    expect(duplicate).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(readCalls).toBe(1);

    controller.abort();
    const replay = await callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
    expect(replay).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(readCalls).toBe(2);

    gate.resolve();
    expect(await first).toMatchObject({
      status: 503,
      body: { error: 'temporarily_unavailable' },
    });
  });

  it('reclaims a silently canceled settling challenge lease after its TTL', async () => {
    const base = Date.now();
    let now = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const started = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let readCalls = 0;
      const provider = fakeProviderStore({
        readFlow: async () => {
          const index = readCalls++;
          if (index === 0) {
            started.resolve();
            await gate.promise;
          }
          return null;
        },
      });
      const deps = nativeDeps({ providerStore: provider.store });
      const body = googleInFlightBody('U'.repeat(43));
      const first = callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
      await started.promise;

      now = base + NATIVE_SETTLING_CHALLENGE_LEASE_MS - 1;
      const held = await callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
      expect(held).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      expect(readCalls).toBe(1);

      now = base + NATIVE_SETTLING_CHALLENGE_LEASE_MS;
      const reclaimed = await callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
      expect(reclaimed).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      expect(readCalls).toBe(2);

      gate.resolve();
      expect(await first).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps a newer settling challenge lease when a stale request releases late', async () => {
    const base = Date.now();
    let now = base;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const firstStarted = Promise.withResolvers<void>();
      const firstGate = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      const secondGate = Promise.withResolvers<void>();
      let readCalls = 0;
      const provider = fakeProviderStore({
        readFlow: async () => {
          const index = readCalls++;
          if (index === 0) {
            firstStarted.resolve();
            await firstGate.promise;
          } else if (index === 1) {
            secondStarted.resolve();
            await secondGate.promise;
          }
          return null;
        },
      });
      const deps = nativeDeps({ providerStore: provider.store });
      const body = googleInFlightBody('V'.repeat(43));
      const first = callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
      await firstStarted.promise;

      now = base + NATIVE_SETTLING_CHALLENGE_LEASE_MS;
      const second = callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
      await secondStarted.promise;

      now = base + NATIVE_SETTLING_CHALLENGE_LEASE_MS + 10;
      firstGate.resolve();
      expect(await first).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });

      const third = await callWithSignal(deps, UTS_NATIVE_SIGNIN_TOKEN_PATH, body);
      expect(third).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
      expect(readCalls).toBe(2);

      secondGate.resolve();
      expect(await second).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds native in-flight leases within handler deadlines and challenge lifetimes', () => {
    expect(NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS).toBe(
      SHARED_OPERATION_DEADLINE_MS +
        2 * CONNECT_DEADLINE_MS +
        (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) +
        PROVIDER_TIMEOUT_MS
    );
    expect(NATIVE_SETTLING_CHALLENGE_LEASE_MS).toBe(
      3 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS) +
        PROVIDER_TIMEOUT_MS +
        AUTHORITY_CALL_DEADLINE_MS
    );
    expect(NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS).toBe(70_000);
    expect(NATIVE_SETTLING_CHALLENGE_LEASE_MS).toBe(88_000);
    expect(NATIVE_EMAIL_START_IN_FLIGHT_LEASE_MS).toBeLessThan(
      UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS * 1000
    );
    expect(NATIVE_SETTLING_CHALLENGE_LEASE_MS).toBeLessThan(
      UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS * 1000
    );
  });
});
