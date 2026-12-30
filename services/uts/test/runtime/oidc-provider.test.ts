import { createExecutionContext } from 'cloudflare:test';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { shake256 } from '../../src/keys/shake256';
import {
  AuthorizationServerMetadataSchema,
  KILO_GATEWAY_INFERENCE_SCOPE,
  OIDC_WIRE_SCOPES,
  OpenIdProviderMetadataSchema,
  ProtectedResourceMetadataSchema,
  TokenResponseSchema,
  UTS_ACR_AAL1,
  UTS_ACR_AAL2,
  UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX,
  UTS_GRANT_TYPES,
  UTS_OPENID_EMAIL_SCOPE,
  UTS_OPENID_SCOPE,
  UTS_PATS_MANAGE_SCOPE,
  UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS,
  type TokenResponse,
} from '@kilocode/uts-contracts';
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import type { SignableClaims } from '../../src/keys/claims';
import { getSignerStub } from '../../src/dos/stubs';
import type { Env, UtsConfig } from '../../src/env';
import type { IssueCodeInput } from '../../src/grants/store';
import { handleRequest } from '../../src/http';
import type {
  AuthorizationApproval,
  AuthorizationHandoff,
  PendingAuthorization,
} from '../../src/oauth/authorize';
import { s256Challenge } from '../../src/oauth/pkce';
import { computeAtHash } from '../../src/token/mint';
import { handleOAuthRequest, type OAuthDeps } from '../../src/oauth/routes';
import {
  type UserinfoAccount,
  type UserinfoDeps,
  type UserinfoQuery,
  type UserinfoRead,
  handleUserinfo,
} from '../../src/oauth/userinfo';
import { shardAccessTokenKeys } from '../../src/signer-keys';
import { sealContinuation } from '../../src/signin/continuation-seal';
import { signInHandoff } from '../../src/signin/handoff';
import type { ThirdPartyClients } from '../../src/third-party/clients';
import { randomCredential } from '../../src/token/credentials';
import { idTokenClaims, idTokenSignerAccess } from '../../src/token/mint';
import { errorOf, fakeGrants, formRequest, minted, oauthDeps, storeFailure } from './oauth-support';
import { fakeSignIn } from './signin-support';
import { claims, fixtureRpcAuth, keySet } from './support';
import { config, env } from './test-env';

/**
 * The OpenID Provider (OIDC Core 1.0, OIDC Discovery 1.0) against the real signer objects and
 * key-set shards of the test pool, with recording stores in place of the identity store (test/db
 * runs the statements): discovery, the `openid email` code flow with its ID Token, the `prompt`
 * and `max_age` requests, and `/userinfo`.
 */

const ISSUER = config.endpoints.issuer;
const CLIENT_ID = 'https://client.example.com/oauth/client.json';
const REDIRECT = 'https://client.example.com/callback';
const OTHER_ORIGIN_REDIRECT = 'https://elsewhere.example.net/callback';
const LOOPBACK_REDIRECT = 'http://127.0.0.1/callback';
const PRIVATE_USE_REDIRECT = 'com.example.app:/callback';
const [PREREGISTERED_CLIENT_ID] = UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS;
const PREREGISTERED_REDIRECT = 'http://127.0.0.1:49152/callback';
const DYNAMIC_CLIENT_ID = `${UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX}00000000-0000-4000-8000-000000000001`;
const VERIFIER = 'verifier-of-at-least-43-unreserved-characters-for-pkce';
const ACCOUNT = 'oauth/oidc-runtime-user';
const EMAIL = 'ada@example.com';
const CONSENT_ID = crypto.randomUUID();
const FAMILY = crypto.randomUUID();
const REAUTH_KEY = new Uint8Array(32).fill(7);

const fetchMint = (request: Request, target: Env = env) =>
  handleRequest(request, target, createExecutionContext());

const call = async (request: Request, deps: OAuthDeps): Promise<Response> => {
  const response = await handleOAuthRequest(request, new URL(request.url).pathname, deps);
  if (response === null) throw new Error(`route not served: ${request.url}`);
  return response;
};

const locationOf = (response: Response): URL => {
  expect(response.status).toBe(302);
  return new URL(response.headers.get('Location') ?? '');
};

/**
 * A discovered (CIMD) client whose document lists an own-origin, a foreign, a loopback and a
 * private-use redirect URI.
 */
const cimdClients: ThirdPartyClients = async clientId => ({
  kind: 'client',
  client: {
    clientId,
    name: 'OIDC client',
    redirectUris: [REDIRECT, OTHER_ORIGIN_REDIRECT, LOOPBACK_REDIRECT, PRIVATE_USE_REDIRECT],
    authorizationCode: true,
    deviceGrant: false,
  },
});

const preregisteredClients: ThirdPartyClients = async clientId => ({
  kind: 'client',
  client: {
    clientId,
    name: 'oh-my-pi',
    redirectUris: [PREREGISTERED_REDIRECT],
    authorizationCode: true,
    deviceGrant: false,
  },
});

/**
 * A hand-off that records each pending request and approves it for a sign-in at `authTime` with
 * the methods `amr`.
 */
function approving(
  authTime: Date,
  seen: PendingAuthorization[] = [],
  amr: AuthorizationApproval['amr'] = ['passkey']
): AuthorizationHandoff {
  return async (_request, pending) => {
    seen.push(pending);
    return {
      status: 'approved',
      approval: {
        clientKind: 'third_party',
        accountId: ACCOUNT,
        browserSessionId: null,
        authTime,
        provenAuthTime: authTime,
        amr,
        orgId: null,
        consentId: CONSENT_ID,
      },
    };
  };
}

/** A hand-off that refuses as the sign-in pages do for `prompt=none` without a usable session. */
function refusing(
  error: 'login_required' | 'consent_required' | 'interaction_required',
  seen: PendingAuthorization[]
): AuthorizationHandoff {
  return async (_request, pending) => {
    seen.push(pending);
    return { status: 'refused', error };
  };
}

/** `deps` whose sign-in secrets carry the key that seals the OIDC re-auth cookie. */
function withReauthKey(deps: OAuthDeps): OAuthDeps {
  return {
    ...deps,
    secretDeps: async () => {
      const secret = await deps.secretDeps();
      return {
        ...secret,
        signIn: {
          ...secret.signIn,
          methods: { ...secret.signIn.methods, emailHashKey: REAUTH_KEY },
        },
      };
    },
  };
}

/** A hand-off that records each pending request and shows a sign-in page. */
function interacting(seen: PendingAuthorization[] = []): AuthorizationHandoff {
  return async (_request, pending) => {
    seen.push(pending);
    return { status: 'interaction', response: new Response('sign-in', { status: 200 }) };
  };
}

async function authorizeUrl(fields: Record<string, string>): Promise<string> {
  const url = new URL(`${ISSUER}/authorize`);
  url.search = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: await s256Challenge(VERIFIER),
    code_challenge_method: 'S256',
    state: 'oidc-state',
    nonce: 'n1',
    ...fields,
  }).toString();
  return url.toString();
}

/**
 * `scope=openid email kilo-gateway:inference&nonce=n1` through `/authorize` and `/token`, with a
 * grant store that keeps the code's nonce and answers the account's verified primary email. `amr`
 * is the UTS methods of the sign-in the code carries; the token endpoint runs under `tokenConfig`;
 * `signedResponseAlg` is what the store read from the client's metadata document.
 */
async function oidcSignIn(
  options: {
    amr?: readonly string[];
    tokenConfig?: UtsConfig;
    signedResponseAlg?: 'ES384';
    omitCombinedSigning?: boolean;
  } = {}
) {
  const {
    amr = ['passkey'],
    tokenConfig = config,
    signedResponseAlg,
    omitCombinedSigning = false,
  } = options;
  const authTime = new Date(Date.now() - 30_000);
  // The code row keeps the nonce `/authorize` stored; the exchange returns it, as the store does.
  let storedNonce: string | null = null;
  const grants = fakeGrants({
    issueCode: async input => {
      storedNonce = input.nonce ?? null;
      return { outcome: 'issued', orgRole: null };
    },
    exchangeCode: async () => ({
      outcome: 'issued',
      ...minted({
        subjectId: ACCOUNT,
        authTime,
        amr: [...amr],
        scopes: [KILO_GATEWAY_INFERENCE_SCOPE, UTS_OPENID_EMAIL_SCOPE],
        tokenIds: [crypto.randomUUID(), crypto.randomUUID()],
        oidc: {
          nonce: storedNonce,
          email: { address: EMAIL, verified: true },
          ...(signedResponseAlg === undefined ? {} : { signedResponseAlg }),
        },
      }),
      refreshExpiresAt: new Date(Date.now() + 600_000),
    }),
  });
  const seen: PendingAuthorization[] = [];
  const authorized = await call(
    new Request(await authorizeUrl({ scope: `openid email ${KILO_GATEWAY_INFERENCE_SCOPE}` })),
    oauthDeps(grants.access, { clients: cimdClients, handoff: approving(authTime, seen) })
  );
  const location = locationOf(authorized);
  const code = location.searchParams.get('code') ?? '';
  const tokenResponse = await call(
    formRequest('/token', {
      grant_type: UTS_GRANT_TYPES.authorizationCode,
      client_id: CLIENT_ID,
      code,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    }),
    oauthDeps(grants.access, {
      config: tokenConfig,
      signIdToken: idTokenSignerAccess(env, config),
      ...(omitCombinedSigning ? { signWithIdToken: undefined } : {}),
    })
  );
  expect(tokenResponse.status).toBe(200);
  const body: TokenResponse = TokenResponseSchema.parse(await tokenResponse.json());
  return { authTime, grants, seen, location, body };
}

/** An access token for the `uts` audience of the third-party client, signed by signer 3. */
async function accessToken(overrides: Partial<SignableClaims> = {}): Promise<string> {
  const result = await getSignerStub(env, config, 3).sign(
    claims({
      aud: 'uts',
      scope: UTS_OPENID_SCOPE,
      sub: ACCOUNT,
      client_id: CLIENT_ID,
      sid: FAMILY,
      ...overrides,
    }),
    fixtureRpcAuth('signer', 'sign', 3)
  );
  if (result.status !== 'signed') throw new Error(`signing failed: ${result.status}`);
  return result.token;
}

/** A store read that answers `account` and records each query. */
function recordingRead(account: UserinfoAccount) {
  const queries: UserinfoQuery[] = [];
  const read: UserinfoRead = async query => {
    queries.push(query);
    return account;
  };
  return { read, queries };
}

const unexpectedRead: UserinfoRead = async () => {
  throw new Error('unexpected userinfo read');
};

function userinfoDeps(read: UserinfoRead, overrides: Partial<UserinfoDeps> = {}): UserinfoDeps {
  return {
    config,
    keys: shardAccessTokenKeys(env, config),
    readUserinfo: read,
    nowSeconds: () => Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

function userinfoRequest(token: string | null, method = 'GET'): Request {
  return new Request(`${ISSUER}/userinfo`, {
    method,
    headers: {
      Origin: 'https://app.example.com',
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
    },
  });
}

describe('OIDC Discovery: /.well-known/openid-configuration', () => {
  const discoveryRequest = (init: RequestInit = {}) =>
    new Request(`${ISSUER}/.well-known/openid-configuration`, init);

  it('serves the RFC 8414 document plus the OpenID Provider members, with the wire scopes only', async () => {
    const response = await fetchMint(
      discoveryRequest({ headers: { Origin: 'https://a.example' } })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const document = OpenIdProviderMetadataSchema.parse(await response.json());
    expect(document).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      userinfo_endpoint: `${ISSUER}/userinfo`,
      jwks_uri: config.endpoints.jwksUri,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['ML-DSA-87', 'ES384', 'EdDSA'],
      request_parameter_supported: false,
      request_uri_parameter_supported: false,
      claims_parameter_supported: false,
      prompt_values_supported: ['none', 'login', 'consent', 'create'],
      acr_values_supported: [UTS_ACR_AAL1, UTS_ACR_AAL2],
      end_session_endpoint: `${ISSUER}/logout`,
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
    });
    expect(document.claims_supported).toEqual(
      expect.arrayContaining(['sub', 'nonce', 'at_hash', 'auth_time', 'email', 'email_verified'])
    );
    expect(document.claims_supported).toContain('acr');
    expect(document.claims_supported).toContain('sid');
    const scopes = document.scopes_supported ?? [];
    expect(scopes).toContain('openid');
    expect(scopes).toContain('email');
    expect(scopes).toContain(KILO_GATEWAY_INFERENCE_SCOPE);
    expect(scopes.filter(scope => scope === 'openid')).toHaveLength(1);
    expect(scopes.filter(scope => scope.startsWith('uts:openid'))).toEqual([]);

    // The RFC 8414 document is the same one, without the OpenID Provider members, and it too
    // lists the wire words instead of the internal scopes.
    const oauthResponse = await fetchMint(
      new Request(`${ISSUER}/.well-known/oauth-authorization-server`)
    );
    expect(oauthResponse.headers.get('Cache-Control')).toBe(response.headers.get('Cache-Control'));
    const oauthDocument = AuthorizationServerMetadataSchema.parse(await oauthResponse.json());
    expect(document).toMatchObject(oauthDocument);
    expect(oauthDocument).not.toHaveProperty('userinfo_endpoint');
    expect(oauthDocument).not.toHaveProperty('end_session_endpoint');
    expect(oauthDocument).not.toHaveProperty('prompt_values_supported');
    expect(oauthDocument.scopes_supported).toEqual(document.scopes_supported);
  });

  it('answers HEAD without a body, OPTIONS as a CORS preflight, and refuses other methods', async () => {
    const head = await fetchMint(discoveryRequest({ method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(head.headers.get('Access-Control-Allow-Origin')).toBe('*');

    const preflight = await fetchMint(
      discoveryRequest({
        method: 'OPTIONS',
        headers: { Origin: 'https://a.example', 'Access-Control-Request-Method': 'GET' },
      })
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, HEAD, OPTIONS');

    const post = await fetchMint(discoveryRequest({ method: 'POST' }));
    expect(post.status).toBe(405);
    expect(post.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');
  });

  it('answers a retryable 503 while the identity store is unbound, and still answers a preflight', async () => {
    const unprovisioned: Env = { ...env, IDENTITY_STORE: undefined };
    const unbound = await fetchMint(discoveryRequest(), unprovisioned);
    expect(unbound.status).toBe(503);
    expect(unbound.headers.get('Retry-After')).toBe('2');
    expect(await unbound.json()).toEqual({ error: 'temporarily_unavailable' });
    expect((await fetchMint(discoveryRequest({ method: 'OPTIONS' }), unprovisioned)).status).toBe(
      204
    );
  });
});

describe('OIDC authorization code flow', () => {
  it('maps openid email to uts:openid.email, returns it as access_token, and signs a verifiable ID Token', async () => {
    const { authTime, grants, seen, location, body } = await oidcSignIn();
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get('state')).toBe('oidc-state');
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(seen.map(pending => pending.oidc)).toEqual([{ promptNone: false, nonce: 'n1' }]);
    const issued = grants.calls[0]?.input as IssueCodeInput;
    expect(issued.scopes).toEqual([KILO_GATEWAY_INFERENCE_SCOPE, UTS_OPENID_EMAIL_SCOPE]);
    expect(issued.nonce).toBe('n1');

    // OIDC Core 3.1.3.3: the top-level token is the one `/userinfo` takes.
    // The response names it by the wire words the client sent; the token keeps the UTS scope.
    expect(body.scope).toBe('openid email');
    expect(body.issued_tokens.map(token => token.scope)).toEqual([
      'openid email',
      KILO_GATEWAY_INFERENCE_SCOPE,
    ]);
    expect(body.access_token).toBe(body.issued_tokens[0]?.access_token);
    expect(decodeJwt(body.access_token)).toMatchObject({
      aud: 'uts',
      scope: UTS_OPENID_EMAIL_SCOPE,
      sub: ACCOUNT,
      client_id: CLIENT_ID,
      amr: ['passkey'],
    });

    const idToken = body.id_token ?? '';
    expect(decodeProtectedHeader(idToken)).toMatchObject({ alg: 'ML-DSA-87', typ: 'JWT' });
    expect(decodeProtectedHeader(idToken).kid).toBe(decodeProtectedHeader(body.access_token).kid);
    const { payload } = await jwtVerify(idToken, createLocalJWKSet(await keySet()), {
      issuer: ISSUER,
      audience: CLIENT_ID,
      typ: 'JWT',
      algorithms: ['ML-DSA-87', 'EdDSA'],
    });
    // NIST FIPS 202 SHAKE256 reference vectors (empty string and "abc") confirm our implementation.
    expect(Buffer.from(shake256(new Uint8Array(), 32)).toString('hex')).toBe(
      '46b9dd2b0ba88d13233b3feb743eeb243fcd52ea62b81b82b50c27646ed5762f'
    );
    expect(Buffer.from(shake256(new TextEncoder().encode('abc'), 32)).toString('hex')).toBe(
      '483366601360a8771c6863080cc4114d8db44530f8f1e1ee4f94ea37e78b5739'
    );

    // ML-DSA-87: left 32 octets of SHAKE256(64 bytes) (OpenID Token Hash Algorithms, table 1).
    const digest = shake256(new TextEncoder().encode(body.access_token), 64);
    expect(payload).toEqual({
      iss: ISSUER,
      sub: ACCOUNT,
      aud: CLIENT_ID,
      iat: expect.any(Number),
      exp: expect.any(Number),
      auth_time: Math.floor(authTime.getTime() / 1000),
      amr: ['mfa', 'pop', 'user'],
      acr: UTS_ACR_AAL2,
      nonce: 'n1',
      sid: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      at_hash: Buffer.from(digest.subarray(0, 32)).toString('base64url'),
      email: EMAIL,
      email_verified: true,
    });
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBeGreaterThan(0);
    expect((payload.exp ?? 0) - (payload.iat ?? 0)).toBeLessThanOrEqual(600);

    // Distinct algorithm-matched at_hash outputs for ML-DSA-87 (SHAKE256) vs EdDSA (SHA-512).
    const mlHash = await computeAtHash(body.access_token, 'ML-DSA-87');
    const edHash = await computeAtHash(body.access_token, 'EdDSA');
    expect(mlHash).toBe(payload.at_hash);
    expect(edHash).not.toBe(mlHash);
    const sha512 = new Uint8Array(
      await crypto.subtle.digest('SHA-512', new TextEncoder().encode(body.access_token))
    );
    expect(edHash).toBe(Buffer.from(sha512.subarray(0, 32)).toString('base64url'));
  });

  it('keeps the OIDC flow working when the combined signer is absent', async () => {
    const { body } = await oidcSignIn({ omitCombinedSigning: true });
    const idToken = body.id_token ?? '';
    const { payload } = await jwtVerify(idToken, createLocalJWKSet(await keySet()), {
      issuer: ISSUER,
      audience: CLIENT_ID,
      typ: 'JWT',
      algorithms: ['ML-DSA-87', 'EdDSA'],
    });
    expect(payload.at_hash).toBe(await computeAtHash(body.access_token, 'ML-DSA-87'));
    expect(decodeProtectedHeader(idToken).kid).toBe(decodeProtectedHeader(body.access_token).kid);
  });

  it.each([false, true])(
    'signs the ID Token with ES384 and a SHA-384 at_hash for a client that opted in, and logs it (omitCombinedSigning=%s)',
    async omitCombinedSigning => {
      const logs = vi.spyOn(console, 'log');
      try {
        const { body } = await oidcSignIn({ signedResponseAlg: 'ES384', omitCombinedSigning });
        const idToken = body.id_token ?? '';
        const header = decodeProtectedHeader(idToken);
        expect(header).toMatchObject({ alg: 'ES384', typ: 'JWT' });
        expect(header.kid).toMatch(/^uts-oidc-\d{2}-/);
        const { payload } = await jwtVerify(idToken, createLocalJWKSet(await keySet()), {
          issuer: ISSUER,
          audience: CLIENT_ID,
          typ: 'JWT',
          algorithms: ['ES384'],
        });
        // OIDC Core 3.1.3.6: the leftmost 192 bits of the SHA-384 hash.
        const digest = new Uint8Array(
          await crypto.subtle.digest('SHA-384', new TextEncoder().encode(body.access_token))
        );
        expect(payload.at_hash).toBe(Buffer.from(digest.subarray(0, 24)).toString('base64url'));
        expect(payload.nonce).toBe('n1');
        // Only the ID Token changes: every access token keeps the token key.
        for (const token of body.issued_tokens) {
          const tokenHeader = decodeProtectedHeader(token.access_token);
          expect(tokenHeader.alg).toBe('ML-DSA-87');
          expect(tokenHeader.kid).toMatch(/^uts-token-/);
        }
        const legacyLines = () =>
          logs.mock.calls.filter(([line]) => String(line).includes('uts.oidc.legacy_alg_used'));
        expect(legacyLines()).toEqual([
          [
            JSON.stringify({
              event: 'uts.oidc.legacy_alg_used',
              tokenKind: 'id_token',
              alg: 'ES384',
              clientHost: 'client.example.com',
              clientRef: `sha256:${createHash('sha256').update(CLIENT_ID).digest('base64url')}`,
            }),
          ],
        ]);
        expect(String(legacyLines()[0]?.[0])).not.toContain(CLIENT_ID);
        logs.mockClear();
        await oidcSignIn({ omitCombinedSigning });
        expect(legacyLines()).toEqual([]);
      } finally {
        logs.mockRestore();
      }
    }
  );

  it('ignores the standard OIDC scopes UTS does not serve beside openid, and only there', async () => {
    const authorizeScope = async (scope: string) => {
      const grants = fakeGrants({
        issueCode: async () => ({ outcome: 'issued', orgRole: null }),
      });
      const response = await call(
        new Request(await authorizeUrl({ scope })),
        oauthDeps(grants.access, { clients: cimdClients, handoff: approving(new Date()) })
      );
      const issued = grants.calls[0]?.input as IssueCodeInput | undefined;
      return response.status === 302 ? issued?.scopes : await errorOf(response);
    };
    expect(await authorizeScope('openid profile email')).toEqual([UTS_OPENID_EMAIL_SCOPE]);
    expect(await authorizeScope('openid offline_access')).toEqual([UTS_OPENID_SCOPE]);
    expect(await authorizeScope(`address phone ${KILO_GATEWAY_INFERENCE_SCOPE} openid`)).toEqual([
      KILO_GATEWAY_INFERENCE_SCOPE,
      UTS_OPENID_SCOPE,
    ]);
    for (const scope of [
      'profile',
      `offline_access ${KILO_GATEWAY_INFERENCE_SCOPE}`,
      'profile email',
      'openid groups',
      `openid ${UTS_OPENID_EMAIL_SCOPE}`,
      'openid profile uts:not-a-scope',
      'openid profile profile',
    ]) {
      expect(await authorizeScope(scope), scope).toBe('invalid_scope');
    }
  });

  it('puts RFC 8176 values in the ID Token, omits amr when none applies, and keeps the UTS methods on access tokens', async () => {
    for (const [methods, expected] of [
      [['email_code', 'sso'], ['otp']],
      [
        ['email_link', 'passkey', 'device_grant'],
        ['mfa', 'otp', 'pop', 'user'],
      ],
      [['oauth'], undefined],
      [['legacy_session', 'sso'], undefined],
    ] as const) {
      const { body } = await oidcSignIn({ amr: methods });
      const label = methods.join(' ');
      const idToken = body.id_token ?? '';
      const { payload } = await jwtVerify(idToken, createLocalJWKSet(await keySet()), {
        issuer: ISSUER,
        audience: CLIENT_ID,
        typ: 'JWT',
        algorithms: ['ML-DSA-87', 'EdDSA'],
      });
      expect(payload.amr, label).toEqual(expected);
      expect(Object.hasOwn(payload, 'amr'), label).toBe(expected !== undefined);
      for (const token of body.issued_tokens) {
        expect(decodeJwt(token.access_token).amr, label).toEqual(methods);
      }
    }
  });

  it('states the proven authentication as auth_time, not the later creation of the session', async () => {
    const authTime = new Date();
    const provenAuthTime = new Date(authTime.getTime() - 90_000);
    const claimsWith = (oidc: { provenAuthTime?: Date }) =>
      idTokenClaims(
        config,
        CLIENT_ID,
        minted({ authTime, oidc: { nonce: null, email: null, ...oidc } }),
        'access-token',
        Math.floor(authTime.getTime() / 1000),
        'EdDSA'
      );
    expect((await claimsWith({ provenAuthTime })).auth_time).toBe(
      Math.floor(provenAuthTime.getTime() / 1000)
    );
    expect((await claimsWith({})).auth_time).toBe(Math.floor(authTime.getTime() / 1000));
  });

  it('returns prompt=none errors directly for third-party clients and redirects pre-registered ones', async () => {
    const redirects = [REDIRECT, OTHER_ORIGIN_REDIRECT, LOOPBACK_REDIRECT, PRIVATE_USE_REDIRECT];
    for (const error of ['login_required', 'consent_required', 'interaction_required'] as const) {
      for (const redirectUri of redirects) {
        const seen: PendingAuthorization[] = [];
        const grants = fakeGrants();
        const response = await call(
          new Request(
            await authorizeUrl({ scope: 'openid', prompt: 'none', redirect_uri: redirectUri })
          ),
          oauthDeps(grants.access, { clients: cimdClients, handoff: refusing(error, seen) })
        );
        const label = `${error} ${redirectUri}`;
        expect(response.status, label).toBe(400);
        expect(response.headers.get('Location'), label).toBeNull();
        expect(response.headers.get('Referrer-Policy'), label).toBe('no-referrer');
        expect(response.headers.get('Vary'), label).toBe('Accept, Sec-Fetch-Mode');
        expect(response.headers.get('Access-Control-Allow-Origin'), label).toBeNull();
        expect(response.headers.get('Set-Cookie'), label).toBeNull();
        expect(await errorOf(response), label).toBe(error);
        expect(
          seen.map(pending => pending.oidc?.promptNone),
          label
        ).toEqual([true]);
        expect(grants.calls, label).toEqual([]);
      }
    }

    const approvedGrants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const approved = await call(
      new Request(await authorizeUrl({ scope: 'openid', prompt: 'none' })),
      oauthDeps(approvedGrants.access, {
        clients: cimdClients,
        handoff: approving(new Date()),
      })
    );
    const approvedLocation = locationOf(approved);
    expect(approvedLocation.searchParams.get('code')).not.toBeNull();
    expect(approvedLocation.searchParams.get('state')).toBe('oidc-state');
    expect(approvedLocation.searchParams.get('iss')).toBe(ISSUER);
    expect(approvedLocation.searchParams.get('error')).toBeNull();

    const dynamicResponse = await call(
      new Request(
        await authorizeUrl({
          client_id: DYNAMIC_CLIENT_ID,
          scope: 'openid',
          prompt: 'none',
          redirect_uri: LOOPBACK_REDIRECT,
        })
      ),
      oauthDeps(fakeGrants().access, {
        clients: cimdClients,
        handoff: refusing('login_required', []),
      })
    );
    expect(dynamicResponse.status).toBe(400);
    expect(dynamicResponse.headers.get('Location')).toBeNull();
    expect(await errorOf(dynamicResponse)).toBe('login_required');

    const grants = fakeGrants();
    const registered = await call(
      new Request(
        await authorizeUrl({
          client_id: PREREGISTERED_CLIENT_ID,
          redirect_uri: PREREGISTERED_REDIRECT,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          prompt: 'none',
        })
      ),
      oauthDeps(grants.access, {
        clients: preregisteredClients,
        handoff: refusing('login_required', []),
      })
    );
    const location = locationOf(registered);
    expect(`${location.origin}${location.pathname}`).toBe(PREREGISTERED_REDIRECT);
    expect(location.searchParams.get('error')).toBe('login_required');
    expect(location.searchParams.get('state')).toBe('oidc-state');
    expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(location.searchParams.get('code')).toBeNull();
    expect(grants.calls).toEqual([]);
  });

  it('answers prompt=none login_required and consent_required with the same HTML page for browser navigations', async () => {
    const render = async (
      error: 'login_required' | 'consent_required',
      headers: Record<string, string>
    ): Promise<Response> =>
      await call(
        new Request(await authorizeUrl({ scope: 'openid', prompt: 'none' }), { headers }),
        oauthDeps(fakeGrants().access, { clients: cimdClients, handoff: refusing(error, []) })
      );
    const navigations: Record<string, string>[] = [
      { Accept: 'text/html' },
      { 'Sec-Fetch-Mode': 'navigate' },
    ];
    for (const headers of navigations) {
      const login = await render('login_required', headers);
      const consent = await render('consent_required', headers);
      for (const response of [login, consent]) {
        expect(response.status).toBe(400);
        expect(response.headers.get('Location')).toBeNull();
        expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
        expect(response.headers.get('Vary')).toBe('Accept, Sec-Fetch-Mode');
        expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
        expect(response.headers.get('Content-Type')).toContain('text/html');
      }
      const html = await login.text();
      expect(await consent.text()).toBe(html);
      expect(html).not.toContain('login_required');
      expect(html).not.toContain('consent_required');
    }

    const fetched = await render('login_required', {
      Accept: 'application/json',
      Origin: 'https://elsewhere.example.net',
    });
    expect(fetched.status).toBe(400);
    expect(fetched.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(await errorOf(fetched)).toBe('login_required');
  });

  it('stamps a sealed HttpOnly re-auth cookie for prompt=login and max_age=0 and ignores client-supplied fresh_after', async () => {
    const url = await authorizeUrl({ scope: 'openid', prompt: 'login' });

    // Without a configured server-side seal key, prompt=login fails closed with 503 instead of
    // using an isolate-local random key that would loop across Workers isolates.
    const unconfigured = await call(
      new Request(url),
      oauthDeps(fakeGrants().access, {
        clients: cimdClients,
        handoff: async () => ({
          status: 'interaction',
          response: new Response('sign-in', { status: 200 }),
        }),
      })
    );
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.headers.get('Retry-After')).toBe('2');

    const seenFirst: PendingAuthorization[] = [];
    const before = Date.now();
    const first = await call(
      new Request(url),
      withReauthKey(
        oauthDeps(fakeGrants().access, {
          clients: cimdClients,
          handoff: async (_request, pending) => {
            seenFirst.push(pending);
            return { status: 'interaction', response: new Response('sign-in', { status: 200 }) };
          },
        })
      )
    );
    expect(first.status).toBe(200);
    const setCookie = first.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain('__Host-uts_oidc_reauth=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('SameSite=Lax');
    const stamp = seenFirst[0]?.oidc?.freshAfterMs ?? 0;
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(Date.now());
    const cookiePair = setCookie.split(';')[0] ?? '';

    // Client-supplied `fresh_after` query parameter is ignored for both `prompt=login` and
    // `prompt=none&max_age=0`: an existing session from 2 minutes ago never satisfies them.
    const forgedLoginUrl = new URL(url);
    forgedLoginUrl.searchParams.set('fresh_after', String(Date.now() - 300_000));
    const forgedLogin = await call(
      new Request(forgedLoginUrl),
      withReauthKey(
        oauthDeps(fakeGrants().access, {
          clients: cimdClients,
          handoff: approving(new Date(Date.now() - 120_000)),
        })
      )
    );
    expect(locationOf(forgedLogin).searchParams.get('error')).toBe('access_denied');

    const forgedNoneUrl = new URL(
      await authorizeUrl({ scope: 'openid', prompt: 'none', max_age: '0' })
    );
    forgedNoneUrl.searchParams.set('fresh_after', String(Date.now() - 300_000));
    const forgedNone = await call(
      new Request(forgedNoneUrl),
      oauthDeps(fakeGrants().access, {
        clients: cimdClients,
        handoff: approving(new Date(Date.now() - 120_000)),
      })
    );
    expect(forgedNone.status).toBe(400);
    expect(forgedNone.headers.get('Location')).toBeNull();
    expect(forgedNone.headers.get('Set-Cookie')).toBeNull();
    expect(await errorOf(forgedNone)).toBe('login_required');

    // Returning with the sealed cookie still rejects a session older than the stamp.
    const seenStale: PendingAuthorization[] = [];
    const staleGrants = fakeGrants();
    const stale = await call(
      new Request(url, { headers: { Cookie: cookiePair } }),
      withReauthKey(
        oauthDeps(staleGrants.access, {
          clients: cimdClients,
          handoff: approving(new Date(stamp - 1_000), seenStale),
        })
      )
    );
    expect(locationOf(stale).searchParams.get('error')).toBe('access_denied');
    expect(seenStale.map(pending => pending.oidc)).toEqual([
      { promptNone: false, nonce: 'n1', freshAfterMs: stamp },
    ]);
    expect(staleGrants.calls).toEqual([]);

    // Returning with the sealed cookie and a fresh sign-in issues the code and clears the cookie.
    const freshGrants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const fresh = await call(
      new Request(url, { headers: { Cookie: cookiePair } }),
      withReauthKey(
        oauthDeps(freshGrants.access, {
          clients: cimdClients,
          handoff: approving(new Date(stamp + 1)),
        })
      )
    );
    expect(locationOf(fresh).searchParams.get('code')).not.toBeNull();
    expect(fresh.headers.get('Set-Cookie')).toContain('__Host-uts_oidc_reauth=;');
    expect(fresh.headers.get('Set-Cookie')).toContain('Max-Age=0');
    expect((freshGrants.calls[0]?.input as IssueCodeInput | undefined)?.scopes).toEqual([
      UTS_OPENID_SCOPE,
    ]);

    // `max_age=0` stamps the same sealed re-auth cookie on interaction.
    const zero = await call(
      new Request(await authorizeUrl({ scope: 'openid', max_age: '0' })),
      withReauthKey(
        oauthDeps(fakeGrants().access, {
          clients: cimdClients,
          handoff: async () => ({
            status: 'interaction',
            response: new Response('sign-in', { status: 200 }),
          }),
        })
      )
    );
    expect(zero.headers.get('Set-Cookie')).toContain('__Host-uts_oidc_reauth=');
  });

  it('starts prompt=create at the create page with a sealed re-auth stamp that no earlier session satisfies', async () => {
    const url = await authorizeUrl({ scope: 'openid', prompt: 'create' });
    const seen: PendingAuthorization[] = [];
    const before = Date.now();
    const shown = await call(
      new Request(url),
      withReauthKey(
        oauthDeps(fakeGrants().access, { clients: cimdClients, handoff: interacting(seen) })
      )
    );
    expect(shown.status).toBe(200);
    expect(await shown.text()).toBe('sign-in');
    const setCookie = shown.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain('__Host-uts_oidc_reauth=');
    expect(setCookie).toContain('HttpOnly');
    const stamp = seen[0]?.oidc?.freshAfterMs ?? 0;
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(seen.map(pending => pending.oidc)).toEqual([
      { promptNone: false, promptCreate: true, nonce: 'n1', freshAfterMs: stamp },
    ]);
    const cookiePair = setCookie.split(';')[0] ?? '';

    // A browser that already held a session never skips the account creation it was sent to.
    const staleGrants = fakeGrants();
    const stale = await call(
      new Request(url, { headers: { Cookie: cookiePair } }),
      withReauthKey(
        oauthDeps(staleGrants.access, {
          clients: cimdClients,
          handoff: approving(new Date(stamp - 1_000)),
        })
      )
    );
    expect(locationOf(stale).searchParams.get('error')).toBe('access_denied');
    expect(staleGrants.calls).toEqual([]);

    const createdGrants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const created = await call(
      new Request(url, { headers: { Cookie: cookiePair } }),
      withReauthKey(
        oauthDeps(createdGrants.access, {
          clients: cimdClients,
          handoff: approving(new Date(stamp + 1)),
        })
      )
    );
    expect(locationOf(created).searchParams.get('code')).not.toBeNull();
    expect(created.headers.get('Set-Cookie')).toContain('__Host-uts_oidc_reauth=;');
  });

  it('does not accept an unconsumed prompt=login re-auth stamp for prompt=create', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));
      const loginUrl = await authorizeUrl({ scope: 'openid', prompt: 'login' });
      const createUrl = await authorizeUrl({ scope: 'openid', prompt: 'create' });
      const loginSeen: PendingAuthorization[] = [];
      const first = await call(
        new Request(loginUrl),
        withReauthKey(
          oauthDeps(fakeGrants().access, { clients: cimdClients, handoff: interacting(loginSeen) })
        )
      );
      const loginCookie = first.headers.get('Set-Cookie')?.split(';', 1)[0] ?? '';
      expect(loginCookie).toContain('__Host-uts_oidc_reauth=');
      const loginStamp = loginSeen[0]?.oidc?.freshAfterMs ?? 0;
      expect(loginStamp).toBeGreaterThan(0);

      // Pick an authTime strictly after loginStamp and strictly before the prompt=create request's
      // own fresh timestamp: if prompt=create accepted loginCookie's unbound stamp, this approval
      // would issue a code instead of refusing and minting a fresh create-purpose stamp.
      const authTimeBetweenStamps = new Date(loginStamp + 500);
      vi.advanceTimersByTime(1_000);

      const seen: PendingAuthorization[] = [];
      const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
      const second = await call(
        new Request(createUrl, { headers: { Cookie: loginCookie } }),
        withReauthKey(
          oauthDeps(grants.access, {
            clients: cimdClients,
            handoff: approving(authTimeBetweenStamps, seen),
          })
        )
      );
      expect(second.status).toBe(302);
      expect(locationOf(second).searchParams.get('error')).toBe('access_denied');
      expect(seen[0]?.oidc?.promptCreate).toBe(true);
      expect(seen[0]?.oidc?.freshAfterMs ?? 0).toBeGreaterThan(authTimeBetweenStamps.getTime());

      // When the user lands on sign-in, prompt=create mints a fresh stamp cookie rather than
      // reusing or clearing the prompt=login stamp.
      const interactiveSeen: PendingAuthorization[] = [];
      const interactive = await call(
        new Request(createUrl, { headers: { Cookie: loginCookie } }),
        withReauthKey(
          oauthDeps(fakeGrants().access, {
            clients: cimdClients,
            handoff: interacting(interactiveSeen),
          })
        )
      );
      const createCookie = interactive.headers.get('Set-Cookie') ?? '';
      expect(createCookie).toContain('__Host-uts_oidc_reauth=');
      expect(createCookie).not.toContain('Max-Age=0');
      expect(interactiveSeen[0]?.oidc?.freshAfterMs ?? 0).toBeGreaterThan(loginStamp);
    } finally {
      vi.useRealTimers();
    }
  });

  it('completes prompt=create combined with acr_values=aal2 in one round trip', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-18T12:00:00.000Z'));
      const url = await authorizeUrl({
        scope: 'openid',
        prompt: 'create',
        acr_values: UTS_ACR_AAL2,
      });
      const firstSeen: PendingAuthorization[] = [];
      const first = await call(
        new Request(url),
        withReauthKey(
          oauthDeps(fakeGrants().access, {
            clients: cimdClients,
            handoff: interacting(firstSeen),
          })
        )
      );
      const cookie = first.headers.get('Set-Cookie')?.split(';', 1)[0] ?? '';
      expect(cookie).toContain('__Host-uts_oidc_reauth=');
      const firstStamp = firstSeen[0]?.oidc?.freshAfterMs ?? 0;
      expect(firstStamp).toBeGreaterThan(0);

      // Advance time past the sign-in authTime so both prompt=create and acr_values=aal2 must
      // read the same create-purpose stamp cookie; if stepUp looked for OIDC_REAUTH_PURPOSE,
      // stepUp.afterMs would reset to the later nowMs instead of matching firstStamp.
      const authTimeAfterFirstStamp = new Date(firstStamp + 500);
      vi.advanceTimersByTime(1_000);

      const secondSeen: PendingAuthorization[] = [];
      const createdGrants = fakeGrants({
        issueCode: async () => ({ outcome: 'issued', orgRole: null }),
      });
      const second = await call(
        new Request(url, { headers: { Cookie: cookie } }),
        withReauthKey(
          oauthDeps(createdGrants.access, {
            clients: cimdClients,
            handoff: approving(authTimeAfterFirstStamp, secondSeen),
          })
        )
      );
      expect(secondSeen[0]?.oidc?.freshAfterMs).toBe(firstStamp);
      expect(secondSeen[0]?.stepUp?.afterMs).toBe(firstStamp);
      expect(locationOf(second).searchParams.get('code')).not.toBeNull();
      expect(second.headers.get('Set-Cookie')).toContain('__Host-uts_oidc_reauth=;');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses prompt=create beside any other prompt value with a direct invalid_request', async () => {
    for (const prompt of [
      'none create',
      'create none',
      'create login',
      'consent create',
      'create create',
    ]) {
      const seen: PendingAuthorization[] = [];
      const grants = fakeGrants();
      const response = await call(
        new Request(await authorizeUrl({ scope: 'openid', prompt })),
        withReauthKey(
          oauthDeps(grants.access, { clients: cimdClients, handoff: interacting(seen) })
        )
      );
      expect(response.status, prompt).toBe(400);
      expect(response.headers.get('Location'), prompt).toBeNull();
      expect(await errorOf(response), prompt).toBe('invalid_request');
      expect(seen, prompt).toEqual([]);
      expect(grants.calls, prompt).toEqual([]);
    }
  });

  it('answers prompt=none dependency failures directly with their status codes for third-party clients', async () => {
    for (const redirectUri of [
      REDIRECT,
      OTHER_ORIGIN_REDIRECT,
      LOOPBACK_REDIRECT,
      PRIVATE_USE_REDIRECT,
    ]) {
      const retry = await call(
        new Request(
          await authorizeUrl({ scope: 'openid', prompt: 'none', redirect_uri: redirectUri })
        ),
        oauthDeps(fakeGrants().access, {
          clients: cimdClients,
          handoff: async () => ({ status: 'refused', error: 'temporarily_unavailable' }),
        })
      );
      const retryLabel = `temporarily_unavailable ${redirectUri}`;
      expect(retry.status, retryLabel).toBe(503);
      expect(retry.headers.get('Retry-After'), retryLabel).toBe('2');
      expect(retry.headers.get('Location'), retryLabel).toBeNull();
      expect(retry.headers.get('Referrer-Policy'), retryLabel).toBe('no-referrer');
      expect(retry.headers.get('Vary'), retryLabel).toBe('Accept, Sec-Fetch-Mode');
      expect(await retry.json(), retryLabel).toMatchObject({
        error: 'temporarily_unavailable',
        error_description: 'the authorization service is temporarily unavailable',
      });

      const fatal = await call(
        new Request(
          await authorizeUrl({ scope: 'openid', prompt: 'none', redirect_uri: redirectUri })
        ),
        oauthDeps(fakeGrants().access, {
          clients: cimdClients,
          handoff: async () => ({ status: 'refused', error: 'server_error' }),
        })
      );
      const fatalLabel = `server_error ${redirectUri}`;
      expect(fatal.status, fatalLabel).toBe(500);
      expect(fatal.headers.get('Location'), fatalLabel).toBeNull();
      expect(fatal.headers.get('Referrer-Policy'), fatalLabel).toBe('no-referrer');
      expect(fatal.headers.get('Vary'), fatalLabel).toBe('Accept, Sec-Fetch-Mode');
      expect(await fatal.json(), fatalLabel).toMatchObject({ error: 'server_error' });
    }
  });

  it('forwards an explicit prompt=none temporarily_unavailable description to third-party clients', async () => {
    const description = 'sign-in is temporarily unavailable while keys rotate';
    const response = await call(
      new Request(await authorizeUrl({ scope: 'openid', prompt: 'none', redirect_uri: REDIRECT })),
      oauthDeps(fakeGrants().access, {
        clients: cimdClients,
        handoff: async () => ({
          status: 'refused',
          error: 'temporarily_unavailable',
          description,
        }),
      })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(response.headers.get('Location')).toBeNull();
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Vary')).toBe('Accept, Sec-Fetch-Mode');
    expect(await response.json()).toMatchObject({
      error: 'temporarily_unavailable',
      error_description: description,
    });
  });

  it('refuses a sign-in older than max_age and approves a recent one', async () => {
    const seen: PendingAuthorization[] = [];
    const before = Date.now();
    const staleGrants = fakeGrants();
    const stale = await call(
      new Request(await authorizeUrl({ scope: 'openid', max_age: '60' })),
      oauthDeps(staleGrants.access, {
        clients: cimdClients,
        handoff: approving(new Date(Date.now() - 120_000), seen),
      })
    );
    expect(locationOf(stale).searchParams.get('error')).toBe('access_denied');
    expect(staleGrants.calls).toEqual([]);
    const freshAfterMs = seen[0]?.oidc?.freshAfterMs ?? 0;
    expect(freshAfterMs).toBeGreaterThanOrEqual(before - 60_000);
    expect(freshAfterMs).toBeLessThanOrEqual(Date.now() - 60_000);

    const recentGrants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const recent = await call(
      new Request(await authorizeUrl({ scope: 'openid', max_age: '60' })),
      oauthDeps(recentGrants.access, {
        clients: cimdClients,
        handoff: approving(new Date(Date.now() - 10_000)),
      })
    );
    expect(locationOf(recent).searchParams.get('code')).not.toBeNull();
  });

  it('completes max_age=10 after one fresh sign-in, however long the consent page is read', async () => {
    const t0 = Date.now();
    const url = await authorizeUrl({ scope: 'openid', max_age: '10' });
    const sessionCookie = `__Host-uts_session=${randomCredential()}`;
    let authTime = new Date(t0 - 60_000);
    const store = fakeSignIn({
      readSession: async () => ({
        sessionId: crypto.randomUUID(),
        accountId: ACCOUNT,
        amr: ['passkey'],
        authTime,
        provenAuthTime: authTime,
      }),
    });
    const consentPage = 'consent page';
    // The sign-in pages' own hand-off decides freshness; the consent step approves its POST.
    const handoff = signInHandoff(store.deps, async (request, _pending, session) =>
      request.method === 'POST'
        ? {
            status: 'approved',
            approval: {
              clientKind: 'third_party',
              accountId: session.accountId,
              browserSessionId: null,
              authTime: session.authTime,
              provenAuthTime: session.provenAuthTime,
              amr: session.amr,
              orgId: null,
              consentId: CONSENT_ID,
            },
          }
        : { status: 'interaction', response: new Response(consentPage) }
    );
    const at = async (offsetMs: number, method: 'GET' | 'POST', cookies: string[]) => {
      const grants = fakeGrants({
        issueCode: async () => ({ outcome: 'issued', orgRole: null }),
      });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(t0 + offsetMs);
      try {
        return await call(
          new Request(url, {
            method,
            headers: {
              Cookie: [sessionCookie, ...cookies].join('; '),
              ...(method === 'POST'
                ? { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' }
                : {}),
            },
            ...(method === 'POST' ? { body: 'decision=approve' } : {}),
          }),
          withReauthKey(oauthDeps(grants.access, { clients: cimdClients, handoff }))
        );
      } finally {
        clock.mockRestore();
      }
    };

    // The minute-old session is stale: the sign-in page, with the sealed stamp.
    const stale = await at(0, 'GET', []);
    expect(stale.status).toBe(200);
    expect(await stale.text()).not.toBe(consentPage);
    const stamp = stale.headers.get('Set-Cookie')?.split(';', 1)[0] ?? '';
    expect(stamp).toMatch(/^__Host-uts_oidc_reauth=./);

    // The stamp alone proves nothing: the same old session signs in again.
    expect(await (await at(1_000, 'GET', [stamp])).text()).not.toBe(consentPage);

    authTime = new Date(t0 + 5_000);
    expect(await (await at(6_000, 'GET', [stamp])).text()).toBe(consentPage);
    const approved = await at(65_000, 'POST', [stamp]);
    expect(locationOf(approved).searchParams.get('code')).not.toBeNull();
    expect(approved.headers.get('Set-Cookie')).toContain('__Host-uts_oidc_reauth=;');

    // Without the stamp the sign-in is only a minute-old one.
    const unstamped = await at(65_000, 'POST', []);
    expect(unstamped.status).toBe(200);
    expect(unstamped.headers.get('Location')).toBeNull();
  });

  it('clears the sealed max_age re-auth cookie when consent is denied', async () => {
    const t0 = Date.now();
    const url = await authorizeUrl({ scope: 'openid', max_age: '10' });
    const sessionCookie = `__Host-uts_session=${randomCredential()}`;
    let authTime = new Date(t0 - 60_000);
    const store = fakeSignIn({
      readSession: async () => ({
        sessionId: crypto.randomUUID(),
        accountId: ACCOUNT,
        amr: ['passkey'],
        authTime,
        provenAuthTime: authTime,
      }),
    });
    const handoff = signInHandoff(store.deps, async request =>
      request.method === 'POST'
        ? { status: 'denied' }
        : { status: 'interaction', response: new Response('consent page') }
    );
    const at = async (offsetMs: number, method: 'GET' | 'POST', cookies: string[]) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(t0 + offsetMs);
      try {
        return await call(
          new Request(url, {
            method,
            headers: {
              Cookie: [sessionCookie, ...cookies].join('; '),
              ...(method === 'POST'
                ? { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' }
                : {}),
            },
            ...(method === 'POST' ? { body: 'decision=deny' } : {}),
          }),
          withReauthKey(oauthDeps(fakeGrants().access, { clients: cimdClients, handoff }))
        );
      } finally {
        clock.mockRestore();
      }
    };

    const stale = await at(0, 'GET', []);
    const stamp = stale.headers.get('Set-Cookie')?.split(';', 1)[0] ?? '';
    expect(stamp).toMatch(/^__Host-uts_oidc_reauth=./);

    authTime = new Date(t0 + 5_000);
    const denied = await at(65_000, 'POST', [stamp]);
    expect(locationOf(denied).searchParams.get('error')).toBe('access_denied');
    expect(denied.headers.get('Set-Cookie')).toContain('__Host-uts_oidc_reauth=;');
  });

  it.each<[string, Record<string, string>]>([
    ['prompt=login', { prompt: 'login' }],
    ['a longer max_age', { max_age: '300' }],
    ['prompt=login with a longer max_age', { prompt: 'login', max_age: '300' }],
  ])('never relaxes max_age=10 by a stamp of %s under the same challenge', async (_name, other) => {
    const t0 = Date.now();
    const show = async (at: number, fields: Record<string, string>, cookie: string | null) => {
      const seen: PendingAuthorization[] = [];
      const request = new Request(await authorizeUrl({ scope: 'openid', ...fields }), {
        headers: cookie === null ? {} : { Cookie: cookie },
      });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
      try {
        const response = await call(
          request,
          withReauthKey(
            oauthDeps(fakeGrants().access, { clients: cimdClients, handoff: interacting(seen) })
          )
        );
        const stamp = response.headers.get('Set-Cookie')?.split(';', 1)[0] ?? '';
        return { stamp, freshAfterMs: seen[0]?.oidc?.freshAfterMs };
      } finally {
        clock.mockRestore();
      }
    };
    const { stamp } = await show(t0, other, null);
    expect(stamp).toMatch(/^__Host-uts_oidc_reauth=./);
    expect((await show(t0 + 60_000, { max_age: '10' }, stamp)).freshAfterMs).toBe(t0 + 50_000);
    // Beside prompt=login too: the earlier demand did not name this max_age.
    const both = await show(t0 + 60_000, { prompt: 'login', max_age: '10' }, stamp);
    expect(both.freshAfterMs).toBe(t0 + 60_000);
  });

  it('keeps a session within max_age usable when the stamp of the same request is newer', async () => {
    const url = await authorizeUrl({
      scope: 'openid',
      max_age: '3600',
      acr_values: UTS_ACR_AAL2,
    });
    const shown = await call(
      new Request(url),
      withReauthKey(
        oauthDeps(fakeGrants().access, { clients: cimdClients, handoff: interacting() })
      )
    );
    const stamp = shown.headers.get('Set-Cookie')?.split(';', 1)[0] ?? '';
    const grants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const approved = await call(
      new Request(url, { headers: { Cookie: stamp } }),
      withReauthKey(
        oauthDeps(grants.access, {
          clients: cimdClients,
          handoff: approving(new Date(Date.now() - 600_000)),
        })
      )
    );
    expect(locationOf(approved).searchParams.get('code')).not.toBeNull();
  });

  it('rejects unsupported response_mode with HTTP 400 directly and accepts response_mode=query', async () => {
    for (const mode of ['form_post', 'fragment']) {
      const refused = await call(
        new Request(await authorizeUrl({ scope: 'openid', response_mode: mode })),
        oauthDeps(fakeGrants().access, {
          clients: cimdClients,
          handoff: approving(new Date()),
        })
      );
      expect(refused.status, mode).toBe(400);
      expect(await errorOf(refused), mode).toBe('invalid_request');
    }

    const okGrants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const ok = await call(
      new Request(await authorizeUrl({ scope: 'openid', response_mode: 'query' })),
      oauthDeps(okGrants.access, {
        clients: cimdClients,
        handoff: approving(new Date()),
      })
    );
    expect(locationOf(ok).searchParams.get('code')).not.toBeNull();
  });

  it('refuses request and request_uri parameters with OIDC Core 6.1/6.2 error codes', async () => {
    const withRequest = await call(
      new Request(await authorizeUrl({ scope: 'openid', request: 'eyJhbGciOiJub25lIn0.e30.' })),
      oauthDeps(fakeGrants().access, {
        clients: cimdClients,
        handoff: approving(new Date()),
      })
    );
    expect(withRequest.status).toBe(400);
    expect(await errorOf(withRequest)).toBe('request_not_supported');

    const withRequestUri = await call(
      new Request(
        await authorizeUrl({ scope: 'openid', request_uri: 'https://client.example.com/req.jwt' })
      ),
      oauthDeps(fakeGrants().access, {
        clients: cimdClients,
        handoff: approving(new Date()),
      })
    );
    expect(withRequestUri.status).toBe(400);
    expect(await errorOf(withRequestUri)).toBe('request_uri_not_supported');
  });

  it('answers a retryable failure when a signer of the previous release refuses the ES384 at_hash', async () => {
    const stub = { signIdToken: async () => ({ status: 'refused', reason: 'invalid_claims' }) };
    const previous = { ...env, UTS_SIGNER_DO: { getByName: () => stub } } as unknown as Env;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const iat = Math.floor(Date.now() / 1000);
      const sign = (options?: { alg: 'ES384' | 'ML-DSA-87' }) =>
        idTokenSignerAccess(previous, config)(
          FAMILY,
          {
            iss: ISSUER,
            sub: ACCOUNT,
            aud: CLIENT_ID,
            iat,
            exp: iat + 300,
            auth_time: iat - 60,
            amr: ['mfa', 'pop', 'user'],
            at_hash: 'A'.repeat(32),
          },
          options
        );
      expect(await sign({ alg: 'ES384' })).toEqual({ status: 'unavailable' });
      const refused = { status: 'misconfigured', reason: 'invalid_claims' };
      expect(await sign({ alg: 'ML-DSA-87' })).toEqual(refused);
      expect(await sign()).toEqual(refused);
    } finally {
      errors.mockRestore();
    }
  });

  it('refuses only the OIDC scopes of a client whose document names an unserved ID Token algorithm', async () => {
    const clients: ThirdPartyClients = async (clientId, address) => {
      const resolved = await cimdClients(clientId, address);
      return resolved.kind === 'client'
        ? { kind: 'client', client: { ...resolved.client, idTokenAlgUnserved: true } }
        : resolved;
    };
    const seen: PendingAuthorization[] = [];
    const authorize = async (scope: string) =>
      await call(
        new Request(await authorizeUrl({ scope })),
        oauthDeps(fakeGrants().access, { clients, handoff: interacting(seen) })
      );

    expect((await authorize(KILO_GATEWAY_INFERENCE_SCOPE)).status).toBe(200);
    expect(seen).toHaveLength(1);

    for (const scope of ['openid', `openid email ${KILO_GATEWAY_INFERENCE_SCOPE}`]) {
      const refused = await authorize(scope);
      expect(refused.status).toBe(400);
      expect(await errorOf(refused)).toBe('invalid_scope');
    }
    expect(seen).toHaveLength(1);
  });
});

describe('id_token_hint at /authorize', () => {
  /** An ID Token UTS signed for `aud`, as `/token` returns it. */
  async function hintFor(sub: string, aud = CLIENT_ID): Promise<string> {
    const iat = Math.floor(Date.now() / 1000);
    const signed = await idTokenSignerAccess(env, config)(crypto.randomUUID(), {
      iss: ISSUER,
      sub,
      aud,
      iat,
      exp: iat + 300,
      auth_time: iat - 60,
      at_hash: 'A'.repeat(43),
    });
    if (signed.status !== 'signed') throw new Error(`signing failed: ${signed.status}`);
    return signed.token;
  }

  const issuing = () =>
    fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });

  async function authorizeAs(
    fields: Record<string, string>,
    handoff: AuthorizationHandoff,
    overrides: Partial<OAuthDeps> = {}
  ) {
    const grants = issuing();
    const response = await call(
      new Request(await authorizeUrl({ scope: 'openid', ...fields })),
      withReauthKey(oauthDeps(grants.access, { clients: cimdClients, handoff, ...overrides }))
    );
    return { response, issued: grants.calls.map(({ method }) => method) };
  }

  it('issues a code only to the hinted user', async () => {
    const own = await hintFor(ACCOUNT);
    const other = await hintFor('oauth/another-user');
    for (const [prompt, error] of [
      ['none', 'login_required'],
      ['consent', 'access_denied'],
    ]) {
      const matching = await authorizeAs({ id_token_hint: own, prompt }, approving(new Date()));
      expect(locationOf(matching.response).searchParams.get('code'), prompt).not.toBeNull();
      expect(matching.issued, prompt).toEqual(['issueCode']);

      const mismatched = await authorizeAs({ id_token_hint: other, prompt }, approving(new Date()));
      if (prompt === 'none') {
        expect(mismatched.response.status, prompt).toBe(400);
        expect(mismatched.response.headers.get('Location'), prompt).toBeNull();
        expect(await errorOf(mismatched.response), prompt).toBe(error);
      } else {
        expect(locationOf(mismatched.response).searchParams.get('error'), prompt).toBe(error);
      }
      expect(mismatched.issued, prompt).toEqual([]);
    }
  });

  it('carries the hint through the sign-in pages as a short value bound to the request', async () => {
    const receivedAt = Date.now();
    const seen: PendingAuthorization[] = [];
    let shown: Request | undefined;
    const { response } = await authorizeAs(
      { id_token_hint: await hintFor(ACCOUNT), scope: 'openid email' },
      async (request, pending) => {
        shown = request;
        return await interacting(seen)(request, pending);
      }
    );
    expect(response.status).toBe(200);
    expect(seen[0]?.oidc?.hintedUser?.subject).toBe(ACCOUNT);
    const stamp = seen[0]?.oidc?.hintedUser?.receivedAtMs ?? 0;
    expect(stamp).toBeGreaterThanOrEqual(receivedAt);
    const sealed = new URL(shown?.url ?? '').searchParams.get('id_token_hint') ?? '';
    expect(sealed).toMatch(/^uts-hint\.[A-Za-z0-9_-]+$/);
    // A sign-in's return path holds at most 4096 characters.
    expect((shown?.url ?? '').length).toBeLessThan(4096);

    // The page returns with it: the same user, and the time the request first arrived.
    const withHint = { id_token_hint: sealed, scope: 'email openid' };
    const returned = await authorizeAs(withHint, interacting(seen));
    expect(returned.response.status).toBe(200);
    expect(seen[1]?.oidc?.hintedUser).toEqual({ subject: ACCOUNT, receivedAtMs: stamp });

    const malformed = await sealContinuation(REAUTH_KEY, 'uts.oidc.id_token_hint.v1', '{');
    const invalidHintCases: Record<string, string>[] = [
      { ...withHint, code_challenge: await s256Challenge(`other-${VERIFIER}`) },
      { ...withHint, redirect_uri: OTHER_ORIGIN_REDIRECT },
      { ...withHint, scope: 'openid' },
      { ...withHint, id_token_hint: `${sealed.slice(0, -4)}AAAA` },
      { ...withHint, id_token_hint: `uts-hint.${malformed}` },
    ];
    for (const fields of invalidHintCases) {
      const refused = await authorizeAs(fields, interacting(seen));
      expect(refused.response.status).toBe(400);
      expect(await errorOf(refused.response)).toBe('invalid_request');
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(stamp + 600_001);
    try {
      const expired = await authorizeAs(withHint, interacting(seen));
      expect(expired.response.status).toBe(400);
      expect(await errorOf(expired.response)).toBe('invalid_request');
    } finally {
      clock.mockRestore();
    }
    expect(seen).toHaveLength(2);
  });

  it('refuses a hint UTS did not issue to this client, before the hand-off', async () => {
    const hint = await hintFor(ACCOUNT);
    const [header, , signature] = hint.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ iss: ISSUER, sub: 'oauth/victim', aud: CLIENT_ID })
    ).toString('base64url');
    const seen: PendingAuthorization[] = [];
    for (const value of [
      'not-a-token',
      `${header}.${forgedPayload}.${signature}`,
      await hintFor(ACCOUNT, 'https://other.example.com/oauth/client.json'),
    ]) {
      const { response } = await authorizeAs(
        { id_token_hint: value, prompt: 'none' },
        approving(new Date(), seen)
      );
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_request');
    }
    const repeated = await call(
      new Request(
        `${await authorizeUrl({ scope: 'openid', id_token_hint: hint })}&id_token_hint=${hint}`
      ),
      withReauthKey(
        oauthDeps(fakeGrants().access, {
          clients: cimdClients,
          handoff: approving(new Date(), seen),
        })
      )
    );
    expect(await errorOf(repeated)).toBe('invalid_request');
    expect(seen).toEqual([]);
  });

  it('never ignores a hint it cannot check', async () => {
    const hint = await hintFor(ACCOUNT);
    const approve = approving(new Date());
    const retired: Partial<OAuthDeps> = { signerKeys: async () => ({ status: 'unknown' }) };
    const silent = await authorizeAs({ id_token_hint: hint, prompt: 'none' }, approve, retired);
    expect(silent.response.status).toBe(400);
    expect(silent.response.headers.get('Location')).toBeNull();
    expect(await errorOf(silent.response)).toBe('login_required');
    const interactive = await authorizeAs({ id_token_hint: hint }, approve, retired);
    expect(interactive.response.status).toBe(400);
    expect(await errorOf(interactive.response)).toBe('invalid_request');

    const down = await authorizeAs({ id_token_hint: hint }, approve, {
      signerKeys: async () => ({ status: 'unavailable' }),
    });
    expect(down.response.status).toBe(503);
    expect(down.response.headers.get('Retry-After')).toBe('2');
  });
});

describe('RFC 9470 acr_values at /authorize', () => {
  const reauthKey = new Uint8Array(32).fill(9);
  const withReauthKey = (deps: OAuthDeps): OAuthDeps => ({
    ...deps,
    secretDeps: async () => {
      const secret = await deps.secretDeps();
      return {
        ...secret,
        signIn: {
          ...secret.signIn,
          methods: { ...secret.signIn.methods, emailHashKey: reauthKey },
        },
      };
    },
  });
  const interaction: AuthorizationHandoff = async () => ({
    status: 'interaction',
    response: new Response('sign-in', { status: 200 }),
  });

  it('refuses a malformed or repeated acr_values, and one naming no offered level, before any hand-off', async () => {
    const unmet = await call(
      new Request(
        await authorizeUrl({
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          acr_values: 'urn:example:acr:gold urn:mace:incommon:iap:silver',
        })
      ),
      oauthDeps(fakeGrants().access, { clients: cimdClients })
    );
    // A third-party request has not been approved yet, so the refusal is shown, never redirected.
    expect(unmet.status).toBe(400);
    expect(unmet.headers.get('Location')).toBeNull();
    expect(await errorOf(unmet)).toBe('unmet_authentication_requirements');

    const malformed = await call(
      new Request(
        await authorizeUrl({
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          acr_values: `${UTS_ACR_AAL2}  ${UTS_ACR_AAL1}`,
        })
      ),
      oauthDeps(fakeGrants().access, { clients: cimdClients })
    );
    expect(malformed.status).toBe(400);
    expect(await errorOf(malformed)).toBe('invalid_request');

    const repeatedUrl = new URL(
      await authorizeUrl({ scope: KILO_GATEWAY_INFERENCE_SCOPE, acr_values: UTS_ACR_AAL2 })
    );
    repeatedUrl.searchParams.append('acr_values', UTS_ACR_AAL1);
    const repeated = await call(
      new Request(repeatedUrl),
      oauthDeps(fakeGrants().access, { clients: cimdClients })
    );
    expect(repeated.status).toBe(400);
    expect(await errorOf(repeated)).toBe('invalid_request');
  });

  it('approves any sign-in for an aal1 request, with no step-up and no re-auth cookie', async () => {
    const seen: PendingAuthorization[] = [];
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const response = await call(
      new Request(
        await authorizeUrl({
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          acr_values: `${UTS_ACR_AAL2} ${UTS_ACR_AAL1}`,
        })
      ),
      oauthDeps(grants.access, {
        clients: cimdClients,
        handoff: approving(new Date(Date.now() - 3_600_000), seen, ['oauth']),
      })
    );
    expect(locationOf(response).searchParams.get('code')).not.toBeNull();
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(seen.map(pending => pending.stepUp)).toEqual([undefined]);
  });

  it('steps an aal2 request up once, answers unmet_authentication_requirements to a newer sign-in that misses it, and issues a code for a passkey', async () => {
    const url = await authorizeUrl({
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      acr_values: UTS_ACR_AAL2,
    });

    // The step-up stamp needs the server-side seal key; without it the request fails closed.
    const unconfigured = await call(
      new Request(url),
      oauthDeps(fakeGrants().access, { clients: cimdClients, handoff: interaction })
    );
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.headers.get('Retry-After')).toBe('2');

    const seenFirst: PendingAuthorization[] = [];
    const before = Date.now();
    const first = await call(
      new Request(url),
      withReauthKey(
        oauthDeps(fakeGrants().access, {
          clients: cimdClients,
          handoff: async (request, pending) => {
            seenFirst.push(pending);
            return interaction(request, pending);
          },
        })
      )
    );
    expect(first.status).toBe(200);
    const setCookie = first.headers.get('Set-Cookie') ?? '';
    expect(setCookie).toContain('__Host-uts_oidc_reauth=');
    expect(setCookie).toContain('HttpOnly');
    const stamp = seenFirst[0]?.stepUp?.afterMs ?? 0;
    expect(seenFirst[0]?.stepUp?.acr).toBe(UTS_ACR_AAL2);
    expect(stamp).toBeGreaterThanOrEqual(before);
    expect(stamp).toBeLessThanOrEqual(Date.now());
    const cookiePair = setCookie.split(';')[0] ?? '';

    // Back from the sign-in page with a newer sign-in that is still no passkey: no code.
    const seenWeak: PendingAuthorization[] = [];
    const weakGrants = fakeGrants();
    const weak = await call(
      new Request(url, { headers: { Cookie: cookiePair } }),
      withReauthKey(
        oauthDeps(weakGrants.access, {
          clients: cimdClients,
          handoff: approving(new Date(stamp + 1), seenWeak, ['oauth']),
        })
      )
    );
    const refused = locationOf(weak);
    expect(`${refused.origin}${refused.pathname}`).toBe(REDIRECT);
    expect(refused.searchParams.get('error')).toBe('unmet_authentication_requirements');
    expect(refused.searchParams.get('state')).toBe('oidc-state');
    expect(refused.searchParams.get('iss')).toBe(ISSUER);
    expect(refused.searchParams.get('code')).toBeNull();
    expect(seenWeak.map(pending => pending.stepUp)).toEqual([
      { acr: UTS_ACR_AAL2, afterMs: stamp },
    ]);
    expect(weakGrants.calls).toEqual([]);

    // A passkey reaches the level: the code is issued and the re-auth cookie cleared.
    const passkeyGrants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const passkey = await call(
      new Request(url, { headers: { Cookie: cookiePair } }),
      withReauthKey(
        oauthDeps(passkeyGrants.access, {
          clients: cimdClients,
          handoff: approving(new Date(stamp + 1), [], ['oauth', 'passkey']),
        })
      )
    );
    expect(locationOf(passkey).searchParams.get('code')).not.toBeNull();
    expect(passkey.headers.get('Set-Cookie')).toContain('Max-Age=0');
    expect((passkeyGrants.calls[0]?.input as IssueCodeInput | undefined)?.amr).toEqual([
      'oauth',
      'passkey',
    ]);
  });

  it('asks a prompt=none aal2 request for a step-up at once, without the seal key or a cookie', async () => {
    const seen: PendingAuthorization[] = [];
    const before = Date.now();
    const response = await call(
      new Request(
        await authorizeUrl({ scope: 'openid', prompt: 'none', acr_values: UTS_ACR_AAL2 })
      ),
      oauthDeps(fakeGrants().access, {
        clients: cimdClients,
        handoff: refusing('login_required', seen),
      })
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
    expect(await errorOf(response)).toBe('login_required');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(seen[0]?.stepUp?.acr).toBe(UTS_ACR_AAL2);
    expect(seen[0]?.stepUp?.afterMs).toBeGreaterThanOrEqual(before);
  });

  it('returns prompt=none unmet_authentication_requirements directly for third-party clients', async () => {
    const future = new Date(Date.now() + 60_000);
    for (const redirectUri of [
      REDIRECT,
      OTHER_ORIGIN_REDIRECT,
      LOOPBACK_REDIRECT,
      PRIVATE_USE_REDIRECT,
    ]) {
      const grants = fakeGrants();
      const response = await call(
        new Request(
          await authorizeUrl({
            scope: 'openid',
            prompt: 'none',
            acr_values: UTS_ACR_AAL2,
            redirect_uri: redirectUri,
          })
        ),
        oauthDeps(grants.access, {
          clients: cimdClients,
          handoff: approving(future, [], ['oauth']),
        })
      );
      expect(response.status, redirectUri).toBe(400);
      expect(response.headers.get('Location'), redirectUri).toBeNull();
      expect(response.headers.get('Referrer-Policy'), redirectUri).toBe('no-referrer');
      expect(response.headers.get('Vary'), redirectUri).toBe('Accept, Sec-Fetch-Mode');
      expect(await errorOf(response), redirectUri).toBe('unmet_authentication_requirements');
      expect(grants.calls).toEqual([]);
    }
  });

  it('states the sign-in level as acr in the access and ID tokens', async () => {
    const { body } = await oidcSignIn();
    expect(decodeJwt(body.access_token).acr).toBe(UTS_ACR_AAL2);
    const { payload } = await jwtVerify(body.id_token ?? '', createLocalJWKSet(await keySet()), {
      issuer: ISSUER,
      audience: CLIENT_ID,
      typ: 'JWT',
      algorithms: ['ML-DSA-87', 'EdDSA'],
    });
    expect(payload.acr).toBe(UTS_ACR_AAL2);
    expect(payload.amr).toEqual(['mfa', 'pop', 'user']);
  });
});

describe('OIDC /userinfo', () => {
  it('answers GET and POST with sub, email and email_verified for the code flow access token', async () => {
    const { body } = await oidcSignIn();
    const accessClaims = decodeJwt(body.access_token);
    for (const method of ['GET', 'POST']) {
      const store = recordingRead({ email: EMAIL, emailVerified: true });
      const response = await handleUserinfo(
        userinfoRequest(body.access_token, method),
        userinfoDeps(store.read)
      );
      expect(response.status, method).toBe(200);
      expect(response.headers.get('Cache-Control'), method).toBe('no-store');
      expect(response.headers.get('Pragma'), method).toBe('no-cache');
      expect(await response.json(), method).toEqual({
        sub: ACCOUNT,
        email: EMAIL,
        email_verified: true,
      });
      expect(store.queries, method).toEqual([
        {
          accountId: ACCOUNT,
          familyId: accessClaims.sid,
          clientId: CLIENT_ID,
          iatSeconds: accessClaims.iat,
          kid: decodeProtectedHeader(body.access_token).kid,
          includeEmail: true,
        },
      ]);
    }
  });

  it('answers sub alone for uts:openid, and an unverified email as email_verified false', async () => {
    const plain = recordingRead({ email: null, emailVerified: false });
    const response = await handleUserinfo(
      userinfoRequest(await accessToken()),
      userinfoDeps(plain.read)
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sub: ACCOUNT });
    expect(plain.queries.map(query => query.includeEmail)).toEqual([false]);

    const unverified = await handleUserinfo(
      userinfoRequest(await accessToken({ scope: UTS_OPENID_EMAIL_SCOPE })),
      userinfoDeps(recordingRead({ email: EMAIL, emailVerified: false }).read)
    );
    expect(await unverified.json()).toEqual({ sub: ACCOUNT, email: EMAIL, email_verified: false });
  });

  it('serves CORS through the mint Worker and refuses a missing token, a non-OIDC scope, a gateway token and an ID Token', async () => {
    const preflight = await fetchMint(
      new Request(`${ISSUER}/userinfo`, {
        method: 'OPTIONS',
        headers: { Origin: 'https://app.example.com', 'Access-Control-Request-Method': 'GET' },
      })
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe('GET, POST, OPTIONS');
    expect(preflight.headers.get('Access-Control-Allow-Headers')).toBe(
      'Authorization, Accept, Content-Type'
    );

    const missing = await fetchMint(userinfoRequest(null));
    expect(missing.status).toBe(401);
    expect(missing.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(missing.headers.get('Access-Control-Expose-Headers')).toContain('WWW-Authenticate');
    expect(missing.headers.get('WWW-Authenticate')).toBe(
      `Bearer resource_metadata="${ISSUER}/.well-known/oauth-protected-resource"`
    );

    // A valid `uts` token of the client whose scope is not an OIDC scope.
    const wrongScope = await fetchMint(
      userinfoRequest(await accessToken({ scope: UTS_PATS_MANAGE_SCOPE }))
    );
    expect(wrongScope.status).toBe(403);
    expect(wrongScope.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(wrongScope.headers.get('WWW-Authenticate')).toContain(
      'error="insufficient_scope", scope="openid"'
    );
    expect(await errorOf(wrongScope)).toBe('insufficient_scope');

    // The gateway token of the same response is for another audience; the ID Token is no access
    // token (`typ: JWT`, no `scope`). Neither reaches the store.
    const { body } = await oidcSignIn();
    for (const token of [body.issued_tokens[1]?.access_token ?? '', body.id_token ?? '']) {
      const refused = await fetchMint(userinfoRequest(token));
      expect(refused.status).toBe(401);
      expect(refused.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
      expect(refused.headers.get('Access-Control-Allow-Origin')).toBe('*');
    }
    expect(
      (await handleUserinfo(userinfoRequest(body.id_token ?? ''), userinfoDeps(unexpectedRead)))
        .status
    ).toBe(401);

    const put = await fetchMint(userinfoRequest(body.access_token, 'PUT'));
    expect(put.status).toBe(405);
    expect(put.headers.get('Allow')).toBe('GET, POST, OPTIONS');
  });

  it('advertises the OIDC wire scopes in the protected-resource metadata its challenges name', async () => {
    // The insufficient_scope challenge of /userinfo names its resource metadata and `openid`.
    const denied = await fetchMint(
      userinfoRequest(await accessToken({ scope: UTS_PATS_MANAGE_SCOPE }))
    );
    expect(denied.status).toBe(403);
    const challenge = denied.headers.get('WWW-Authenticate') ?? '';
    expect(challenge).toContain('scope="openid"');
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metadataUrl).toBe(`${ISSUER}/.well-known/oauth-protected-resource`);

    const response = await fetchMint(new Request(metadataUrl ?? ''));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const document = ProtectedResourceMetadataSchema.parse(await response.json());
    expect(document.resource).toBe(ISSUER);
    expect(document.authorization_servers).toEqual([ISSUER]);
    expect(document.bearer_methods_supported).toEqual(['header']);
    expect(document.scopes_supported).toEqual(
      expect.arrayContaining([UTS_PATS_MANAGE_SCOPE, 'uts:bot-keys.manage', ...OIDC_WIRE_SCOPES])
    );
    const scopes = document.scopes_supported ?? [];
    expect(scopes.filter(scope => scope === 'openid')).toHaveLength(1);
    expect(scopes.filter(scope => scope.startsWith('uts:openid'))).toEqual([]);
  });

  it('refuses a first-party token, a malformed header, and a token whose grant family ended', async () => {
    // OIDC is third-party only: a first-party token with an OIDC scope never reaches the store.
    for (const authorization of [
      `Bearer ${await accessToken({ client_id: 'kilo-cli' })}`,
      `Basic ${await accessToken()}`,
      'Bearer not a token',
    ]) {
      const response = await handleUserinfo(
        new Request(`${ISSUER}/userinfo`, { headers: { Authorization: authorization } }),
        userinfoDeps(unexpectedRead)
      );
      expect(response.status, authorization).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    }

    // The store finds no live account, family and key for the token: a revoked family.
    const revoked = recordingRead(null);
    const response = await handleUserinfo(
      userinfoRequest(await accessToken({ scope: UTS_OPENID_EMAIL_SCOPE })),
      userinfoDeps(revoked.read)
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    expect(await response.json()).not.toHaveProperty('sub');
    expect(revoked.queries.map(query => query.familyId)).toEqual([FAMILY]);
  });

  it('answers 429 before the store once one account spent its 120 reads of the minute', async () => {
    const token = await accessToken({ sub: 'oauth/oidc-throttled-user' });
    const store = recordingRead({ email: null, emailVerified: false });
    const deps = userinfoDeps(store.read);
    for (let read = 0; read < 120; read++) {
      expect((await handleUserinfo(userinfoRequest(token), deps)).status).toBe(200);
    }
    const limited = await handleUserinfo(userinfoRequest(token), deps);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(store.queries).toHaveLength(120);
  });

  it('answers a retryable 503 when the signer keys or the store cannot answer', async () => {
    const token = await accessToken();
    const noKeys = await handleUserinfo(
      userinfoRequest(token),
      userinfoDeps(unexpectedRead, { keys: async () => ({ status: 'unavailable' }) })
    );
    expect(noKeys.status).toBe(503);
    expect(noKeys.headers.get('Retry-After')).toBe('2');

    const failing = await handleUserinfo(
      userinfoRequest(token),
      userinfoDeps(async () => {
        throw storeFailure('retryable');
      })
    );
    expect(failing.status).toBe(503);
    expect(failing.headers.get('Retry-After')).toBe('2');

    const unbound = await fetchMint(userinfoRequest(token), { ...env, IDENTITY_STORE: undefined });
    expect(unbound.status).toBe(503);
    expect(unbound.headers.get('Retry-After')).toBe('2');
  });
});
