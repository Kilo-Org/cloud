import { createExecutionContext } from 'cloudflare:test';
import {
  BrowserSessionEndAllSchema,
  BrowserSessionEndSchema,
  BrowserSessionGrantSchema,
  BrowserSessionMethodAddSchema,
  BrowserSessionReadSchema,
  BrowserSessionTicketSchema,
  BrowserSessionTokenSchema,
  ClearCredentialRecoveryAnswerSchema,
  DeviceListSchema,
  DeviceRevokeSchema,
  INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_WEB_RECOVERY_REQUEST_TYP,
  RevokeKidAnswerSchema,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD_APPROVE_SCOPE,
  STS_SECRET_CRUD_SCOPE,
  UTS_BROWSER_READ_PROXY_MINT_PARAM,
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  UTS_BROWSER_RECOVERY_CLEAR_PARAM,
  UTS_BROWSER_RECOVERY_GRANT_TYPE,
  UTS_BROWSER_SECRET_CRUD_WRITE_PARAM,
  UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UTS_RECOVERY_CLEAR_PATH,
  UTS_RECOVERY_CLEAR_SCOPE,
  UTS_STAFF_AUTHORIZATION_HEADER,
  UTS_WORKFLOW_GRANTS_PATH,
  audienceOfScope,
  resourceOriginOf,
  type UtsScopeEntry,
  PERSONAL_RUNTIME_CONTROL_SCOPES,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import {
  type JWTPayload,
  SignJWT,
  calculateJwkThumbprint,
  decodeJwt,
  exportJWK,
  generateKeyPair,
} from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { checkAccountBearer, type AccessTokenKeys } from '../../src/account/bearer';
import { browserRecoveryCodeChallenge, webClientKeys } from '../../src/bff/client-auth';
import type { WebClientDeps } from '../../src/bff/deps';
import type { WebSession, WebSessionAccess, WebSessionStore } from '../../src/bff/store';
import { developmentServiceTokens } from '../../src/dev';
import { getSignerStub } from '../../src/dos/stubs';
import type { UtsConfig } from '../../src/env';
import { handleRevokeKid } from '../../src/keys/revoke-kid';
import { handleClearCredentialRecovery } from '../../src/recovery/clear';
import type { PendingAuthorization } from '../../src/oauth/authorize';
import { clientAttesters } from '../../src/attest/client-attestation';
import { authorizationServerMetadata } from '../../src/metadata/authorization-server';
import { handleRequest } from '../../src/http';
import { deployedStsCallers } from '../../src/sts-callers';
import { handleOAuthRequest, oauthService } from '../../src/oauth/routes';
import { s256Challenge } from '../../src/oauth/pkce';
import { signInHandoff } from '../../src/signin/handoff';
import { openLinkHandoff } from '../../src/signin/link-handoff';
import { signupJa4HashOfReturn } from '../../src/signin/signup/ja4';
import {
  browserSessionHandleOfExchange,
  randomCredential,
  sha256,
} from '../../src/token/credentials';
import { CALLS_PER_MINUTE_PER_HANDLE, browserSessionWindows } from '../../src/bff/limits';
import {
  errorOf,
  fakeGrants,
  formRequest,
  oauthDeps,
  recordingPublisher,
  testScopes,
} from './oauth-support';
import { fakeSignIn } from './signin-support';
import { claims as sampleClaims, fixtureRpcAuth, keySet, resetSigner } from './support';
import { config, env } from './test-env';

/**
 * The web BFF `kilo-web` at the token endpoint and the browser-session API: client assertions,
 * the code exchange and its retry, and `read`, `token`, `end`, `end-all` and `devices/revoke`,
 * against a recording browser-session store and the real signer objects.
 */

const ISSUER = config.endpoints.issuer;
const TOKEN_URL = `${ISSUER}/token`;
const SESSION_ID = '4f1c3a52-8f0e-4d7e-9c4b-2a1e6b5d7c90';
const SUBJECT = 'app-user-42';
const REDIRECT = 'http://localhost:3000/api/auth/uts/callback';

async function webKey(alg: 'EdDSA' | 'ES384' | 'ES256') {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const exported = await exportJWK(publicKey);
  const thumbprint = await calculateJwkThumbprint(exported);
  const kid = `kilo-web-${thumbprint}`;
  const jwk = { ...exported, alg, use: 'sig', kid };
  return { privateKey, kid, jwks: JSON.stringify({ keys: [jwk] }), jwk, thumbprint };
}

const KEY = await webKey('EdDSA');
const OTHER_KEY = await webKey('EdDSA');
const EC_KEY = await webKey('ES384');
const ROTATING_JWKS = JSON.stringify({ keys: [KEY.jwk, EC_KEY.jwk] });

async function signed(
  key: typeof KEY,
  claims: JWTPayload,
  header: { typ?: string; kid?: string } = {}
): Promise<string> {
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: key.jwk.alg, kid: header.kid ?? key.kid, ...header })
    .sign(key.privateKey);
}

const now = () => Math.floor(Date.now() / 1000);

/** A client assertion for `audience`; `claims` override the defaults. */
async function clientAssertion(
  audience = ISSUER,
  claims: JWTPayload = {},
  key = KEY,
  header: { typ?: string; kid?: string } = { typ: 'client-authentication+jwt' }
) {
  return await signed(
    key,
    {
      iss: 'kilo-web',
      sub: 'kilo-web',
      aud: audience,
      iat: now(),
      exp: now() + 120,
      jti: `jti-${crypto.randomUUID()}`,
      ...claims,
    },
    header
  );
}

async function assertionFields(audience = ISSUER, claims: JWTPayload = {}, key = KEY) {
  return {
    client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
    client_assertion: await clientAssertion(audience, claims, key),
  };
}

async function recoveryRequest(
  key: typeof KEY,
  { state, verifier, freshAfter }: { state: string; verifier: string; freshAfter: number },
  header: { typ?: string; kid?: string } = { typ: KILO_WEB_RECOVERY_REQUEST_TYP }
) {
  const issuedAt = Math.floor(freshAfter / 1000);
  return await signed(
    key,
    {
      iss: 'kilo-web',
      sub: 'kilo-web',
      aud: `${ISSUER}/authorize`,
      iat: issuedAt,
      exp: issuedAt + UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
      state,
      fresh_after: freshAfter,
      code_challenge: await s256Challenge(verifier),
    },
    header
  );
}

function session(overrides: Partial<WebSession> = {}): WebSession {
  const base = Date.now();
  return {
    sessionId: SESSION_ID,
    subject: SUBJECT,
    authTime: new Date(base - 3_600_000),
    amr: ['oauth'],
    sso: null,
    issuedAt: new Date(base - 60_000),
    idleExpiresAt: new Date(base + 14 * 86_400_000),
    expiresAt: new Date(base + 30 * 86_400_000),
    ...overrides,
  };
}

const minted = (scopes: string[], sessionOverrides: Partial<WebSession> = {}) => {
  const value = session(sessionOverrides);
  return {
    session: value,
    mintTime: new Date(),
    subjectId: value.subject,
    orgId: null,
    orgRole: null,
    authTime: value.authTime,
    amr: value.amr,
    tokenIds: scopes.map(() => crypto.randomUUID()),
    scopes,
  };
};

type Call = { method: keyof WebSessionStore; input: unknown };
type FakeSessions = { calls: Call[]; access: WebSessionAccess };

/** A browser-session store that answers with `implementation` and records every call. */
function fakeSessions(implementation: Partial<WebSessionStore> = {}): FakeSessions {
  const calls: Call[] = [];
  const recorded =
    <Input, Output>(
      method: keyof WebSessionStore,
      run: ((input: Input) => Promise<Output>) | undefined
    ) =>
    async (input: Input): Promise<Output> => {
      calls.push({ method, input });
      if (run === undefined) throw new Error(`unexpected ${method} call`);
      return await run(input);
    };
  const store: WebSessionStore = {
    exchangeCode: recorded('exchangeCode', implementation.exchangeCode),
    read: recorded('read', implementation.read),
    issueTicket: recorded('issueTicket', implementation.issueTicket),
    openMethodAdd: recorded('openMethodAdd', implementation.openMethodAdd),
    prepareMint: recorded('prepareMint', implementation.prepareMint),
    mint: recorded('mint', implementation.mint),
    end: recorded('end', implementation.end),
    endAll: recorded('endAll', implementation.endAll),
    revokeDevice: recorded('revokeDevice', implementation.revokeDevice),
    listDevices: recorded('listDevices', implementation.listDevices),
  };
  return { calls, access: work => work(store) };
}

function webDeps(sessions: FakeSessions, overrides: Partial<WebClientDeps> = {}): WebClientDeps {
  const { sign, scopes } = oauthDeps(fakeGrants().access);
  return {
    config,
    keys: () => webClientKeys({ KILO_WEB_CLIENT_JWKS: KEY.jwks }),
    sessions: sessions.access,
    sign,
    scopes,
    publish: recordingPublisher().publish,
    windows: new Map(),
    now: Date.now,
    ...overrides,
  };
}

async function call(request: Request, web: WebClientDeps): Promise<Response> {
  const response = await handleOAuthRequest(
    request,
    new URL(request.url).pathname,
    oauthDeps(fakeGrants().access, { web })
  );
  if (response === null) throw new Error('the path is not served');
  return response;
}

describe('kilo-web client authentication', () => {
  const code = randomCredential();
  const verifier = randomCredential();
  const exchangeFields = {
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT,
    code_verifier: verifier,
  };

  it('requires both signed recovery proofs and passes the bound challenge and exact freshness to SQL', async () => {
    const state = randomCredential();
    const freshAfter = Date.now() - 100;
    const issuedAt = Math.floor(freshAfter / 1000);
    const request = await signed(
      KEY,
      {
        iss: 'kilo-web',
        sub: 'kilo-web',
        aud: `${ISSUER}/authorize`,
        iat: issuedAt,
        exp: issuedAt + UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
        state,
        fresh_after: freshAfter,
        code_challenge: await s256Challenge(verifier),
      },
      { typ: KILO_WEB_RECOVERY_REQUEST_TYP }
    );
    const sessions = fakeSessions({ exchangeCode: async () => ({ outcome: 'invalid_grant' }) });
    const web = webDeps(sessions);
    const recovery = { state, subject: SUBJECT };
    const recoveryFields = { ...exchangeFields, grant_type: UTS_BROWSER_RECOVERY_GRANT_TYPE };
    const missing = await call(
      formRequest('/token', {
        ...recoveryFields,
        ...(await assertionFields(ISSUER, { recovery })),
      }),
      web
    );
    const unbound = await call(
      formRequest('/token', {
        ...recoveryFields,
        recovery_request: request,
        ...(await assertionFields(ISSUER)),
      }),
      web
    );
    const wrongState = await call(
      formRequest('/token', {
        ...recoveryFields,
        recovery_request: request,
        ...(await assertionFields(ISSUER, {
          recovery: { ...recovery, state: randomCredential() },
        })),
      }),
      web
    );
    const wrongVerifier = await call(
      formRequest('/token', {
        ...recoveryFields,
        code_verifier: randomCredential(),
        recovery_request: request,
        ...(await assertionFields(ISSUER, { recovery })),
      }),
      web
    );
    const wrongGrant = await call(
      formRequest('/token', {
        ...exchangeFields,
        recovery_request: request,
        ...(await assertionFields(ISSUER, { recovery })),
      }),
      web
    );
    for (const refused of [missing, unbound, wrongState, wrongVerifier, wrongGrant]) {
      expect(await errorOf(refused)).toBe('invalid_grant');
    }
    expect(sessions.calls).toEqual([]);

    await call(
      formRequest('/token', {
        ...recoveryFields,
        recovery_request: request,
        ...(await assertionFields(ISSUER, { recovery })),
      }),
      web
    );
    expect(sessions.calls).toEqual([
      {
        method: 'exchangeCode',
        input: expect.objectContaining({
          codeChallenge: await browserRecoveryCodeChallenge(request),
          recovery: { subject: SUBJECT, freshAfter: new Date(freshAfter) },
        }),
      },
    ]);
  });

  it('accepts EdDSA and ES384 recovery requests across rotation and mixed-algorithm assertion pairs', async () => {
    const state = randomCredential();
    const verifier = randomCredential();
    const freshAfter = Date.now() - 100;
    const recovery = { state, subject: SUBJECT };
    const sessions = fakeSessions({
      exchangeCode: async () => ({ outcome: 'invalid_grant' }),
    });
    const web = webDeps(sessions, {
      keys: () => webClientKeys({ KILO_WEB_CLIENT_JWKS: ROTATING_JWKS }),
    });
    const pairs = [
      [KEY, KEY],
      [KEY, EC_KEY],
      [EC_KEY, KEY],
      [EC_KEY, EC_KEY],
    ] as const;
    let index = 0;
    for (const [requestKey, assertionKey] of pairs) {
      const request = await recoveryRequest(requestKey, { state, verifier, freshAfter });
      const response = await call(
        formRequest('/token', {
          grant_type: UTS_BROWSER_RECOVERY_GRANT_TYPE,
          code: randomCredential(),
          redirect_uri: REDIRECT,
          code_verifier: verifier,
          recovery_request: request,
          ...(await assertionFields(ISSUER, { recovery }, assertionKey)),
        }),
        web
      );
      expect(await errorOf(response)).toBe('invalid_grant');
      expect(sessions.calls).toHaveLength(++index);
      expect(sessions.calls[index - 1]).toEqual({
        method: 'exchangeCode',
        input: expect.objectContaining({
          codeChallenge: await browserRecoveryCodeChallenge(request),
          recovery: { subject: SUBJECT, freshAfter: new Date(freshAfter) },
        }),
      });
    }
  });

  it('refuses cross-algorithm recovery request kids, tampered ES384 signatures, and wrong typ before any statement', async () => {
    const state = randomCredential();
    const verifier = randomCredential();
    const freshAfter = Date.now() - 100;
    const recovery = { state, subject: SUBJECT };
    const sessions = fakeSessions();
    const web = webDeps(sessions, {
      keys: () => webClientKeys({ KILO_WEB_CLIENT_JWKS: ROTATING_JWKS }),
    });
    const valid = await recoveryRequest(EC_KEY, { state, verifier, freshAfter });
    const invalid = [
      await recoveryRequest(
        EC_KEY,
        { state, verifier, freshAfter },
        { typ: KILO_WEB_RECOVERY_REQUEST_TYP, kid: KEY.kid }
      ),
      await recoveryRequest(
        KEY,
        { state, verifier, freshAfter },
        { typ: KILO_WEB_RECOVERY_REQUEST_TYP, kid: EC_KEY.kid }
      ),
      valid.slice(0, -1) + (valid.endsWith('A') ? 'B' : 'A'),
      await recoveryRequest(
        EC_KEY,
        { state, verifier, freshAfter },
        { typ: 'client-authentication+jwt' }
      ),
      await recoveryRequest(KEY, { state, verifier, freshAfter }, { typ: 'JWT' }),
    ];
    for (const request of invalid) {
      const response = await call(
        formRequest('/token', {
          grant_type: UTS_BROWSER_RECOVERY_GRANT_TYPE,
          code: randomCredential(),
          redirect_uri: REDIRECT,
          code_verifier: verifier,
          recovery_request: request,
          ...(await assertionFields(ISSUER, { recovery })),
        }),
        web
      );
      expect(await errorOf(response)).toBe('invalid_grant');
    }
    expect(sessions.calls).toEqual([]);
  });

  it('rejects an invalid rotation key even alongside a valid legacy key', async () => {
    const p256 = await webKey('ES256');
    const invalidPoint = { ...EC_KEY.jwk, x: 'A'.repeat(64), y: 'A'.repeat(64) };
    for (const jwk of [
      p256.jwk,
      { ...p256.jwk, alg: 'ES384' },
      { ...EC_KEY.jwk, alg: 'EdDSA' },
      { ...OTHER_KEY.jwk, alg: 'ES384' },
      { ...EC_KEY.jwk, d: (await exportJWK(EC_KEY.privateKey)).d },
      { ...OTHER_KEY.jwk, d: (await exportJWK(OTHER_KEY.privateKey)).d },
      { ...EC_KEY.jwk, x: 'A'.repeat(63) },
      { ...EC_KEY.jwk, y: `${'A'.repeat(63)}=` },
      { ...invalidPoint, kid: `kilo-web-${await calculateJwkThumbprint(invalidPoint)}` },
    ]) {
      const keys = await webClientKeys({
        KILO_WEB_CLIENT_JWKS: JSON.stringify({ keys: [KEY.jwk, jwk] }),
      });
      expect(keys.status).toBe('misconfigured');
    }
  });

  it('refuses cross-algorithm kids and tampered ES384 signatures before any statement', async () => {
    const sessions = fakeSessions();
    const web = webDeps(sessions, {
      keys: () => webClientKeys({ KILO_WEB_CLIENT_JWKS: ROTATING_JWKS }),
    });
    const typ = 'client-authentication+jwt';
    const valid = await clientAssertion(ISSUER, {}, EC_KEY);
    for (const assertion of [
      await clientAssertion(ISSUER, {}, EC_KEY, { typ, kid: KEY.kid }),
      await clientAssertion(ISSUER, {}, KEY, { typ, kid: EC_KEY.kid }),
      valid.slice(0, -1) + (valid.endsWith('A') ? 'B' : 'A'),
    ]) {
      const response = await call(
        formRequest('/token', {
          ...exchangeFields,
          client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
          client_assertion: assertion,
        }),
        web
      );
      expect(await errorOf(response)).toBe('invalid_client');
    }
    expect(sessions.calls).toEqual([]);
  });

  it('answers 503 with Retry-After while the key set is unset or invalid, before any statement', async () => {
    const sessions = fakeSessions();
    for (const jwks of [undefined, '{"keys":[]}', OTHER_KEY.jwks.replace(OTHER_KEY.kid, KEY.kid)]) {
      const web = webDeps(sessions, { keys: () => webClientKeys({ KILO_WEB_CLIENT_JWKS: jwks }) });
      const token = await call(
        formRequest('/token', { ...exchangeFields, ...(await assertionFields(ISSUER)) }),
        web
      );
      expect(token.status).toBe(503);
      expect(token.headers.get('Retry-After')).toBe('60');
      const read = await call(
        formRequest('/account/browser-sessions/read', {
          ...(await assertionFields(ISSUER)),
          session_handle: randomCredential(),
        }),
        web
      );
      expect(read.status).toBe(503);
    }
    expect(sessions.calls).toEqual([]);
  });

  it.each([
    [
      'the token endpoint URL audience (RFC 10070 Contract)',
      { aud: TOKEN_URL },
      { typ: 'client-authentication+jwt' },
    ],
    [
      'another endpoint audience',
      { aud: `${ISSUER}/account/browser-sessions/read` },
      { typ: 'client-authentication+jwt' },
    ],
    [
      'a multi-element audience list',
      { aud: [ISSUER, 'https://other.example/token'] },
      { typ: 'client-authentication+jwt' },
    ],
    [
      'the issuer with a trailing slash',
      { aud: `${ISSUER}/` },
      { typ: 'client-authentication+jwt' },
    ],
    [
      'the issuer and endpoint URL together',
      { aud: [ISSUER, TOKEN_URL] },
      { typ: 'client-authentication+jwt' },
    ],
    ['a foreign origin', { aud: 'https://other.example' }, { typ: 'client-authentication+jwt' }],
    ['another issuer', { iss: 'kilo-cli' }, { typ: 'client-authentication+jwt' }],
    ['another subject', { sub: 'someone' }, { typ: 'client-authentication+jwt' }],
    [
      'an expired assertion',
      { iat: now() - 400, exp: now() - 100 },
      { typ: 'client-authentication+jwt' },
    ],
    ['a lifetime over 300 seconds', { exp: now() + 400 }, { typ: 'client-authentication+jwt' }],
    ['a short jti', { jti: 'short' }, { typ: 'client-authentication+jwt' }],
    ['no jti', { jti: undefined }, { typ: 'client-authentication+jwt' }],
    ['an unknown kid', {}, { kid: OTHER_KEY.kid, typ: 'client-authentication+jwt' }],
    ['absent typ (RFC 10070 Contract)', {}, {}],
    ['generic JWT typ (RFC 10070 Contract)', {}, { typ: 'JWT' }],
    ['the legacy session typ', {}, { typ: 'kilo-legacy-session+jwt' }],
    ['the recovery request typ', {}, { typ: KILO_WEB_RECOVERY_REQUEST_TYP }],
    ['an access token typ', {}, { typ: 'at+jwt' }],
  ])('refuses %s with invalid_client before any statement', async (_name, claims, header) => {
    const sessions = fakeSessions();
    const assertion = await signed(
      KEY,
      {
        iss: 'kilo-web',
        sub: 'kilo-web',
        aud: ISSUER,
        iat: now(),
        exp: now() + 120,
        jti: `jti-${crypto.randomUUID()}`,
        ...claims,
      },
      header
    );
    const response = await call(
      formRequest('/token', {
        ...exchangeFields,
        client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
        client_assertion: assertion,
      }),
      webDeps(sessions)
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_client');
    expect(sessions.calls).toEqual([]);
  });

  it('accepts a single-element array issuer aud per RFC 7523 / RFC 10070 and refuses multi-element aud', async () => {
    const sessions = fakeSessions({
      exchangeCode: async () => ({ outcome: 'invalid_grant' }),
    });
    const singleArray = await signed(
      KEY,
      {
        iss: 'kilo-web',
        sub: 'kilo-web',
        aud: [ISSUER],
        iat: now(),
        exp: now() + 120,
        jti: `jti-${crypto.randomUUID()}`,
      },
      { typ: 'client-authentication+jwt' }
    );
    const accepted = await call(
      formRequest('/token', {
        ...exchangeFields,
        client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
        client_assertion: singleArray,
      }),
      webDeps(sessions)
    );
    expect(await errorOf(accepted)).toBe('invalid_grant');
    expect(sessions.calls).toHaveLength(1);

    const multiArray = await signed(
      KEY,
      {
        iss: 'kilo-web',
        sub: 'kilo-web',
        aud: [ISSUER, 'https://other.example/token'],
        iat: now(),
        exp: now() + 120,
        jti: `jti-${crypto.randomUUID()}`,
      },
      { typ: 'client-authentication+jwt' }
    );
    const rejected = await call(
      formRequest('/token', {
        ...exchangeFields,
        client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
        client_assertion: multiArray,
      }),
      webDeps(sessions)
    );
    expect(rejected.status).toBe(400);
    expect(await errorOf(rejected)).toBe('invalid_client');
    expect(sessions.calls).toHaveLength(1);
  });

  it.each<[string, string | string[]]>([
    ['the issuer', ISSUER],
    ['the issuer as a one-element array', [ISSUER]],
  ])(
    'accepts aud %s with typ client-authentication+jwt on /token (RFC 10070 Contract)',
    async (_name, aud) => {
      const sessions = fakeSessions({ exchangeCode: async () => ({ outcome: 'invalid_grant' }) });
      const assertion = await signed(
        KEY,
        {
          iss: 'kilo-web',
          sub: 'kilo-web',
          aud,
          iat: now(),
          exp: now() + 120,
          jti: `jti-${crypto.randomUUID()}`,
        },
        { typ: 'client-authentication+jwt' }
      );
      const response = await call(
        formRequest('/token', {
          ...exchangeFields,
          client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
          client_assertion: assertion,
        }),
        webDeps(sessions)
      );
      expect(await errorOf(response)).toBe('invalid_grant');
      expect(sessions.calls).toHaveLength(1);
    }
  );

  it('refuses an assertion signed by a key the set does not hold', async () => {
    const sessions = fakeSessions();
    const forged = await signed(
      OTHER_KEY,
      {
        iss: 'kilo-web',
        sub: 'kilo-web',
        aud: ISSUER,
        iat: now(),
        exp: now() + 60,
        jti: `jti-${crypto.randomUUID()}`,
      },
      { kid: KEY.kid, typ: 'client-authentication+jwt' }
    );
    const response = await call(
      formRequest('/token', {
        ...exchangeFields,
        client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
        client_assertion: forged,
      }),
      webDeps(sessions)
    );
    expect(await errorOf(response)).toBe('invalid_client');
  });

  it.each<[string, Record<string, string>, Record<string, string>, number, string | null]>([
    [
      'HTTP Basic',
      {},
      { Authorization: `Basic ${btoa('kilo-web:secret')}` },
      401,
      'Basic realm="uts"',
    ],
    ['an Authorization header of another scheme', {}, { Authorization: 'Bearer token' }, 400, null],
    ['a client_secret', { client_secret: 'secret' }, {}, 400, null],
  ])(
    'refuses a valid assertion beside %s with invalid_client before any statement',
    async (_name, fields, headers, status, challenge) => {
      const sessions = fakeSessions({ exchangeCode: async () => ({ outcome: 'invalid_grant' }) });
      const response = await call(
        formRequest(
          '/token',
          { ...exchangeFields, ...fields, ...(await assertionFields(ISSUER)) },
          headers
        ),
        webDeps(sessions)
      );
      expect(response.status).toBe(status);
      expect(await errorOf(response)).toBe('invalid_client');
      expect(response.headers.get('WWW-Authenticate')).toBe(challenge);
      expect(sessions.calls).toEqual([]);
    }
  );

  it('answers HTTP Basic alone and beside client_id with 401 and a Basic challenge', async () => {
    const basic = { Authorization: `basic ${btoa('kilo-web:secret')}` };
    const alone = await call(formRequest('/token', exchangeFields, basic), webDeps(fakeSessions()));
    expect(alone.status).toBe(401);
    expect(await errorOf(alone)).toBe('invalid_client');
    expect(alone.headers.get('WWW-Authenticate')).toBe('Basic realm="uts"');
    const both = await call(
      formRequest('/token', { ...exchangeFields, client_id: 'kilo-cli' }, basic),
      webDeps(fakeSessions())
    );
    expect(both.status).toBe(401);
    expect(await errorOf(both)).toBe('invalid_client');
    expect(both.headers.get('WWW-Authenticate')).toBe('Basic realm="uts"');
  });

  it('answers a replayed assertion invalid_client, and refuses refresh for the web client', async () => {
    const sessions = fakeSessions({ exchangeCode: async () => ({ outcome: 'assertion_replay' }) });
    const replay = await call(
      formRequest('/token', { ...exchangeFields, ...(await assertionFields(ISSUER)) }),
      webDeps(sessions)
    );
    expect(replay.status).toBe(400);
    expect(await errorOf(replay)).toBe('invalid_client');
    const refresh = await call(
      formRequest('/token', {
        grant_type: 'refresh_token',
        refresh_token: 'x',
        ...(await assertionFields(ISSUER)),
      }),
      webDeps(sessions)
    );
    expect(await errorOf(refresh)).toBe('unauthorized_client');
  });

  it('treats kilo-web without an assertion as an unknown public client', async () => {
    const response = await call(
      formRequest('/token', { ...exchangeFields, client_id: 'kilo-web' }),
      webDeps(fakeSessions())
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_client');
  });

  it('skips the kilo-web key set for a public client that sends no assertion', async () => {
    const keys = vi.fn(() => webClientKeys({ KILO_WEB_CLIENT_JWKS: undefined }));
    const response = await call(
      formRequest('/token', { ...exchangeFields, client_id: 'kilo-web' }),
      webDeps(fakeSessions(), { keys })
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_client');
    expect(keys).not.toHaveBeenCalled();
  });
});

describe('kilo-web code exchange', () => {
  it('returns the same session and handle across an EdDSA to ES384 assertion rotation', async () => {
    const keys = () => webClientKeys({ KILO_WEB_CLIENT_JWKS: ROTATING_JWKS });
    const code = randomCredential();
    const verifier = randomCredential();
    const issuedAt = now() * 1000;
    const sessions = fakeSessions({
      exchangeCode: async () => ({
        outcome: 'issued',
        ...minted(['uts:browser-session.read']),
        mintTime: new Date(issuedAt),
      }),
    });
    const fields = {
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    };
    const first = await call(
      formRequest('/token', { ...fields, ...(await assertionFields(ISSUER)) }),
      webDeps(sessions, { keys, now: () => issuedAt + 1_200 })
    );
    expect(first.status).toBe(200);
    expect(first.headers.get('Cache-Control')).toBe('no-store');
    const body = BrowserSessionGrantSchema.parse(await first.json());
    expect(body.expires_in).toBe(598);
    expect(body.issued_tokens[0].expires_in).toBe(598);
    expect(body).toMatchObject({
      session_id: SESSION_ID,
      subject: SUBJECT,
      amr: ['oauth'],
      scope: 'uts:browser-session.read',
      session_handle: await browserSessionHandleOfExchange(code, verifier),
    });
    expect(body).not.toHaveProperty('refresh_token');
    expect(body).not.toHaveProperty('sso_connection');
    expect(decodeJwt(body.access_token)).toMatchObject({
      sub: SUBJECT,
      sid: SESSION_ID,
      client_id: 'kilo-web',
      aud: 'uts',
      amr: ['oauth'],
    });
    // A retry with the same code and verifier carries the same handle.
    const retry = BrowserSessionGrantSchema.parse(
      await (
        await call(
          formRequest('/token', { ...fields, ...(await assertionFields(ISSUER, {}, EC_KEY)) }),
          webDeps(sessions, { keys })
        )
      ).json()
    );
    expect(sessions.calls.map(call => call.input)).toMatchObject(
      [KEY, EC_KEY].map(key => ({ assertion: { jkt: Buffer.from(key.thumbprint, 'base64url') } }))
    );
    expect(retry.session_handle).toBe(body.session_handle);
    expect(retry.access_token).not.toBe(body.access_token);
    const [input] = sessions.calls.map(entry => entry.input);
    expect(input).toMatchObject({ clientId: 'kilo-web', redirectUri: REDIRECT, scopes: null });
  });

  it('carries the WorkOS ids of an SSO session', async () => {
    const sessions = fakeSessions({
      exchangeCode: async () => ({
        outcome: 'issued',
        ...minted(['uts:browser-session.read'], {
          amr: ['sso'],
          sso: { connection: 'conn_1', organization: 'org_1' },
        }),
      }),
    });
    const response = await call(
      formRequest('/token', {
        grant_type: 'authorization_code',
        code: randomCredential(),
        redirect_uri: REDIRECT,
        code_verifier: randomCredential(),
        ...(await assertionFields(ISSUER)),
      }),
      webDeps(sessions)
    );
    expect(BrowserSessionGrantSchema.parse(await response.json())).toMatchObject({
      amr: ['sso'],
      sso_connection: 'conn_1',
      sso_organization: 'org_1',
    });
  });

  it('refuses a DPoP proof and maps refused exchanges to invalid_grant', async () => {
    const sessions = fakeSessions({ exchangeCode: async () => ({ outcome: 'invalid_grant' }) });
    const fields = async () => ({
      grant_type: 'authorization_code',
      code: randomCredential(),
      redirect_uri: REDIRECT,
      code_verifier: randomCredential(),
      ...(await assertionFields(ISSUER)),
    });
    const dpop = await call(
      formRequest('/token', await fields(), { DPoP: 'x' }),
      webDeps(sessions)
    );
    expect(await errorOf(dpop)).toBe('invalid_request');
    const refused = await call(formRequest('/token', await fields()), webDeps(sessions));
    expect(refused.status).toBe(400);
    expect(await errorOf(refused)).toBe('invalid_grant');
  });

  it('answers a code exchange a prepared hold masks with its own retryable 503', async () => {
    const sessions = fakeSessions({ exchangeCode: async () => ({ outcome: 'account_held' }) });
    const response = await call(
      formRequest('/token', {
        grant_type: 'authorization_code',
        code: randomCredential(),
        redirect_uri: REDIRECT,
        code_verifier: randomCredential(),
        ...(await assertionFields(ISSUER)),
      }),
      webDeps(sessions)
    );
    // The browser keeps its transaction and reloads the same callback after the hold aborts.
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await errorOf(response)).toBe('account_held');
  });
});

describe('browser-session API', () => {
  const path = (name: string) => `/account/browser-sessions/${name}`;
  const fields = async (
    _name: string,
    extra: Record<string, string> = {},
    handle = randomCredential()
  ) => ({
    ...(await assertionFields(ISSUER)),
    session_handle: handle,
    ...extra,
  });

  it('gates the MCP pending-interactions scope on the deployed handleRequest wiring', async () => {
    // Use an override scope registry that otherwise admits the MCP scope for kilo-web, so the
    // disabled case proves `gatedScopes` (not `issuance` or `allowedClients`) rejects it, and
    // the enabled case proves the gate opens when `UTS_MCP_ORG_PENDING_INTERACTIONS_MODE=on`.
    const baseEntry = utsScopeEntry(KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE);
    if (baseEntry === null) throw new Error('missing MCP pending-interactions scope entry');
    const admittedForWeb: UtsScopeEntry = {
      ...baseEntry,
      issuance: 'grant',
      allowedClients: ['kilo-web'],
    };
    const registry = (scope: string) =>
      scope === KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE ? admittedForWeb : utsScopeEntry(scope);
    const resource = resourceOriginOf(config.environment, admittedForWeb.audience) ?? ISSUER;
    const callers = deployedStsCallers(config, createExecutionContext());
    const options = {
      authorizationHandoff: null,
      signer: async () => ({ status: 'unavailable' as const }),
      scopes: registry,
      recordingMailer: null,
      serviceTokens: callers.serviceTokens,
      botTokenCallers: callers.botTokenCallers,
      runtimeDelegationCallers: callers.runtimeDelegationCallers,
      metadataFetcher: async () => {
        throw new Error('unexpected metadata fetch');
      },
      stsCallers: null,
    };
    const blocked = await handleRequest(
      formRequest(
        path('token'),
        await fields('token', {
          scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
          resource,
          org: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        })
      ),
      {
        ...env,
        KILO_WEB_CLIENT_JWKS: KEY.jwks,
        UTS_MCP_ORG_PENDING_INTERACTIONS_MODE: 'off',
      },
      createExecutionContext(),
      options
    );
    expect(blocked.status).toBe(400);
    expect(await errorOf(blocked)).toBe('invalid_scope');
    // When enabled, the scope clears `gatedScopes` and reaches the dummy identity store (503).
    const allowed = await handleRequest(
      formRequest(
        path('token'),
        await fields('token', {
          scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
          resource,
          org: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        })
      ),
      {
        ...env,
        KILO_WEB_CLIENT_JWKS: KEY.jwks,
        UTS_MCP_ORG_PENDING_INTERACTIONS_MODE: 'on',
      },
      createExecutionContext(),
      options
    );
    expect(allowed.status).toBe(503);
  });

  it('reads a live session and refuses every other handle with invalid_session', async () => {
    const live = fakeSessions({ read: async () => ({ outcome: 'active', session: session() }) });
    const ok = await call(formRequest(path('read'), await fields('read')), webDeps(live));
    expect(BrowserSessionReadSchema.parse(await ok.json())).toMatchObject({
      status: 'active',
      session_id: SESSION_ID,
      subject: SUBJECT,
    });
    const dead = fakeSessions({ read: async () => ({ outcome: 'invalid_session' }) });
    const refused = await call(formRequest(path('read'), await fields('read')), webDeps(dead));
    expect(refused.status).toBe(401);
    expect(await errorOf(refused)).toBe('invalid_session');
    const held = fakeSessions({ read: async () => ({ outcome: 'temporarily_unavailable' }) });
    const retry = await call(formRequest(path('read'), await fields('read')), webDeps(held));
    expect(retry.status).toBe(503);
    expect(retry.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(retry)).toBe('account_held');
    // Mint and ticket answer the same deliberate 503, so a caller never serves a cached
    // `active` or treats the reading as a generic upstream outage.
    const heldStore = fakeSessions({
      mint: async () => ({ outcome: 'temporarily_unavailable' }),
      issueTicket: async () => ({ outcome: 'temporarily_unavailable' }),
    });
    const heldToken = await call(
      formRequest(
        path('token'),
        await fields('token', { scope: 'uts:browser-session.read', resource: ISSUER })
      ),
      webDeps(heldStore)
    );
    expect(heldToken.status).toBe(503);
    expect(heldToken.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(heldToken)).toBe('account_held');
    const heldTicket = await call(
      formRequest(
        path('tickets'),
        await fields('tickets', {
          scope: 'cloud-agent-next:stream',
          purpose: 'stream',
          resource: 'cloud-agent-stream',
        })
      ),
      webDeps(heldStore)
    );
    expect(heldTicket.status).toBe(503);
    expect(heldTicket.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(heldTicket)).toBe('account_held');
    const noHandle = await call(
      formRequest(path('read'), await assertionFields(ISSUER)),
      webDeps(dead)
    );
    expect(await errorOf(noHandle)).toBe('invalid_request');
  });

  it('refuses an assertion for another browser-session endpoint', async () => {
    const sessions = fakeSessions();
    const response = await call(
      formRequest(path('end'), {
        ...(await assertionFields(`${ISSUER}${path('read')}`)),
        session_handle: randomCredential(),
      }),
      webDeps(sessions)
    );
    expect(await errorOf(response)).toBe('invalid_client');
    expect(sessions.calls).toEqual([]);
  });

  it('mints one token for one registered scope and its exact resource origin', async () => {
    const mintedAt = now();
    const sessions = fakeSessions({
      mint: async () => ({
        outcome: 'issued',
        sessionId: SESSION_ID,
        mintTime: new Date(mintedAt * 1000),
        sessionDeadline: new Date((mintedAt + 30) * 1000 + 999),
        subjectId: SUBJECT,
        orgId: null,
        orgRole: null,
        authTime: new Date(),
        amr: ['oauth'],
        tokenIds: [crypto.randomUUID()],
        scopes: ['uts:browser-session.read'],
      }),
    });
    const ok = await call(
      formRequest(
        path('token'),
        await fields('token', {
          scope: 'uts:browser-session.read',
          resource: ISSUER,
          include_session_deadline: 'true',
        })
      ),
      webDeps(sessions, { now: () => mintedAt * 1000 })
    );
    const body = BrowserSessionTokenSchema.parse(await ok.json());
    expect(body.session_deadline).toBe(mintedAt + 30);
    expect(body.expires_in).toBe(30);
    expect(decodeJwt(body.access_token)).toMatchObject({
      exp: mintedAt + 30,
      sid: SESSION_ID,
      scope: 'uts:browser-session.read',
    });
    expect(sessions.calls[0].input).toMatchObject({
      scope: 'uts:browser-session.read',
      stepUp: false,
    });

    const legacy = await call(
      formRequest(
        path('token'),
        await fields('token', { scope: 'uts:browser-session.read', resource: ISSUER })
      ),
      webDeps(sessions, { now: () => mintedAt * 1000 })
    );
    const oldResponse = BrowserSessionTokenSchema.omit({ session_deadline: true }).parse(
      await legacy.json()
    );
    expect(decodeJwt(oldResponse.access_token).exp).toBe(mintedAt + 30);

    for (const [extra, error] of [
      [{ scope: 'kilo-api:profile.read', resource: 'http://localhost:3000' }, 'invalid_scope'],
      [{ scope: 'uts:browser-session.read', resource: 'urn:kilo:service:uts' }, 'invalid_target'],
      [{ scope: 'uts:browser-session.read', resource: 'http://localhost:3000' }, 'invalid_target'],
      [
        {
          scope: 'git-token-service:bitbucket.repositories.read',
          resource: 'http://localhost:8802',
        },
        'invalid_scope',
      ],
      [{ scope: 'uts:browser-session.read' }, 'invalid_request'],
    ] as const) {
      const refused = await call(
        formRequest(path('token'), await fields('token', extra)),
        webDeps(sessions)
      );
      expect(await errorOf(refused)).toBe(error);
    }
    expect(sessions.calls).toHaveLength(2);
  });

  it('refuses a session with no positive token lifetime before signing', async () => {
    const mintedAt = now();
    const scope = 'uts:browser-session.read';
    const sessions = fakeSessions({
      mint: async () => ({
        ...minted([scope]),
        outcome: 'issued',
        sessionId: SESSION_ID,
        mintTime: new Date(mintedAt * 1000),
        sessionDeadline: new Date(mintedAt * 1000),
      }),
    });
    const refused = await call(
      formRequest(path('token'), await fields('token', { scope, resource: ISSUER })),
      webDeps(sessions, {
        now: () => mintedAt * 1000,
        sign: async () => {
          throw new Error('must not sign for an ended session');
        },
      })
    );
    expect(refused.status).toBe(401);
    expect(await errorOf(refused)).toBe('invalid_session');
  });

  it.each([
    { delayMs: 1_200, expected: 28 },
    { delayMs: 30_000, expected: null },
  ])('accounts for $delayMs ms spent signing', async ({ delayMs, expected }) => {
    const mintedAt = now();
    const scope = 'uts:browser-session.read';
    const sessions = fakeSessions({
      mint: async () => ({
        ...minted([scope]),
        outcome: 'issued',
        sessionId: SESSION_ID,
        mintTime: new Date(mintedAt * 1000),
        sessionDeadline: new Date((mintedAt + 30) * 1000),
      }),
    });
    let clockMs = mintedAt * 1000;
    const web = webDeps(sessions, { now: () => clockMs });
    const sign = web.sign;
    web.sign = async (...args) => {
      const signed = await sign(...args);
      clockMs += delayMs;
      return signed;
    };
    const response = await call(
      formRequest(path('token'), await fields('token', { scope, resource: ISSUER })),
      web
    );
    if (expected === null) {
      expect(response.status).toBe(401);
      expect(await errorOf(response)).toBe('invalid_session');
    } else {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ expires_in: expected });
    }
  });

  it('refuses a token that expires between the mint check and the signer', async () => {
    const signedAt = now();
    const scope = 'uts:browser-session.read';
    const sessions = fakeSessions({
      mint: async () => ({
        ...minted([scope]),
        outcome: 'issued',
        sessionId: SESSION_ID,
        mintTime: new Date((signedAt - 30) * 1000),
        sessionDeadline: new Date((signedAt - 1) * 1000),
      }),
    });
    const response = await call(
      formRequest(path('token'), await fields('token', { scope, resource: ISSUER })),
      webDeps(sessions, { now: () => (signedAt - 5) * 1000 })
    );
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe('invalid_session');
  });

  it('mints one ticket for the scope’s fixed purpose and audience, with its typed resource', async () => {
    const mintedAt = Date.now();
    const sessions = fakeSessions({
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date(mintedAt + 60_000) }),
    });
    const ok = await call(
      formRequest(
        path('tickets'),
        await fields('tickets', {
          scope: 'cloud-agent-next:stream',
          purpose: 'stream',
          resource: 'cloud-agent-stream',
          resource_id: 'stream:session-1',
        })
      ),
      webDeps(sessions, { now: () => mintedAt })
    );
    expect(ok.status).toBe(200);
    const body = BrowserSessionTicketSchema.parse(await ok.json());
    expect(body).toMatchObject({
      expires_in: 60,
      purpose: 'stream',
      audience: 'cloud-agent-stream',
    });
    expect(body.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(sessions.calls).toHaveLength(1);
    expect(sessions.calls[0]).toMatchObject({
      method: 'issueTicket',
      input: {
        purpose: 'stream',
        audience: 'cloud-agent-stream',
        resource: 'stream:session-1',
        scope: 'cloud-agent-next:stream',
        orgId: null,
      },
    });
  });

  it('answers expires_in from the stored expiry, not a fixed lifetime', async () => {
    const now = Date.now();
    const sessions = fakeSessions({
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date(now + 30_000) }),
    });
    const ok = await call(
      formRequest(
        path('tickets'),
        await fields('tickets', {
          scope: 'cloud-agent-next:stream',
          purpose: 'stream',
          resource: 'cloud-agent-stream',
        })
      ),
      webDeps(sessions, { now: () => now })
    );
    expect(ok.status).toBe(200);
    expect(BrowserSessionTicketSchema.parse(await ok.json()).expires_in).toBe(30);
  });

  it('caps expires_in at the ticket lifetime', async () => {
    const now = Date.now();
    const sessions = fakeSessions({
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date(now + 90_000) }),
    });
    const ok = await call(
      formRequest(
        path('tickets'),
        await fields('tickets', {
          scope: 'cloud-agent-next:stream',
          purpose: 'stream',
          resource: 'cloud-agent-stream',
        })
      ),
      webDeps(sessions, { now: () => now })
    );
    expect(ok.status).toBe(200);
    expect(BrowserSessionTicketSchema.parse(await ok.json()).expires_in).toBe(60);
  });

  it('answers a retryable refusal when the stored deadline has already passed', async () => {
    const now = Date.now();
    const sessions = fakeSessions({
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date(now - 1) }),
    });
    const response = await call(
      formRequest(
        path('tickets'),
        await fields('tickets', {
          scope: 'cloud-agent-next:stream',
          purpose: 'stream',
          resource: 'cloud-agent-stream',
        })
      ),
      webDeps(sessions, { now: () => now })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(response)).toBe('temporarily_unavailable');
  });

  it('refuses a ticket whose purpose, audience, scope or resource the mapping does not allow', async () => {
    const sessions = fakeSessions({
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date() }),
    });
    const valid = {
      scope: 'cloud-agent-next:stream',
      purpose: 'stream',
      resource: 'cloud-agent-stream',
    };
    const ticket = async (extra: Record<string, string>) =>
      await call(formRequest(path('tickets'), await fields('tickets', extra)), webDeps(sessions));
    for (const [extra, error] of [
      [{ ...valid, purpose: 'terminal' }, 'invalid_request'],
      [{ ...valid, scope: 'uts:browser-session.read' }, 'invalid_scope'],
      [{ ...valid, scope: 'kilo-chat:messages.read' }, 'invalid_scope'],
      [{ ...valid, resource: 'cloud-agent-terminal' }, 'invalid_target'],
      [{ ...valid, resource: 'http://localhost:8794' }, 'invalid_target'],
      [{ scope: valid.scope, resource: valid.resource }, 'invalid_request'],
      [{ ...valid, resource_id: 'two words' }, 'invalid_request'],
    ] as const) {
      expect(await errorOf(await ticket(extra))).toBe(error);
    }
    expect(sessions.calls).toEqual([]);
  });

  it('mints every ticket scope under the production scope registry, which admits none as a bearer', async () => {
    const sessions = fakeSessions({
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date(Date.now() + 60_000) }),
    });
    const production = webDeps(sessions, { scopes: utsScopeEntry });
    const previewTarget = 'preview/workspace_6b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e/3000';
    for (const [scope, purpose, audience, extra] of [
      ['cloud-agent-next:stream', 'stream', 'cloud-agent-stream', {}],
      ['cloud-agent-next:terminal', 'terminal', 'cloud-agent-terminal', {}],
      [
        'cloud-agent-next:preview',
        'preview',
        'cloud-agent-preview',
        { resource_id: previewTarget },
      ],
    ] as const) {
      const ok = await call(
        formRequest(
          path('tickets'),
          await fields('tickets', { scope, purpose, resource: audience, ...extra })
        ),
        production
      );
      expect(ok.status).toBe(200);
      expect(BrowserSessionTicketSchema.parse(await ok.json())).toMatchObject({
        purpose,
        audience,
      });
      const bearer = await call(
        formRequest(
          path('token'),
          await fields('token', { scope, resource: 'http://localhost:8794' })
        ),
        production
      );
      expect(await errorOf(bearer)).toBe('invalid_scope');
    }
    // A registered bearer scope of the same service mints no ticket.
    const registered = await call(
      formRequest(
        path('tickets'),
        await fields('tickets', {
          scope: 'cloud-agent-next:sessions.terminal',
          purpose: 'terminal',
          resource: 'cloud-agent-terminal',
        })
      ),
      production
    );
    expect(await errorOf(registered)).toBe('invalid_scope');
    expect(sessions.calls.map(recorded => recorded.method)).toEqual([
      'issueTicket',
      'issueTicket',
      'issueTicket',
    ]);
  });

  it('mints a preview ticket only for one well-formed preview target and port', async () => {
    const sessions = fakeSessions({
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date(Date.now() + 60_000) }),
    });
    const production = webDeps(sessions, { scopes: utsScopeEntry });
    const target = 'workspace_6b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
    const extras: Record<string, string>[] = [
      {},
      { resource_id: `stream:${target}` },
      { resource_id: `preview/${target}/80` },
      { resource_id: `preview/${target}/03000` },
    ];
    for (const extra of extras) {
      const refused = await call(
        formRequest(
          path('tickets'),
          await fields('tickets', {
            scope: 'cloud-agent-next:preview',
            purpose: 'preview',
            resource: 'cloud-agent-preview',
            ...extra,
          })
        ),
        production
      );
      expect(await errorOf(refused)).toBe('invalid_request');
    }
    expect(sessions.calls).toEqual([]);
  });

  it('lowercases an uppercase organization UUID on token and ticket mints', async () => {
    const upperOrg = '6B1D2C3E-4F5A-4B6C-8D7E-9F0A1B2C3D4E';
    const lowerOrg = upperOrg.toLowerCase();
    const scope = 'git-token-service:bitbucket.repositories.read';
    const resource = resourceOriginOf(config.environment, 'git-token-service') ?? ISSUER;
    const mintedAt = Date.now();
    const sessions = fakeSessions({
      mint: async input => ({
        outcome: 'issued',
        sessionId: SESSION_ID,
        mintTime: new Date(mintedAt),
        sessionDeadline: new Date(mintedAt + 60_000),
        subjectId: SUBJECT,
        orgId: input.orgId,
        orgRole: 'member',
        authTime: new Date(mintedAt),
        amr: ['oauth'],
        tokenIds: [crypto.randomUUID()],
        scopes: [input.scope],
      }),
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date(mintedAt + 60_000) }),
    });
    const web = webDeps(sessions, { now: () => mintedAt });
    const token = await call(
      formRequest(
        path('token'),
        await fields('token', {
          scope,
          resource,
          org: upperOrg,
          include_session_deadline: 'true',
        })
      ),
      web
    );
    expect(token.status).toBe(200);
    const tokenBody = BrowserSessionTokenSchema.parse(await token.json());
    expect(decodeJwt(tokenBody.access_token).org).toBe(lowerOrg);

    const ticket = await call(
      formRequest(
        path('tickets'),
        await fields('tickets', {
          scope: 'cloud-agent-next:stream',
          purpose: 'stream',
          resource: 'cloud-agent-stream',
          org: upperOrg,
        })
      ),
      web
    );
    expect(ticket.status).toBe(200);
    expect(sessions.calls).toMatchObject([
      { method: 'mint', input: { orgId: lowerOrg } },
      { method: 'issueTicket', input: { orgId: lowerOrg } },
    ]);
  });

  it('passes the organization and maps a ticket statement’s refusals', async () => {
    const org = '6b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
    const sessions = fakeSessions({
      issueTicket: async () => ({ outcome: 'issued', expiresAt: new Date() }),
    });
    const fieldsFor = (extra: Record<string, string>) =>
      fields('tickets', {
        scope: 'cloud-agent-next:terminal',
        purpose: 'terminal',
        resource: 'cloud-agent-terminal',
        ...extra,
      });
    await call(formRequest(path('tickets'), await fieldsFor({ org })), webDeps(sessions));
    expect(sessions.calls[0].input).toMatchObject({ orgId: org });
    const badOrg = await call(
      formRequest(path('tickets'), await fieldsFor({ org: 'not-an-org' })),
      webDeps(sessions)
    );
    expect(await errorOf(badOrg)).toBe('invalid_request');

    for (const [outcome, status, error] of [
      ['invalid_session', 401, 'invalid_session'],
      ['org_denied', 403, 'access_denied'],
      ['assertion_replay', 401, 'invalid_client'],
    ] as const) {
      const refused = fakeSessions({ issueTicket: async () => ({ outcome }) });
      const response = await call(
        formRequest(path('tickets'), await fieldsFor({})),
        webDeps(refused)
      );
      expect(response.status).toBe(status);
      expect(await errorOf(response)).toBe(error);
    }
  });

  it('mints an organization-bound token only as the statement allows, and refuses a bad org', async () => {
    const org = '6b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
    const scope = 'git-token-service:bitbucket.repositories.read';
    const resource = 'http://localhost:8802';
    const sessions = fakeSessions({
      mint: async () => ({
        outcome: 'issued',
        sessionId: SESSION_ID,
        mintTime: new Date(),
        sessionDeadline: session().idleExpiresAt,
        subjectId: SUBJECT,
        orgId: org,
        orgRole: 'member',
        authTime: new Date(),
        amr: ['oauth'],
        tokenIds: [crypto.randomUUID()],
        scopes: [scope],
      }),
    });
    const ok = await call(
      formRequest(
        path('token'),
        await fields('token', { scope, resource, org, include_session_deadline: 'true' })
      ),
      webDeps(sessions)
    );
    const body = BrowserSessionTokenSchema.parse(await ok.json());
    expect(decodeJwt(body.access_token)).toMatchObject({
      sub: SUBJECT,
      sid: SESSION_ID,
      org,
      scope,
    });
    expect(sessions.calls.map(entry => entry.input)).toMatchObject([{ scope, orgId: org }]);

    // A scope that needs no organization passes `org` on, and no `org` passes null.
    const plain = fakeSessions({ mint: async () => ({ outcome: 'org_denied' }) });
    const extras: Record<string, string>[] = [{ org }, {}];
    for (const extra of extras) {
      await call(
        formRequest(
          path('token'),
          await fields('token', { scope: 'uts:pats.manage', resource: ISSUER, ...extra })
        ),
        webDeps(plain)
      );
    }
    expect(plain.calls.map(entry => entry.input)).toMatchObject([
      { scope: 'uts:pats.manage', orgId: org },
      { scope: 'uts:pats.manage', orgId: null },
    ]);

    for (const value of ['not-an-org', `${org}0`, [org, org]]) {
      const refused = await call(
        formRequest(path('token'), {
          ...(await fields('token', { scope, resource })),
          org: value,
        }),
        webDeps(sessions)
      );
      expect(await errorOf(refused)).toBe('invalid_request');
    }
    expect(sessions.calls).toHaveLength(1);
  });

  it('accepts effective membership only on the authenticated Web BFF mint', async () => {
    const org = crypto.randomUUID();
    const scope = 'kilo-api:organizations.write';
    const resource = resourceOriginOf('development', 'kilo-api');
    if (resource === null) throw new Error('kilo-api origin is not registered');
    const membership = { source: 'inherited', role: 'owner' };
    const form = { scope, resource, org, inherited_membership: JSON.stringify(membership) };
    const handle = randomCredential();
    const sessions = fakeSessions({
      mint: async input =>
        input.inheritedMembership === undefined
          ? { outcome: 'org_denied' }
          : {
              ...minted([scope], { amr: ['sso'] }),
              outcome: 'issued',
              sessionId: SESSION_ID,
              sessionDeadline: session().idleExpiresAt,
              orgId: input.orgId,
              orgRole: input.inheritedMembership.role,
            },
    });
    const web = webDeps(sessions);
    for (const auth of [{}, await assertionFields(ISSUER, {}, OTHER_KEY)]) {
      const denied = await call(
        formRequest(path('token'), { ...form, ...auth, session_handle: handle }),
        web
      );
      expect(denied.status).toBe(401);
      expect(await errorOf(denied)).toBe('invalid_client');
    }
    expect(sessions.calls).toEqual([]);

    const issued = await call(formRequest(path('token'), await fields('token', form, handle)), web);
    expect(issued.status).toBe(200);
    const token = BrowserSessionTokenSchema.omit({ session_deadline: true }).parse(
      await issued.json()
    );
    expect(decodeJwt(token.access_token)).toMatchObject({
      scope,
      org,
      sub: SUBJECT,
      sid: SESSION_ID,
    });
  });

  it.each(['session-ingest:instances.read', 'session-ingest:live.connect'])(
    'refuses an organization on %s before minting',
    async scope => {
      const org = '6b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';
      const sessions = fakeSessions({ mint: async () => ({ outcome: 'org_denied' }) });
      const response = await call(
        formRequest(
          path('token'),
          await fields('token', {
            scope,
            resource: 'http://localhost:8821',
            org,
            include_session_deadline: 'true',
          })
        ),
        webDeps(sessions)
      );
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_scope');
      expect(sessions.calls).toHaveLength(0);
    }
  );

  it('answers 403 access_denied when the statement finds no membership that allows the scope', async () => {
    const sessions = fakeSessions({ mint: async () => ({ outcome: 'org_denied' }) });
    const response = await call(
      formRequest(
        path('token'),
        await fields('token', {
          scope: 'git-token-service:bitbucket.repositories.read',
          resource: 'http://localhost:8802',
          org: crypto.randomUUID(),
        })
      ),
      webDeps(sessions)
    );
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe('access_denied');
    expect(sessions.calls).toHaveLength(1);
  });

  it.each([
    'cloud-agent-next:worktrees.chat.create',
    'cloud-agent-next:workspaces.parent.register',
  ] as const)('mints %s, leaving organization membership to the statement', async scope => {
    const resource = 'http://localhost:8794';
    const personal = fakeSessions({
      mint: async () => ({
        ...minted([scope]),
        outcome: 'issued',
        sessionId: SESSION_ID,
        sessionDeadline: session().idleExpiresAt,
      }),
    });
    const ok = await call(
      formRequest(
        path('token'),
        await fields('token', { scope, resource, include_session_deadline: 'true' })
      ),
      webDeps(personal)
    );
    expect(ok.status).toBe(200);
    const token = decodeJwt(BrowserSessionTokenSchema.parse(await ok.json()).access_token);
    expect(token).toMatchObject({ scope, sid: SESSION_ID });
    expect(token.org).toBeUndefined();
    expect(personal.calls.map(entry => entry.input)).toMatchObject([{ scope, orgId: null }]);

    const org = crypto.randomUUID();
    const outsider = fakeSessions({ mint: async () => ({ outcome: 'org_denied' }) });
    const refused = await call(
      formRequest(path('token'), await fields('token', { scope, resource, org })),
      webDeps(outsider)
    );
    expect(refused.status).toBe(403);
    expect(outsider.calls.map(entry => entry.input)).toMatchObject([{ scope, orgId: org }]);
  });

  it('answers a step-up scope without a recent passkey with the RFC 9470 challenge', async () => {
    const sessions = fakeSessions({ mint: async () => ({ outcome: 'step_up_required' }) });
    const response = await call(
      formRequest(
        path('token'),
        await fields('token', { scope: 'uts:browser-session.read', resource: ISSUER })
      ),
      webDeps(sessions)
    );
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe('insufficient_user_authentication');
    expect(response.headers.get('WWW-Authenticate')).toContain('max_age="600"');
  });

  it('ends one session once the feed took its entry, and answers 503 with Retry-After until then', async () => {
    const entry = {
      kind: 'session' as const,
      id: SESSION_ID,
      revokedBefore: null,
      revokedAt: Date.now(),
      expiresAt: Date.now() + 1_200_000,
    };
    const sessions = fakeSessions({
      end: async () => ({ outcome: 'ended', sessionId: SESSION_ID, feedEntries: [entry] }),
    });
    const published = recordingPublisher();
    const ok = await call(
      formRequest(path('end'), await fields('end')),
      webDeps(sessions, { publish: published.publish })
    );
    expect(BrowserSessionEndSchema.parse(await ok.json())).toEqual({
      status: 'ended',
      session_id: SESSION_ID,
    });
    expect(published.batches).toEqual([[entry]]);

    const down = await call(
      formRequest(path('end'), await fields('end')),
      webDeps(sessions, { publish: recordingPublisher('unpublished').publish })
    );
    expect(down.status).toBe(503);
    expect(down.headers.get('Retry-After')).not.toBeNull();

    const repeat = fakeSessions({
      end: async () => ({ outcome: 'already_ended', feedEntries: [] }),
    });
    const again = await call(formRequest(path('end'), await fields('end')), webDeps(repeat));
    expect(BrowserSessionEndSchema.parse(await again.json())).toEqual({ status: 'ended' });
  });

  it('ends every browser session and answers how many', async () => {
    const sessions = fakeSessions({
      endAll: async () => ({ outcome: 'ended', ended: 3, feedEntries: [] }),
    });
    const response = await call(
      formRequest(path('end-all'), await fields('end-all')),
      webDeps(sessions)
    );
    expect(BrowserSessionEndAllSchema.parse(await response.json())).toEqual({
      status: 'ended',
      ended: 3,
    });
    expect(response.headers.has(UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER)).toBe(false);
  });

  it('confirms an end-all replay only after publishing the committed batch', async () => {
    const entry = {
      kind: 'session' as const,
      id: SESSION_ID,
      revokedBefore: null,
      revokedAt: Date.now(),
      expiresAt: Date.now() + 1_200_000,
    };
    const sessions = fakeSessions({
      endAll: async () => ({ outcome: 'ended', ended: 0, replayed: true, feedEntries: [entry] }),
    });
    const down = await call(
      formRequest(path('end-all'), await fields('end-all')),
      webDeps(sessions, { publish: recordingPublisher('unpublished').publish })
    );
    expect(down.status).toBe(503);
    expect(down.headers.has(UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER)).toBe(false);

    const publisher = recordingPublisher();
    const replay = await call(
      formRequest(path('end-all'), await fields('end-all')),
      webDeps(sessions, { publish: publisher.publish })
    );
    expect(replay.status).toBe(200);
    expect(BrowserSessionEndAllSchema.parse(await replay.json())).toEqual({
      status: 'ended',
      ended: 0,
    });
    expect(replay.headers.get(UTS_BROWSER_SESSION_END_ALL_REPLAYED_HEADER)).toBe('1');
    expect(publisher.batches).toEqual([[entry]]);
  });

  it.each([
    { outcome: 'temporarily_unavailable' as const, status: 503, error: 'account_held', retry: '2' },
    { outcome: 'invalid_session' as const, status: 401, error: 'invalid_session', retry: null },
  ])('refuses end-all with $error', async ({ outcome, status, error, retry }) => {
    const sessions = fakeSessions({ endAll: async () => ({ outcome }) });
    const response = await call(
      formRequest(path('end-all'), await fields('end-all')),
      webDeps(sessions)
    );
    expect(response.status).toBe(status);
    expect(await errorOf(response)).toBe(error);
    expect(response.headers.get('Retry-After')).toBe(retry);
  });

  it('revokes one device by sid and refuses a malformed sid', async () => {
    const sessions = fakeSessions({
      revokeDevice: async () => ({ outcome: 'ended', feedEntries: [] }),
    });
    const devicePath = '/account/devices/revoke';
    const deviceFields = async (sid: string) => ({
      ...(await assertionFields(ISSUER)),
      session_handle: randomCredential(),
      sid,
    });
    const sid = crypto.randomUUID();
    const ok = await call(formRequest(devicePath, await deviceFields(sid)), webDeps(sessions));
    expect(DeviceRevokeSchema.parse(await ok.json())).toEqual({ status: 'ended' });
    expect(sessions.calls[0].input).toMatchObject({ sid });
    const bad = await call(
      formRequest(devicePath, await deviceFields('not-a-uuid')),
      webDeps(sessions)
    );
    expect(await errorOf(bad)).toBe('invalid_request');
    const heldRevoke = fakeSessions({
      revokeDevice: async () => ({ outcome: 'temporarily_unavailable' }),
    });
    const held = await call(formRequest(devicePath, await deviceFields(sid)), webDeps(heldRevoke));
    expect(held.status).toBe(503);
    expect(await errorOf(held)).toBe('account_held');
    expect(held.headers.get('Retry-After')).toBe('2');
  });

  it('lists active device grants and answers 401 when the session ended', async () => {
    const sid = crypto.randomUUID();
    const nowSec = Math.floor(Date.now() / 1000);
    const device = {
      sid,
      client_id: 'kilo-cli',
      device_label: 'MacBook Pro',
      platform: 'darwin',
      org: null,
      signed_in_at: nowSec - 3600,
      last_used_at: nowSec - 60,
      expires_at: nowSec + 86_400,
    };
    const listPath = '/account/devices/list';
    const listFields = async () => ({
      ...(await assertionFields(ISSUER)),
      session_handle: randomCredential(),
    });
    const okSessions = fakeSessions({
      listDevices: async () => ({ outcome: 'listed', devices: [device] }),
    });
    const ok = await call(formRequest(listPath, await listFields()), webDeps(okSessions));
    expect(ok.status).toBe(200);
    expect(DeviceListSchema.parse(await ok.json())).toEqual({ devices: [device] });
    const staleSessions = fakeSessions({
      listDevices: async () => ({ outcome: 'invalid_session' }),
    });
    const stale = await call(formRequest(listPath, await listFields()), webDeps(staleSessions));
    expect(stale.status).toBe(401);
    expect(await errorOf(stale)).toBe('invalid_session');
    const heldSessions = fakeSessions({
      listDevices: async () => ({ outcome: 'temporarily_unavailable' }),
    });
    const held = await call(formRequest(listPath, await listFields()), webDeps(heldSessions));
    expect(held.status).toBe(503);
    expect(await errorOf(held)).toBe('account_held');
    expect(held.headers.get('Retry-After')).toBe('2');
  });

  it('answers 429 slow_down with Retry-After past 60 calls a minute for one handle', async () => {
    const sessions = fakeSessions({
      read: async () => ({ outcome: 'active', session: session() }),
    });
    const handle = randomCredential();
    let tick = Date.now();
    const web = webDeps(sessions, { now: () => tick });
    for (let index = 0; index < 60; index += 1) {
      expect(
        (await call(formRequest(path('read'), await fields('read', {}, handle)), web)).status
      ).toBe(200);
    }
    const limited = await call(formRequest(path('read'), await fields('read', {}, handle)), web);
    expect(limited.status).toBe(429);
    expect(await errorOf(limited)).toBe('slow_down');
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect((await call(formRequest(path('read'), await fields('read')), web)).status).toBe(200);
    tick += 61_000;
    expect(
      (await call(formRequest(path('read'), await fields('read', {}, handle)), web)).status
    ).toBe(200);
    expect(sessions.calls).toHaveLength(62);
  });

  it('shares one per-handle window across browser-session, workflow-grant consent, and OAuth web deps', async () => {
    const handle = randomCredential();
    const handleKey = Buffer.from(await sha256(handle)).toString('base64url');
    browserSessionWindows.set(handleKey, {
      startedAt: Date.now(),
      count: CALLS_PER_MINUTE_PER_HANDLE,
    });
    try {
      const callers = deployedStsCallers(config, createExecutionContext());
      const options = {
        authorizationHandoff: null,
        signer: async () => ({ status: 'unavailable' as const }),
        scopes: utsScopeEntry,
        recordingMailer: null,
        serviceTokens: callers.serviceTokens,
        botTokenCallers: callers.botTokenCallers,
        runtimeDelegationCallers: callers.runtimeDelegationCallers,
        metadataFetcher: async () => {
          throw new Error('unexpected metadata fetch');
        },
        stsCallers: null,
      };
      const requestEnv = {
        ...env,
        KILO_WEB_CLIENT_JWKS: KEY.jwks,
        WORKFLOW_TOKEN_POLICIES: JSON.stringify([
          { workload: 'web', purpose: 'code-review', scopes: ['cloud-agent-next:sessions.read'] },
        ]),
      };
      const browserSession = await handleRequest(
        formRequest(path('read'), await fields('read', {}, handle)),
        requestEnv,
        createExecutionContext(),
        options
      );
      expect(browserSession.status).toBe(429);
      expect(await errorOf(browserSession)).toBe('slow_down');
      const grant = await handleRequest(
        formRequest(UTS_WORKFLOW_GRANTS_PATH, {
          ...(await assertionFields(ISSUER)),
          session_handle: handle,
        }),
        requestEnv,
        createExecutionContext(),
        options
      );
      expect(grant.status).toBe(429);
      expect(await errorOf(grant)).toBe('slow_down');
      const service = oauthService(
        requestEnv,
        createExecutionContext(),
        config,
        options,
        async () => ({ status: 'read' as const, values: {} })
      );
      if (service.kind !== 'ready') throw new Error('expected ready oauth service');
      const oauth = await handleOAuthRequest(
        formRequest(path('read'), await fields('read', {}, handle)),
        path('read'),
        service.deps
      );
      if (oauth === null) throw new Error('expected a browser-session route');
      expect(oauth.status).toBe(429);
      expect(await errorOf(oauth)).toBe('slow_down');
    } finally {
      browserSessionWindows.delete(handleKey);
    }
  });
});

describe('authorize for kilo-web', () => {
  /** The Web sign-in, which serves the kilo-web authorization. */
  const cutover: UtsConfig = config;
  const approved = async (_request: Request, pending: PendingAuthorization) => {
    expect(pending.client).toEqual({
      kind: 'confidential_web',
      clientId: 'kilo-web',
      name: 'Kilo web app',
    });
    return {
      status: 'approved' as const,
      approval: {
        clientKind: 'first_party' as const,
        accountId: SUBJECT,
        browserSessionId: SESSION_ID,
        authTime: new Date(),
        amr: ['oauth' as const],
        orgId: null,
      },
    };
  };
  const authorizeUrl = (extra: Record<string, string> = {}) => {
    const url = new URL(`${ISSUER}/authorize`);
    const challenge = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    for (const [name, value] of Object.entries({
      client_id: 'kilo-web',
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: 'uts:browser-session.read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's-1',
      ...extra,
    })) {
      url.searchParams.set(name, value);
    }
    return url.toString();
  };
  const authorize = async (
    url: string,
    issueCode = true,
    keys?: WebClientDeps['keys'],
    served: typeof config = cutover
  ) => {
    const grants = fakeGrants(
      issueCode ? { issueCode: async () => ({ outcome: 'issued', orgRole: null }) } : {}
    );
    const web = webDeps(fakeSessions(), keys === undefined ? {} : { keys });
    const response = await handleOAuthRequest(
      new Request(url),
      '/authorize',
      oauthDeps(grants.access, { config: served, web, handoff: approved })
    );
    if (response === null) throw new Error('not served');
    return { response, calls: grants.calls };
  };

  it('issues a code on the exact callback, with iss, for the session it was approved in', async () => {
    const { response, calls } = await authorize(authorizeUrl({ resource: ISSUER }));
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(location.searchParams.get('code')).not.toBeNull();
    expect(calls[0].input).toMatchObject({
      client: { kind: 'confidential_web', clientId: 'kilo-web' },
      browserSessionId: SESSION_ID,
    });
  });

  it('shows a wrong redirect on the page and never redirects', async () => {
    const { response } = await authorize(
      authorizeUrl({ redirect_uri: 'http://localhost:3000/api/auth/uts/other' }),
      false
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
  });

  it("shows the sign-in page without a session, whose form-action adds only the registered callback's origin", async () => {
    const signIn = fakeSignIn();
    const handoff = vi.fn(signInHandoff(signIn.deps, null));
    const deps = oauthDeps(fakeGrants().access, {
      config: cutover,
      web: webDeps(fakeSessions()),
      handoff,
    });
    const shown = await handleOAuthRequest(new Request(authorizeUrl()), '/authorize', deps);
    expect(shown?.status).toBe(200);
    expect(shown?.headers.get('Content-Security-Policy')).toBe(
      `default-src 'none'; script-src 'self'; connect-src 'self' https://${config.relyingParty.rpId}/.well-known/webauthn; img-src 'self'; style-src 'self'; form-action 'self' http://localhost:3000; base-uri 'none'; frame-ancestors 'none'`
    );
    expect(handoff).toHaveBeenCalledTimes(1);
    // A request whose redirect is not registered is refused before the hand-off shows any page.
    const tampered = await handleOAuthRequest(
      new Request(authorizeUrl({ redirect_uri: 'https://evil.example/api/auth/uts/callback' })),
      '/authorize',
      deps
    );
    expect(tampered?.status).toBe(400);
    expect(tampered?.headers.get('Location')).toBeNull();
    expect(handoff).toHaveBeenCalledTimes(1);
    expect(signIn.calls).toEqual([]);
  });

  it('binds only a valid Web authorization GET that hands off to sign-in', async () => {
    const signIn = fakeSignIn();
    const bind = vi.fn(async (_txHash: Uint8Array, _binderHash: Uint8Array) => true);
    const deps = oauthDeps(fakeGrants().access, {
      config: cutover,
      web: webDeps(fakeSessions()),
      handoff: signInHandoff(
        {
          ...signIn.deps,
          methods: { ...signIn.deps.methods, signupJa4: { bind, read: async () => undefined } },
        },
        null
      ),
    });
    const url = new URL(authorizeUrl({ state: randomCredential() }));
    const invalid = new URL(url);
    invalid.searchParams.set('redirect_uri', 'https://other.invalid/api/auth/uts/callback');
    expect((await handleOAuthRequest(new Request(invalid), '/authorize', deps))?.status).toBe(400);
    const post = await handleOAuthRequest(new Request(url, { method: 'POST' }), '/authorize', deps);
    expect(post?.headers.get('Set-Cookie')).toBeNull();
    expect(bind).not.toHaveBeenCalled();

    const shown = await handleOAuthRequest(new Request(url), '/authorize', deps);
    expect(shown?.status).toBe(200);
    expect(shown?.headers.get('Set-Cookie')).toMatch(
      /^__Host-uts_sja4_[0-9a-f]{32}=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=None$/
    );
    expect(bind).toHaveBeenCalledExactlyOnceWith(
      await signupJa4HashOfReturn(config, `/authorize${url.search}`),
      expect.any(Uint8Array)
    );
    bind.mockResolvedValue(false);
    const reloaded = await handleOAuthRequest(new Request(url), '/authorize', deps);
    expect(reloaded?.status).toBe(200);
    expect(reloaded?.headers.get('Set-Cookie')).toBeNull();
  });

  it.each([
    ['a DPoP key', { dpop_jkt: 'A'.repeat(43) }, 'invalid_request'],
    ['a resource other than the issuer', { resource: 'http://localhost:3000' }, 'invalid_target'],
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
  ])('redirects %s back as an error with iss', async (_name, extra, error) => {
    const { response } = await authorize(authorizeUrl(extra), false);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.searchParams.get('error')).toBe(error);
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(location.searchParams.get('state')).toBe('s-1');
  });

  it('redirects with temporarily_unavailable while the key set is unset after redirect_uri validation', async () => {
    const { response } = await authorize(authorizeUrl(), false, async () => ({
      status: 'unconfigured',
    }));
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('Location') ?? '');
    expect(location.searchParams.get('error')).toBe('temporarily_unavailable');
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(location.searchParams.get('state')).toBe('s-1');
  });
});

describe('authorization-server metadata for kilo-web', () => {
  const metadata = (web: Partial<WebClientDeps>, webClientReady: boolean) =>
    authorizationServerMetadata(
      config,
      {
        kind: 'ready',
        deps: oauthDeps(fakeGrants().access, { web: webDeps(fakeSessions(), web) }),
      },
      { webClientReady, deviceServed: false, parServed: false }
    );

  it('lists private_key_jwt only while the key set is valid, and the widget exchange always', () => {
    const unset = metadata({}, false);
    expect(unset.token_endpoint_auth_methods_supported).toEqual(['none']);
    expect(unset).not.toHaveProperty('token_endpoint_auth_signing_alg_values_supported');
    expect(unset.grant_types_supported).toContain(
      'urn:ietf:params:oauth:grant-type:token-exchange'
    );

    const ready = metadata({}, true);
    expect(ready.token_endpoint_auth_methods_supported).toEqual(['none', 'private_key_jwt']);
    expect(ready.token_endpoint_auth_signing_alg_values_supported).toEqual(['EdDSA', 'ES384']);
    expect(ready.grant_types_supported).toContain(
      'urn:ietf:params:oauth:grant-type:token-exchange'
    );
  });

  it('lists attest_jwt_client_auth and its algorithms only while UTS_CLIENT_ATTESTERS is valid', () => {
    const attested = (raw: string | undefined) =>
      authorizationServerMetadata(
        config,
        {
          kind: 'ready',
          deps: oauthDeps(fakeGrants().access, {
            clientAttesters: () => clientAttesters({ UTS_CLIENT_ATTESTERS: raw }),
          }),
        },
        { webClientReady: false, deviceServed: false, parServed: false }
      );
    const unset = attested(undefined);
    expect(unset.token_endpoint_auth_methods_supported).toEqual(['none']);
    expect(unset).not.toHaveProperty('client_attestation_signing_alg_values_supported');
    expect(unset).not.toHaveProperty('client_attestation_pop_signing_alg_values_supported');

    const ready = attested(
      JSON.stringify({
        'https://attester.example.test': {
          keys: [
            {
              kty: 'OKP',
              crv: 'Ed25519',
              alg: 'EdDSA',
              kid: 'attester-1',
              x: 'sGtfyyVQeLYMFxvC-UIVXEicNMX8wwYUXdvpV-IxpbA',
            },
          ],
        },
      })
    );
    expect(ready.token_endpoint_auth_methods_supported).toEqual(['none', 'attest_jwt_client_auth']);
    expect(ready).toMatchObject({
      client_attestation_signing_alg_values_supported: ['EdDSA', 'ES256'],
      client_attestation_pop_signing_alg_values_supported: ['EdDSA', 'ES256'],
    });
  });
});

describe('a kilo-web scope that needs a step-up', () => {
  // The registry holds no such scope yet; this fixture is the first one that will.
  const STEP_UP = 'uts:fixture.step-up';
  const entry: UtsScopeEntry = {
    audience: 'uts',
    maxLifetimeSeconds: 300,
    allowedClients: ['kilo-web'],
    subjects: { kind: 'any_user' },
    thirdPartySafe: false,
    stepUp: true,
    patEligible: false,
    privileged: true,
    requiresSession: true,
    requiresOrgClaim: false,
    delegable: false,
    issuance: 'grant',
    delegatesTo: [],
    consentText: null,
  };
  const scopes = (scope: string) => (scope === STEP_UP ? entry : testScopes(scope));

  it('is refused at /authorize, with iss', async () => {
    const url = new URL(`${ISSUER}/authorize`);
    for (const [name, value] of Object.entries({
      client_id: 'kilo-web',
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: STEP_UP,
      code_challenge: randomCredential(),
      code_challenge_method: 'S256',
    })) {
      url.searchParams.set(name, value);
    }
    const grants = fakeGrants();
    const response = await handleOAuthRequest(
      new Request(url),
      '/authorize',
      oauthDeps(grants.access, {
        config,
        scopes,
        web: webDeps(fakeSessions(), { scopes }),
      })
    );
    const location = new URL(response?.headers.get('Location') ?? 'invalid:');
    expect(location.searchParams.get('error')).toBe('invalid_scope');
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(grants.calls).toEqual([]);
  });

  it('is refused by the code exchange, named or held by the code', async () => {
    const exchangeFields = async (extra: Record<string, string>) => ({
      grant_type: 'authorization_code',
      code: randomCredential(),
      redirect_uri: REDIRECT,
      code_verifier: randomCredential(),
      ...extra,
      ...(await assertionFields(ISSUER)),
    });
    const named = fakeSessions();
    const namedAnswer = await call(
      formRequest('/token', await exchangeFields({ scope: STEP_UP })),
      webDeps(named, { scopes })
    );
    expect(await errorOf(namedAnswer)).toBe('invalid_scope');
    expect(named.calls).toEqual([]);

    // A code that holds the scope: the answer is refused before anything is signed.
    const held = fakeSessions({
      exchangeCode: async () => ({ outcome: 'issued', ...minted([STEP_UP]) }),
    });
    const heldAnswer = await call(
      formRequest('/token', await exchangeFields({})),
      webDeps(held, { scopes })
    );
    expect(heldAnswer.status).toBe(400);
    expect(await errorOf(heldAnswer)).toBe('invalid_scope');
  });

  it('is minted only by the browser-session token call, which asks the store for the passkey', async () => {
    const sessions = fakeSessions({ mint: async () => ({ outcome: 'step_up_required' }) });
    const response = await call(
      formRequest('/account/browser-sessions/token', {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
        scope: STEP_UP,
        resource: ISSUER,
      }),
      webDeps(sessions, { scopes })
    );
    expect(await errorOf(response)).toBe('insufficient_user_authentication');
    expect(sessions.calls[0].input).toMatchObject({ scope: STEP_UP, stepUp: true });
  });
});

describe('the credential-recovery clear scope, which only the per-session mint issues', () => {
  const exchangeFields = async (extra: Record<string, string>) => ({
    grant_type: 'authorization_code',
    code: randomCredential(),
    redirect_uri: REDIRECT,
    code_verifier: randomCredential(),
    ...extra,
    ...(await assertionFields(ISSUER)),
  });

  it('is refused at /authorize, with iss, and stores no code', async () => {
    const url = new URL(`${ISSUER}/authorize`);
    for (const [name, value] of Object.entries({
      client_id: 'kilo-web',
      redirect_uri: REDIRECT,
      response_type: 'code',
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      code_challenge: randomCredential(),
      code_challenge_method: 'S256',
    })) {
      url.searchParams.set(name, value);
    }
    const grants = fakeGrants();
    const response = await handleOAuthRequest(
      new Request(url),
      '/authorize',
      oauthDeps(grants.access, { config, web: webDeps(fakeSessions()) })
    );
    const location = new URL(response?.headers.get('Location') ?? 'invalid:');
    expect(location.searchParams.get('error')).toBe('invalid_scope');
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(grants.calls).toEqual([]);
  });

  it('is refused by the code exchange, named or held by the code', async () => {
    const named = fakeSessions();
    const namedAnswer = await call(
      formRequest('/token', await exchangeFields({ scope: UTS_RECOVERY_CLEAR_SCOPE })),
      webDeps(named)
    );
    expect(await errorOf(namedAnswer)).toBe('invalid_scope');
    expect(named.calls).toEqual([]);

    // A code that holds the scope: the answer is refused before anything is signed.
    const held = fakeSessions({
      exchangeCode: async () => ({ outcome: 'issued', ...minted([UTS_RECOVERY_CLEAR_SCOPE]) }),
    });
    const heldAnswer = await call(formRequest('/token', await exchangeFields({})), webDeps(held));
    expect(heldAnswer.status).toBe(400);
    expect(await errorOf(heldAnswer)).toBe('invalid_scope');
  });

  it('is still minted by the browser-session token call for its staff session', async () => {
    const recoveryClear = {
      subject: 'oauth/quarantined-1',
      operation_id: '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e',
    };
    const sessions = fakeSessions({
      mint: async () => ({
        outcome: 'issued',
        ...minted([UTS_RECOVERY_CLEAR_SCOPE]),
        sessionId: SESSION_ID,
        sessionDeadline: new Date(Date.now() + 300_000),
        decisionBinding: { action: 'recovery_clear', ...recoveryClear },
      }),
    });
    const response = await call(
      formRequest('/account/browser-sessions/token', {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
        scope: UTS_RECOVERY_CLEAR_SCOPE,
        resource: ISSUER,
        [UTS_BROWSER_RECOVERY_CLEAR_PARAM]: JSON.stringify(recoveryClear),
      }),
      webDeps(sessions)
    );
    expect(response.status).toBe(200);
    expect(sessions.calls[0].input).toMatchObject({
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      stepUp: false,
      recoveryClear,
      staff: { accountIds: expect.any(Set) },
    });
  });
});

describe('end with a handle that names no stored session', () => {
  it('accepts an assertion whose aud is the issuer with typ client-authentication+jwt', async () => {
    const sessions = fakeSessions({ end: async () => ({ outcome: 'invalid_session' }) });
    const response = await call(
      formRequest('/account/browser-sessions/end', {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
      }),
      webDeps(sessions)
    );
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe('invalid_session');
    expect(sessions.calls).toHaveLength(1);
  });

  it('answers 401 invalid_session and publishes nothing', async () => {
    const published = recordingPublisher();
    const response = await call(
      formRequest('/account/browser-sessions/end', {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
      }),
      webDeps(fakeSessions({ end: async () => ({ outcome: 'invalid_session' }) }), {
        publish: published.publish,
      })
    );
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toBe('invalid_session');
    expect(published.batches).toEqual([]);
  });
});

describe('personal runtime control mint', () => {
  const path = '/account/browser-sessions/token';
  const scope = PERSONAL_RUNTIME_CONTROL_SCOPES.cancelQueuedMessage;
  const target = 'workspace_11111111-1111-4111-8111-111111111111';
  const resource = resourceOriginOf(config.environment, 'cloud-agent-next');

  async function mintControl(amr: string[], cloudSession: string | undefined) {
    if (!resource) throw new Error('test environment needs a Cloud Agent resource');
    const sessions = fakeSessions({
      mint: async () => ({
        outcome: 'issued',
        ...minted([scope], { amr }),
        sessionId: SESSION_ID,
        sessionDeadline: new Date(Date.now() + 300_000),
      }),
    });
    const response = await call(
      formRequest(path, {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
        scope,
        include_session_deadline: 'true',
        resource,
        ...(cloudSession === undefined ? {} : { cloud_session: cloudSession }),
      }),
      webDeps(sessions, { scopes: utsScopeEntry })
    );
    return { response, calls: sessions.calls };
  }

  it('signs the resource and operation into the short-lived browser credential', async () => {
    const { response } = await mintControl(['passkey'], target);
    expect(response.status).toBe(200);
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    const claims = decodeJwt(access_token);
    expect(claims).toMatchObject({
      cloud_session: target,
      scope,
      sid: SESSION_ID,
      aud: 'cloud-agent-next',
    });
    expect(Number(claims.exp) - Number(claims.iat)).toBe(60);
  });

  it('refuses an unbound mint before touching the browser session', async () => {
    const { response, calls } = await mintControl(['passkey'], undefined);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });

  it.each([['legacy_session'], ['legacy_session', 'sso'], ['native']].map(amr => ({ amr })))(
    'does not sign from non-interactive browser AMR $amr',
    async ({ amr }) => {
      const { response } = await mintControl(amr, target);
      expect(await errorOf(response)).toBe('invalid_grant');
    }
  );
});
describe('secret-crud approve mint', () => {
  const path = '/account/browser-sessions/token';
  const scope = 'sts:secret-crud.approve';
  const requestId = '11111111-1111-4111-8111-111111111111';
  const nonce = 'n'.repeat(43);
  const binding = { action: 'secret_crud_approve', request_id: requestId, nonce } as const;
  const resource = resourceOriginOf(config.environment, 'sts');

  async function mintApprove(fields: Record<string, string>) {
    if (!resource) throw new Error('test environment needs an STS resource');
    const sessions = fakeSessions({
      prepareMint: async () => ({
        outcome: 'prepared',
        ...minted([scope], { amr: ['passkey'] }),
        sessionId: SESSION_ID,
        sessionDeadline: new Date(Date.now() + 300_000),
        decisionBinding: binding,
      }),
      mint: async input => ({
        outcome: 'issued',
        ...minted([scope], { amr: ['passkey'] }),
        sessionId: SESSION_ID,
        sessionDeadline: new Date(Date.now() + 300_000),
        tokenIds: [input.tokenId ?? crypto.randomUUID()],
        decisionBinding: binding,
      }),
    });
    const response = await call(
      formRequest(path, {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
        scope,
        include_session_deadline: 'true',
        resource,
        ...fields,
      }),
      webDeps(sessions, { scopes: utsScopeEntry })
    );
    return { response, calls: sessions.calls };
  }

  it('signs the consumed confirmation binding into the approval token', async () => {
    const code = randomCredential();
    const { response, calls } = await mintApprove({ confirmation_code: code });
    expect(response.status).toBe(200);
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    expect(decodeJwt(access_token)).toMatchObject({
      scope,
      aud: 'sts',
      decision_binding: binding,
    });
    expect(calls.map(entry => entry.method)).toEqual(['prepareMint', 'mint']);
    const input = calls[0].input as { confirmationCodeHash?: Uint8Array };
    expect(input.confirmationCodeHash).toBeInstanceOf(Uint8Array);
    expect(input.confirmationCodeHash).not.toEqual(new TextEncoder().encode(code));
  });

  it('refuses a mint without a confirmation code before touching the browser session', async () => {
    const { response, calls } = await mintApprove({});
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });

  it('refuses a caller-supplied decision binding outright', async () => {
    const { response, calls } = await mintApprove({
      confirmation_code: randomCredential(),
      decision_binding: JSON.stringify(binding),
    });
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });
});

describe('revoke-kid staff mint', () => {
  const path = '/account/browser-sessions/token';
  const resource = resourceOriginOf(config.environment, 'uts');
  const otherKid = `uts-token-07-${'B'.repeat(43)}`;

  async function mintRevokeKid(
    fields: Record<string, string | string[]>,
    scope: string = UTS_KEYS_REVOKE_KID_SCOPE
  ) {
    if (!resource) throw new Error('test environment needs a UTS resource');
    const sessions = fakeSessions({
      mint: async input => ({
        outcome: 'issued',
        ...minted([input.scope], { amr: ['oauth', 'passkey'] }),
        sessionId: SESSION_ID,
        sessionDeadline: new Date(Date.now() + 300_000),
        ...(input.scope === UTS_KEYS_REVOKE_KID_SCOPE && input.revokeKid !== undefined
          ? { decisionBinding: { action: 'revoke_kid' as const, kid: input.revokeKid } }
          : {}),
      }),
    });
    const response = await call(
      formRequest(path, {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
        scope,
        include_session_deadline: 'true',
        resource,
        ...fields,
      }),
      webDeps(sessions, {
        config: { ...config, staffAccountIds: new Set([SUBJECT]) },
        scopes: utsScopeEntry,
      })
    );
    return { response, calls: sessions.calls };
  }

  it('mints a kid-bound decision_binding token that revoke-kid accepts only for that exact kid', async () => {
    const signerIndex = 7;
    await resetSigner(signerIndex);
    const target = await getSignerStub(env, config, signerIndex).sign(
      sampleClaims({ aud: 'kilo-gateway', scope: 'kilo-gateway:inference' }),
      fixtureRpcAuth('signer', 'sign', signerIndex)
    );
    if (target.status !== 'signed') throw new Error(`signer answered ${target.status}`);

    const { response, calls } = await mintRevokeKid({ revoke_kid: target.kid });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toMatchObject({
      scope: UTS_KEYS_REVOKE_KID_SCOPE,
      revokeKid: target.kid,
    });
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    expect(decodeJwt(access_token)).toMatchObject({
      scope: UTS_KEYS_REVOKE_KID_SCOPE,
      aud: 'uts',
      decision_binding: { action: 'revoke_kid', kid: target.kid },
    });

    const jwks = await keySet();
    const keys: AccessTokenKeys = async kid => {
      const key = jwks.keys.find(entry => entry.kid === kid);
      return key ? { status: 'found', key } : { status: 'unknown' };
    };
    const verified = await checkAccountBearer(
      `Bearer ${access_token}`,
      UTS_KEYS_REVOKE_KID_SCOPE,
      config,
      keys,
      Math.floor(Date.now() / 1000)
    );
    expect(verified).toMatchObject({
      status: 'ok',
      caller: {
        accountId: SUBJECT,
        grantId: SESSION_ID,
        decisionBinding: { action: 'revoke_kid', kid: target.kid },
      },
    });
    if (verified.status !== 'ok') return;

    const staff = async () => ({
      status: 'ok' as const,
      accountId: verified.caller.accountId,
      sessionId: verified.caller.grantId,
      ...(verified.caller.decisionBinding === undefined
        ? {}
        : { decisionBinding: verified.caller.decisionBinding }),
    });
    const revokeRequest = (kid: string) =>
      new Request(`${ISSUER}/internal/keys/revoke-kid`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer uts-dev-sts:web:uts:keys.revoke-kid',
          [UTS_STAFF_AUTHORIZATION_HEADER]: `Bearer ${access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ kid }),
      });
    const routeDeps = {
      callers: developmentServiceTokens,
      staff,
      removeKid: (kid: string) =>
        getSignerStub(env, config, signerIndex).removeKid(
          kid,
          fixtureRpcAuth('signer', 'removeKid', signerIndex)
        ),
      evictOidcKid: async () => {},
      record: async () => [],
      publish: async () => 'published' as const,
    };

    const mismatched = await handleRevokeKid(revokeRequest(otherKid), routeDeps);
    expect(mismatched.status).toBe(403);
    expect(await mismatched.json()).toEqual({ error: 'decision_binding_mismatch' });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const revoked = await handleRevokeKid(revokeRequest(target.kid), routeDeps);
      expect(revoked.status).toBe(200);
      expect(RevokeKidAnswerSchema.parse(await revoked.json())).toMatchObject({
        kid: target.kid,
        signer: signerIndex,
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('accepts an OIDC signer kid (uts-oidc-*) in revoke_kid and binds decision_binding to it', async () => {
    const oidcKid = `uts-oidc-07-${'D'.repeat(43)}`;
    const { response, calls } = await mintRevokeKid({ revoke_kid: oidcKid });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toMatchObject({ scope: UTS_KEYS_REVOKE_KID_SCOPE, revokeKid: oidcKid });
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    expect(decodeJwt(access_token).decision_binding).toEqual({
      action: 'revoke_kid',
      kid: oidcKid,
    });
  });

  it('rejects missing revoke_kid on uts:keys.revoke-kid with invalid_request', async () => {
    const { response, calls } = await mintRevokeKid({});
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });

  it.each([
    ['malformed string', 'not-a-kid'],
    ['whitespace-padded kid', ` ${otherKid} `],
    ['out-of-range signer index', `uts-token-99-${'A'.repeat(43)}`],
    ['feed kid prefix', `uts-feed-0-${'A'.repeat(43)}`],
    ['repeated revoke_kid', [otherKid, `uts-token-07-${'C'.repeat(43)}`]],
  ] as const)('rejects invalid revoke_kid (%s) with invalid_request', async (_label, value) => {
    const { response, calls } = await mintRevokeKid({
      revoke_kid: typeof value === 'string' ? value : [...value],
    });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });

  it.each([UTS_RECOVERY_CLEAR_SCOPE, 'uts:pats.manage'] as const)(
    'rejects revoke_kid on non-revoke scope %s with invalid_request',
    async scope => {
      const { response, calls } = await mintRevokeKid({ revoke_kid: otherKid }, scope);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_request');
      expect(calls).toEqual([]);
    }
  );

  it('still rejects a caller-supplied decision_binding on uts:keys.revoke-kid', async () => {
    const { response, calls } = await mintRevokeKid({
      revoke_kid: otherKid,
      decision_binding: JSON.stringify({ action: 'revoke_kid', kid: otherKid }),
    });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });
});

describe('recovery-clear staff mint', () => {
  const path = '/account/browser-sessions/token';
  const resource = resourceOriginOf(config.environment, 'uts');
  const targetSubject = 'oauth/quarantined-1';
  const otherSubject = 'oauth/quarantined-2';
  const operationId = '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';
  const otherOperationId = '7f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';
  const target = { subject: targetSubject, operation_id: operationId };

  async function mintRecoveryClear(
    fields: Record<string, string | string[]>,
    scope: string = UTS_RECOVERY_CLEAR_SCOPE
  ) {
    if (!resource) throw new Error('test environment needs a UTS resource');
    const sessions = fakeSessions({
      mint: async input => ({
        outcome: 'issued',
        ...minted([input.scope], { amr: ['oauth'] }),
        sessionId: SESSION_ID,
        sessionDeadline: new Date(Date.now() + 300_000),
        ...(input.scope === UTS_RECOVERY_CLEAR_SCOPE && input.recoveryClear !== undefined
          ? {
              decisionBinding: {
                action: 'recovery_clear' as const,
                subject: input.recoveryClear.subject,
                operation_id: input.recoveryClear.operation_id,
              },
            }
          : {}),
      }),
    });
    const response = await call(
      formRequest(path, {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
        scope,
        include_session_deadline: 'true',
        resource,
        ...fields,
      }),
      webDeps(sessions, {
        config: { ...config, staffAccountIds: new Set([SUBJECT]) },
        scopes: utsScopeEntry,
      })
    );
    return { response, calls: sessions.calls };
  }

  it('mints a target-bound decision_binding token that recovery/clear accepts only for that exact subject and operation', async () => {
    const { response, calls } = await mintRecoveryClear({
      [UTS_BROWSER_RECOVERY_CLEAR_PARAM]: JSON.stringify(target),
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toMatchObject({
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      recoveryClear: target,
    });
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    expect(decodeJwt(access_token)).toMatchObject({
      scope: UTS_RECOVERY_CLEAR_SCOPE,
      aud: 'uts',
      decision_binding: {
        action: 'recovery_clear',
        subject: targetSubject,
        operation_id: operationId,
      },
    });

    const jwks = await keySet();
    const keys: AccessTokenKeys = async kid => {
      const key = jwks.keys.find(entry => entry.kid === kid);
      return key ? { status: 'found', key } : { status: 'unknown' };
    };
    const verified = await checkAccountBearer(
      `Bearer ${access_token}`,
      UTS_RECOVERY_CLEAR_SCOPE,
      config,
      keys,
      Math.floor(Date.now() / 1000)
    );
    expect(verified).toMatchObject({
      status: 'ok',
      caller: {
        accountId: SUBJECT,
        grantId: SESSION_ID,
        decisionBinding: {
          action: 'recovery_clear',
          subject: targetSubject,
          operation_id: operationId,
        },
      },
    });
    if (verified.status !== 'ok') return;

    const recorded: unknown[] = [];
    const staff = async () => ({
      status: 'ok' as const,
      accountId: verified.caller.accountId,
      sessionId: verified.caller.grantId,
      ...(verified.caller.decisionBinding === undefined
        ? {}
        : { decisionBinding: verified.caller.decisionBinding }),
    });
    const clearRequest = (subject: string, opId: string) =>
      new Request(`${ISSUER}${UTS_RECOVERY_CLEAR_PATH}`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer uts-dev-sts:web:uts:recovery.clear',
          [UTS_STAFF_AUTHORIZATION_HEADER]: `Bearer ${access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ subject, source_version: 41, operation_id: opId }),
      });
    const routeDeps = {
      callers: developmentServiceTokens,
      staff,
      record: async (input: unknown) => {
        recorded.push(input);
        return { status: 'cleared' as const, entries: [], replayed: false };
      },
      publish: async () => 'published' as const,
    };

    const wrongSubject = await handleClearCredentialRecovery(
      clearRequest(otherSubject, operationId),
      routeDeps
    );
    expect(wrongSubject.status).toBe(403);
    expect(await wrongSubject.json()).toEqual({ error: 'decision_binding_mismatch' });

    const wrongOp = await handleClearCredentialRecovery(
      clearRequest(targetSubject, otherOperationId),
      routeDeps
    );
    expect(wrongOp.status).toBe(403);
    expect(await wrongOp.json()).toEqual({ error: 'decision_binding_mismatch' });
    expect(recorded).toEqual([]);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cleared = await handleClearCredentialRecovery(
        clearRequest(targetSubject, operationId),
        routeDeps
      );
      expect(cleared.status).toBe(200);
      expect(ClearCredentialRecoveryAnswerSchema.parse(await cleared.json())).toEqual({
        subject: targetSubject,
        replayed: false,
      });
      expect(recorded).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects missing recovery_clear on uts:recovery.clear with invalid_request', async () => {
    const { response, calls } = await mintRecoveryClear({});
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });

  it.each([
    ['malformed JSON', '{not-json'],
    ['missing subject', JSON.stringify({ operation_id: operationId })],
    ['missing operation_id', JSON.stringify({ subject: targetSubject })],
    ['empty subject', JSON.stringify({ subject: '', operation_id: operationId })],
    [
      'whitespace-padded subject',
      JSON.stringify({ subject: ` ${targetSubject} `, operation_id: operationId }),
    ],
    ['non-UUID operation_id', JSON.stringify({ subject: targetSubject, operation_id: 'not-uuid' })],
    [
      'extra property',
      JSON.stringify({ subject: targetSubject, operation_id: operationId, extra: true }),
    ],
    [
      'repeated recovery_clear',
      [
        JSON.stringify(target),
        JSON.stringify({ subject: otherSubject, operation_id: otherOperationId }),
      ],
    ],
  ] as const)('rejects invalid recovery_clear (%s) with invalid_request', async (_label, value) => {
    const { response, calls } = await mintRecoveryClear({
      [UTS_BROWSER_RECOVERY_CLEAR_PARAM]: typeof value === 'string' ? value : [...value],
    });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });

  it.each([
    [UTS_KEYS_REVOKE_KID_SCOPE, { revoke_kid: `uts-token-07-${'C'.repeat(43)}` }],
    ['uts:pats.manage', {}],
  ] as const)(
    'rejects recovery_clear on non-recovery scope %s with invalid_request',
    async (scope, extraParams) => {
      const { response, calls } = await mintRecoveryClear(
        { ...extraParams, [UTS_BROWSER_RECOVERY_CLEAR_PARAM]: JSON.stringify(target) },
        scope
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        error_description: 'recovery_clear names no other scope',
      });
      expect(calls).toEqual([]);
    }
  );

  it('still rejects a caller-supplied decision_binding on uts:recovery.clear', async () => {
    const { response, calls } = await mintRecoveryClear({
      [UTS_BROWSER_RECOVERY_CLEAR_PARAM]: JSON.stringify(target),
      decision_binding: JSON.stringify({
        action: 'recovery_clear',
        subject: targetSubject,
        operation_id: operationId,
      }),
    });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });
});

describe('secret-crud blind-write staff mint', () => {
  const path = '/account/browser-sessions/token';
  const stsResource = resourceOriginOf(config.environment, 'sts');
  const utsResource = resourceOriginOf(config.environment, 'uts');
  const requestId = '6f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';
  const otherRequestId = '7f1d3b1a-6a1f-4c54-9d5e-1f2a3b4c5d6e';
  const valueSha256 = '0123456789abcdef'.repeat(4);
  const otherValueSha256 = 'fedcba9876543210'.repeat(4);
  const target = { request_id: requestId, value_sha256: valueSha256 };

  async function mintSecretCrudWrite(
    fields: Record<string, string | string[]>,
    scope: string = STS_SECRET_CRUD_SCOPE
  ) {
    const resource = scope.startsWith('sts:') ? stsResource : utsResource;
    if (!resource) throw new Error(`test environment needs a resource for ${scope}`);
    const sessions = fakeSessions({
      mint: async input => ({
        outcome: 'issued',
        ...minted([input.scope], { amr: ['oauth', 'passkey'] }),
        sessionId: SESSION_ID,
        sessionDeadline: new Date(Date.now() + 300_000),
        ...(input.scope === STS_SECRET_CRUD_SCOPE && input.secretCrudWrite !== undefined
          ? {
              decisionBinding: {
                action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
                request_id: input.secretCrudWrite.request_id,
                value_sha256: input.secretCrudWrite.value_sha256,
              },
            }
          : {}),
      }),
    });
    const response = await call(
      formRequest(path, {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
        scope,
        include_session_deadline: 'true',
        resource,
        ...fields,
      }),
      webDeps(sessions, {
        config: { ...config, staffAccountIds: new Set([SUBJECT]) },
        scopes: utsScopeEntry,
      })
    );
    return { response, calls: sessions.calls };
  }

  it('mints a value-bound decision_binding token when secret_crud_write is provided', async () => {
    const { response, calls } = await mintSecretCrudWrite({
      [UTS_BROWSER_SECRET_CRUD_WRITE_PARAM]: JSON.stringify(target),
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toMatchObject({
      scope: STS_SECRET_CRUD_SCOPE,
      secretCrudWrite: target,
    });
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    expect(decodeJwt(access_token)).toMatchObject({
      scope: STS_SECRET_CRUD_SCOPE,
      aud: 'sts',
      decision_binding: {
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: requestId,
        value_sha256: valueSha256,
      },
    });
  });

  it('keeps dual-accepting an unbound sts:secret-crud mint when secret_crud_write is omitted', async () => {
    const { response, calls } = await mintSecretCrudWrite({});
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).not.toHaveProperty('secretCrudWrite');
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    expect(decodeJwt(access_token).decision_binding).toBeUndefined();
  });

  it.each([
    ['malformed JSON', '{not-json'],
    ['missing request_id', JSON.stringify({ value_sha256: valueSha256 })],
    ['missing value_sha256', JSON.stringify({ request_id: requestId })],
    ['non-UUID request_id', JSON.stringify({ request_id: 'not-uuid', value_sha256: valueSha256 })],
    [
      'uppercase hex digest',
      JSON.stringify({ request_id: requestId, value_sha256: 'A'.repeat(64) }),
    ],
    ['short hex digest', JSON.stringify({ request_id: requestId, value_sha256: 'a'.repeat(63) })],
    ['extra property', JSON.stringify({ ...target, extra: true })],
    [
      'repeated secret_crud_write',
      [
        JSON.stringify(target),
        JSON.stringify({ request_id: otherRequestId, value_sha256: otherValueSha256 }),
      ],
    ],
  ] as const)(
    'rejects invalid secret_crud_write (%s) with invalid_request',
    async (_label, value) => {
      const { response, calls } = await mintSecretCrudWrite({
        [UTS_BROWSER_SECRET_CRUD_WRITE_PARAM]: typeof value === 'string' ? value : [...value],
      });
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_request');
      expect(calls).toEqual([]);
    }
  );

  it.each([
    [STS_SECRET_CRUD_APPROVE_SCOPE, { confirmation_code: 'code-1' }],
    [UTS_KEYS_REVOKE_KID_SCOPE, { revoke_kid: `uts-token-07-${'C'.repeat(43)}` }],
    ['uts:pats.manage', {}],
  ] as const)(
    'rejects secret_crud_write on non-secret-crud scope %s with invalid_request',
    async (scope, extraParams) => {
      const { response, calls } = await mintSecretCrudWrite(
        { ...extraParams, [UTS_BROWSER_SECRET_CRUD_WRITE_PARAM]: JSON.stringify(target) },
        scope
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        error_description: 'secret_crud_write names no other scope',
      });
      expect(calls).toEqual([]);
    }
  );

  it('still rejects a caller-supplied decision_binding on sts:secret-crud', async () => {
    const { response, calls } = await mintSecretCrudWrite({
      [UTS_BROWSER_SECRET_CRUD_WRITE_PARAM]: JSON.stringify(target),
      decision_binding: JSON.stringify({
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: requestId,
        value_sha256: valueSha256,
      }),
    });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });
});

describe('read-proxy staff mint', () => {
  const path = '/account/browser-sessions/token';
  const target = {
    service: 'r2' as const,
    ttl_days: 7 as const,
    params_hash: 'a'.repeat(64),
  };

  async function mintReadProxy(
    fields: Record<string, string | string[]>,
    scope: string = INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE
  ) {
    const resource = resourceOriginOf(config.environment, audienceOfScope(scope));
    if (!resource) throw new Error(`test environment needs a resource for ${scope}`);
    const sessions = fakeSessions({
      mint: async input => ({
        outcome: 'issued',
        ...minted([input.scope], { amr: ['oauth', 'passkey'] }),
        sessionId: SESSION_ID,
        sessionDeadline: new Date(Date.now() + 300_000),
        ...(input.scope === INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE &&
        input.readProxyMint !== undefined
          ? {
              decisionBinding: {
                action: 'read_proxy_mint' as const,
                service: input.readProxyMint.service,
                ttl_days: input.readProxyMint.ttl_days,
                params_hash: input.readProxyMint.params_hash,
              },
            }
          : {}),
      }),
    });
    const response = await call(
      formRequest(path, {
        ...(await assertionFields(ISSUER)),
        session_handle: randomCredential(),
        scope,
        include_session_deadline: 'true',
        resource,
        ...fields,
      }),
      webDeps(sessions, {
        config: { ...config, staffAccountIds: new Set([SUBJECT]) },
        scopes: utsScopeEntry,
      })
    );
    return { response, calls: sessions.calls };
  }

  it('mints a parameter-bound read_proxy_mint decision_binding JWT when read_proxy_mint is provided', async () => {
    const { response, calls } = await mintReadProxy({
      [UTS_BROWSER_READ_PROXY_MINT_PARAM]: JSON.stringify(target),
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toMatchObject({
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      readProxyMint: target,
    });
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    expect(decodeJwt(access_token)).toMatchObject({
      scope: INTERNAL_READ_PROXY_STAFF_MANAGE_SCOPE,
      aud: 'internal-read-proxy',
      decision_binding: {
        action: 'read_proxy_mint',
        ...target,
      },
    });
  });

  it('keeps dual-accepting an unbound internal-read-proxy:staff.manage mint when read_proxy_mint is omitted', async () => {
    const { response, calls } = await mintReadProxy({});
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).not.toHaveProperty('readProxyMint');
    const { access_token } = BrowserSessionTokenSchema.parse(await response.json());
    expect(decodeJwt(access_token).decision_binding).toBeUndefined();
  });

  it.each([
    ['malformed JSON', '{not-json'],
    ['unknown service', JSON.stringify({ ...target, service: 'unknown' })],
    ['invalid ttl_days', JSON.stringify({ ...target, ttl_days: 14 })],
    ['uppercase params_hash', JSON.stringify({ ...target, params_hash: 'A'.repeat(64) })],
    ['short params_hash', JSON.stringify({ ...target, params_hash: 'a'.repeat(63) })],
    ['extra property', JSON.stringify({ ...target, extra: true })],
    [
      'repeated read_proxy_mint',
      [JSON.stringify(target), JSON.stringify({ ...target, service: 'db' })],
    ],
  ] as const)(
    'rejects invalid read_proxy_mint (%s) with invalid_request',
    async (_label, value) => {
      const { response, calls } = await mintReadProxy({
        [UTS_BROWSER_READ_PROXY_MINT_PARAM]: typeof value === 'string' ? value : [...value],
      });
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_request');
      expect(calls).toEqual([]);
    }
  );

  it.each([
    [UTS_KEYS_REVOKE_KID_SCOPE, { revoke_kid: `uts-token-07-${'C'.repeat(43)}` }],
    ['uts:pats.manage', {}],
  ] as const)(
    'rejects read_proxy_mint on non-read-proxy scope %s with invalid_request',
    async (scope, extraParams) => {
      const { response, calls } = await mintReadProxy(
        { ...extraParams, [UTS_BROWSER_READ_PROXY_MINT_PARAM]: JSON.stringify(target) },
        scope
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        error_description: 'read_proxy_mint names no other scope',
      });
      expect(calls).toEqual([]);
    }
  );

  it('still rejects a caller-supplied decision_binding on internal-read-proxy:staff.manage', async () => {
    const { response, calls } = await mintReadProxy({
      [UTS_BROWSER_READ_PROXY_MINT_PARAM]: JSON.stringify(target),
      decision_binding: JSON.stringify({ action: 'read_proxy_mint', ...target }),
    });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(calls).toEqual([]);
  });
});

describe('kilo-web method-add', () => {
  const METHOD_ADD = '/account/browser-sessions/method-add';
  const SEAL_KEY = new Uint8Array(32).fill(7);
  const GATE_PASS = '0b8f7f8e-3c1d-4a5b-9e2f-6d7c8b9a0e1f';
  const sealed = { sealKey: async () => ({ status: 'on' as const, key: SEAL_KEY }) };
  const opened = (expiresAt = new Date(Date.now() + 600_000)) =>
    fakeSessions({
      openMethodAdd: async () => ({
        outcome: 'opened',
        gatePassId: GATE_PASS,
        sessionId: SESSION_ID,
        accountId: SUBJECT,
        expiresAt,
      }),
    });
  const form = async (fields: Record<string, string>) =>
    formRequest(METHOD_ADD, {
      ...(await assertionFields(ISSUER)),
      session_handle: randomCredential(),
      ...fields,
    });

  it('opens the pass and answers a start URL whose handoff binds the pass, session, account, provider and page', async () => {
    const sessions = opened();
    const now = Date.now();
    const response = await call(
      await form({ provider: 'google', return_path: '/app-shell/connected-accounts' }),
      webDeps(sessions, { ...sealed, now: () => now })
    );
    expect(response.status).toBe(200);
    const body = BrowserSessionMethodAddSchema.parse(await response.json());
    expect(body.gate_pass).toBe(GATE_PASS);
    expect(body.expires_at).toBe(Math.floor((now + 120_000) / 1000));
    const start = new URL(body.link_start_url);
    expect(`${start.origin}${start.pathname}`).toBe(`${ISSUER}/signin/oauth/google/start`);
    expect(start.searchParams.get('intent')).toBe('link');
    const handoff = await openLinkHandoff(
      SEAL_KEY,
      start.searchParams.get('handoff') ?? '',
      'google',
      now
    );
    expect(handoff).toEqual({
      gatePassId: GATE_PASS,
      sessionId: SESSION_ID,
      accountId: SUBJECT,
      provider: 'google',
      returnPath: '/app-shell/connected-accounts',
      exp: now + 120_000,
    });
    // The handoff opens for its own provider only, and never with another key.
    expect(
      await openLinkHandoff(SEAL_KEY, start.searchParams.get('handoff') ?? '', 'github', now)
    ).toBeNull();
    expect(
      await openLinkHandoff(
        new Uint8Array(32),
        start.searchParams.get('handoff') ?? '',
        'google',
        now
      )
    ).toBeNull();
    expect(sessions.calls).toEqual([
      { method: 'openMethodAdd', input: expect.objectContaining({ provider: 'google' }) },
    ]);
  });

  it('returns to /connected-accounts when the caller names no page', async () => {
    const now = Date.now();
    const response = await call(
      await form({ provider: 'github' }),
      webDeps(opened(), { ...sealed, now: () => now })
    );
    const body = BrowserSessionMethodAddSchema.parse(await response.json());
    const handoff = await openLinkHandoff(
      SEAL_KEY,
      new URL(body.link_start_url).searchParams.get('handoff') ?? '',
      'github',
      now
    );
    expect(handoff?.returnPath).toBe('/connected-accounts');
  });

  it.each([
    [{ provider: 'workos' }],
    [{ provider: 'google', return_path: '//evil.example/x' }],
    [{ provider: 'google', return_path: 'https://evil.example/x' }],
    [{ provider: 'google', return_path: '/api/trpc' }],
    [{ provider: 'google', return_path: '/a/../b' }],
    [{}],
  ])('refuses %o before any statement', async fields => {
    const sessions = opened();
    const response = await call(await form(fields), webDeps(sessions, sealed));
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
    expect(sessions.calls).toEqual([]);
  });

  it('is not served without a seal key and answers 503 while the key is unavailable', async () => {
    const sessions = opened();
    const missing = await call(await form({ provider: 'google' }), webDeps(sessions));
    expect(missing.status).toBe(404);
    const unavailable = await call(
      await form({ provider: 'google' }),
      webDeps(sessions, { sealKey: async () => ({ status: 'unavailable' }) })
    );
    expect(unavailable.status).toBe(503);
    expect(sessions.calls).toEqual([]);
  });

  it('answers the statement’s refusal: invalid session, replayed assertion, held account', async () => {
    for (const [outcome, status] of [
      ['invalid_session', 401],
      ['temporarily_unavailable', 503],
    ] as const) {
      const sessions = fakeSessions({ openMethodAdd: async () => ({ outcome }) });
      const response = await call(await form({ provider: 'google' }), webDeps(sessions, sealed));
      expect(response.status).toBe(status);
    }
    const replay = fakeSessions({ openMethodAdd: async () => ({ outcome: 'assertion_replay' }) });
    const replayed = await call(await form({ provider: 'google' }), webDeps(replay, sealed));
    expect(await errorOf(replayed)).toBe('invalid_client');
  });
});
