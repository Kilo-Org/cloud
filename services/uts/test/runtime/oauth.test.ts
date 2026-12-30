import { createExecutionContext } from 'cloudflare:test';
import {
  KILO_API_AUDIENCE,
  KILO_API_UTS_SCOPES,
  KILO_EXTENSION_CLIENT_ID,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  KILO_PI_CLIENT_ID,
  KILO_WEB_CLIENT_ID,
  KILO_WEB_KID_PREFIX,
  UTS_ATTEST_JWT_CLIENT_AUTH,
  UTS_CLIENT_ASSERTION_TYPE,
  UTS_CLIENT_ATTESTATION_HEADERS,
  AuthorizationServerMetadataSchema,
  KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES,
  KILO_EXTENSION_ORG_AGENT_SCOPES,
  KILO_EXTENSION_RELEASE_REDIRECT_URIS,
  IntrospectionResponseSchema,
  TokenResponseSchema,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  UtsAccessTokenClaimsSchema,
  UTS_APPS_PAGE_PATH,
  UTS_GRANT_TYPES,
  UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES,
  UTS_MAX_TOKENS_PER_CALL,
  UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS,
  UTS_SCOPE_REGISTRY,
  type UtsOrgRole,
  gatewayEndpointResource,
  resourceOriginOf,
  signerOfTokenKid,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import {
  SignJWT,
  calculateJwkThumbprint,
  createLocalJWKSet,
  decodeJwt,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import type {
  ExchangeCodeInput,
  FirstPartyRefreshInput,
  IntrospectInput,
  IssueCodeInput,
} from '../../src/grants/store';
import { handleRequest } from '../../src/http';
import { webClientKeys } from '../../src/bff/client-auth';
import { signerForGrant } from '../../src/keys/signer-choice';
import { authorizationServerMetadata } from '../../src/metadata/authorization-server';
import type { AuthorizationHandoff, PendingAuthorization } from '../../src/oauth/authorize';
import { type OAuthDeps, handleOAuthRequest } from '../../src/oauth/routes';
import {
  REFUSAL_AUDIT_INTERVAL_MS,
  type TokenRefusal,
  type TokenRefusals,
  tokenErrorKeepsRefusalSlot,
} from '../../src/oauth/refusals';
import { s256Challenge } from '../../src/oauth/pkce';
import { completeMint } from '../../src/oauth/token-endpoint';
import { deviceCodeGrant } from '../../src/signin/device/grant';
import type { DeviceExchangeResult } from '../../src/signin/store';
import type { ThirdPartyClients } from '../../src/third-party/clients';
import {
  firstPartyRefreshToken,
  grantIdOfCode,
  randomCredential,
} from '../../src/token/credentials';
import { signerAccess } from '../../src/token/mint';
import { envSettings } from '../secrets-support';
import { keySet } from './support';
import {
  INTROSPECT_URL,
  dpopKey,
  dpopProof,
  errorOf,
  fakeGrants,
  formRequest,
  minted,
  oauthDeps,
  grantEntry,
  recordingPublisher,
  unexpectedStore,
  storeFailure,
  testScopes,
} from './oauth-support';
import { deviceDeps, fakeSignIn, unexpectedDeviceClient } from './signin-support';
import { config, env, noSignInMethods } from './test-env';

/** The grant cap's description for a Kilo app in the test environment: the Web devices page. */
const GRANT_LIMIT_DESCRIPTION =
  'too many active sign-ins; sign out of a device at http://localhost:3000/account/sessions and try again in about 20 minutes';

/** The grant cap's description for a third-party app: this issuer's apps page. */
const THIRD_PARTY_GRANT_LIMIT_DESCRIPTION = `too many active app grants; disconnect an app at ${config.endpoints.issuer}${UTS_APPS_PAGE_PATH} and try again in about 20 minutes`;

const THIRD_PARTY = 'https://client.example.com/oauth/metadata.json';
const [PREREGISTERED] = UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS;
const VERIFIER = randomCredential();

async function call(request: Request, deps: OAuthDeps) {
  const response = await handleOAuthRequest(request, new URL(request.url).pathname, deps);
  if (response === null) throw new Error('not an OAuth path');
  return response;
}

async function verifiedClaims(token: string, audience: string) {
  const { payload, protectedHeader } = await jwtVerify(token, createLocalJWKSet(await keySet()), {
    issuer: config.endpoints.issuer,
    audience,
    typ: 'at+jwt',
    algorithms: ['ML-DSA-87', 'EdDSA'],
  });
  return { claims: UtsAccessTokenClaimsSchema.parse(payload), kid: protectedHeader.kid ?? '' };
}

it('returns a prepared token response while the receipt recorder is still pending', async () => {
  const stalled = Promise.withResolvers<void>();
  const recordMintCompletion = vi.fn(() => stalled.promise);
  const deps = oauthDeps(fakeGrants().access, { recordMintCompletion });
  try {
    const response = await Promise.race([
      completeMint(
        deps,
        { kind: 'first_party', clientId: 'kilo-cli' },
        crypto.randomUUID(),
        minted(),
        null,
        'refresh_token'
      ),
      scheduler.wait(2000).then(() => {
        throw new Error('successful mint waited for its stalled recorder');
      }),
    ]);
    expect(response.status).toBe(200);
    expect(TokenResponseSchema.parse(await response.json()).issued_tokens).toHaveLength(1);
    expect(recordMintCompletion).toHaveBeenCalledTimes(1);
  } finally {
    stalled.resolve();
  }
});

it('refuses to sign an account-only scope bound to an organization', async () => {
  const response = await completeMint(
    oauthDeps(fakeGrants().access),
    { kind: 'confidential_web', clientId: 'kilo-web' },
    crypto.randomUUID(),
    minted({
      orgId: crypto.randomUUID(),
      orgRole: 'member',
      scopes: ['session-ingest:instances.read'],
    }),
    null,
    'refresh_token'
  );
  expect(response.status).toBe(400);
  expect(await errorOf(response)).toBe('invalid_grant');
});

it('logs token scope refusals without third-party client metadata URLs', async () => {
  const policy = testScopes('gateway:models.read');
  if (policy === null) throw new Error('missing fixture scope');
  const scopes = (scope: string) => {
    if (scope === 'client:refused') {
      return { ...policy, allowedClients: [], thirdPartySafe: false };
    }
    if (scope === 'org:refused') {
      return { ...policy, allowedClients: ['kilo-cli', 'third_party'], requiresOrgClaim: true };
    }
    if (scope === 'account:refused') {
      return {
        ...policy,
        allowedClients: ['kilo-cli', 'third_party'],
        requiresOrgClaim: false,
        accountOnly: true,
      };
    }
    return null;
  };
  const firstPartyClient = { kind: 'first_party' as const, clientId: 'kilo-cli' };
  const thirdPartyClients = [
    { kind: 'third_party' as const, clientId: 'https://client-a.example.com/oauth/metadata.json' },
    { kind: 'third_party' as const, clientId: 'https://client-b.example.com/oauth/metadata.json' },
  ];
  const refusals = [
    {
      event: 'uts.token.client_scope_refused',
      scope: 'client:refused',
      orgId: null,
      orgRole: null,
      error: 'invalid_scope',
    },
    {
      event: 'uts.token.org_scope_refused',
      scope: 'org:refused',
      orgId: null,
      orgRole: null,
      error: 'invalid_grant',
    },
    {
      event: 'uts.token.account_scope_refused',
      scope: 'account:refused',
      orgId: crypto.randomUUID(),
      orgRole: 'member' as const,
      error: 'invalid_grant',
    },
  ];
  const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const expected: unknown[] = [];
    for (const refusal of refusals) {
      for (const client of [...thirdPartyClients, firstPartyClient]) {
        const response = await completeMint(
          oauthDeps(fakeGrants().access, { scopes }),
          client,
          crypto.randomUUID(),
          minted({ scopes: [refusal.scope], orgId: refusal.orgId, orgRole: refusal.orgRole }),
          null,
          'refresh_token'
        );
        expect(response.status).toBe(400);
        expect(await errorOf(response)).toBe(refusal.error);
        expected.push({
          event: refusal.event,
          clientKind: client.kind,
          ...(client.kind === 'first_party' ? { client: client.clientId } : {}),
        });
      }
    }
    expect(errors).toHaveBeenCalledTimes(expected.length);
    const logged = errors.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(logged).toEqual(expected);
    const raw = errors.mock.calls.map(([line]) => String(line)).join('\n');
    for (const client of thirdPartyClients) expect(raw).not.toContain(client.clientId);
  } finally {
    errors.mockRestore();
  }
});

describe('token endpoint: authorization_code', () => {
  it('exchanges a first-party code with a DPoP proof for a grant and signed tokens', async () => {
    const key = await dpopKey();
    const grants = fakeGrants({
      exchangeCode: async input => ({
        outcome: 'issued',
        refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000),
        ...minted({
          tokenIds: [crypto.randomUUID(), crypto.randomUUID()],
          scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
        }),
        subjectId: `subject-of-${input.clientId}`,
      }),
    });
    const code = randomCredential();
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'http://127.0.0.1:4100/callback',
          client_id: 'kilo-cli',
          code_verifier: VERIFIER,
          device_label: 'Work laptop',
        },
        { DPoP: await dpopProof(key), 'CF-Connecting-IP': '192.0.2.44' }
      ),
      oauthDeps(grants.access)
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = TokenResponseSchema.parse(await response.json());

    const [{ input }] = grants.calls;
    const exchange = input as ExchangeCodeInput;
    expect(exchange.codeChallenge).toBe(await s256Challenge(VERIFIER));
    expect(exchange.binding).toMatchObject({
      kind: 'first_party',
      clientClass: 'desktop',
      device: { label: 'Work laptop', platform: 'unknown', clientIp: '192.0.2.44' },
    });
    if (exchange.binding.kind !== 'first_party') throw new Error('first-party binding expected');
    expect(Buffer.from(exchange.binding.proof.jkt)).toEqual(key.thumbprint);
    expect(exchange.grantId).toBe(await grantIdOfCode(code));
    expect(body.refresh_token).toMatch(/^kilo_rt_/);
    expect(body.refresh_token_expires_in).toBeGreaterThan(29 * 86_400);

    expect(body.issued_tokens.map(token => token.audience)).toEqual(['gateway', 'kilo-chat']);
    const { claims, kid } = await verifiedClaims(body.access_token, 'gateway');
    expect(Object.keys(claims).sort()).toEqual(
      [
        'acr',
        'amr',
        'aud',
        'auth_time',
        'client_id',
        'env',
        'exp',
        'iat',
        'iss',
        'jti',
        'scope',
        'sid',
        'sub',
      ].sort()
    );
    expect(claims).toMatchObject({
      sub: 'subject-of-kilo-cli',
      client_id: 'kilo-cli',
      sid: exchange.grantId,
      scope: 'gateway:models.read',
    });
    expect(claims.exp - claims.iat).toBe(600);
    expect(signerOfTokenKid(kid)).toBe(signerForGrant(exchange.grantId));
  });

  it('accepts an AI gateway endpoint URL as the resource of a token request', async () => {
    const key = await dpopKey();
    const resource = gatewayEndpointResource(config.environment, '/api/v1/chat/completions');
    if (resource === null) throw new Error('missing AI gateway endpoint resource');
    const request = async (target: string) =>
      formRequest(
        '/token',
        {
          grant_type: 'authorization_code',
          code: randomCredential(),
          redirect_uri: 'http://127.0.0.1:4100/callback',
          client_id: 'kilo-cli',
          code_verifier: VERIFIER,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          resource: target,
        },
        { DPoP: await dpopProof(key) }
      );
    const refused = await call(await request(`${resource}/extra`), oauthDeps(fakeGrants().access));
    expect(refused.status).toBe(400);
    expect(await errorOf(refused)).toBe('invalid_target');

    const grants = fakeGrants({
      exchangeCode: async () => ({
        outcome: 'issued',
        refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000),
        ...minted({ scopes: [KILO_GATEWAY_INFERENCE_SCOPE] }),
      }),
    });
    const accepted = await call(await request(resource), oauthDeps(grants.access));
    expect(accepted.status).toBe(200);
    const body = TokenResponseSchema.parse(await accepted.json());
    expect(body.issued_tokens.map(token => token.audience)).toEqual([KILO_GATEWAY_AUDIENCE]);
    expect(grants.calls).toMatchObject([
      {
        method: 'exchangeCode',
        input: { scopes: [KILO_GATEWAY_INFERENCE_SCOPE], resources: [KILO_GATEWAY_AUDIENCE] },
      },
    ]);
  });

  it('mints one token per extension scope at the per-call cap and refuses a ninth', async () => {
    // Each requested permission mints its own token, independent of the authorization size.
    const scopes = [
      'kilo-api:profile.read',
      'kilo-api:organizations.read',
      'kilo-gateway:inference',
      'kilo-api:cloud-agent.repositories.read',
      'kilo-api:model-preferences.write',
      'kilo-api:exa.search',
      'kilo-api:cloud-agent.sessions.read',
      'kilo-api:cloud-agent.sessions.write',
    ].sort();
    expect(scopes).toHaveLength(UTS_MAX_TOKENS_PER_CALL);
    const redirect = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
    const fields = {
      grant_type: 'authorization_code',
      code: randomCredential(),
      redirect_uri: redirect,
      client_id: 'kilo-extension',
      code_verifier: VERIFIER,
      scope: scopes.join(' '),
    };
    const key = await dpopKey();
    const grants = fakeGrants({
      exchangeCode: async () => ({
        outcome: 'issued',
        refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000),
        ...minted({ scopes, tokenIds: scopes.map(() => crypto.randomUUID()) }),
        subjectId: 'extension-subject',
      }),
    });
    const response = await call(
      formRequest('/token', fields, { DPoP: await dpopProof(key) }),
      oauthDeps(grants.access)
    );
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.issued_tokens).toHaveLength(UTS_MAX_TOKENS_PER_CALL);
    expect(body.issued_tokens.map(token => token.scope).sort()).toEqual(scopes);

    const ninth = 'kilo-api:sessions.write';
    const refused = await call(
      formRequest(
        '/token',
        { ...fields, code: randomCredential(), scope: [...scopes, ninth].join(' ') },
        { DPoP: await dpopProof(key) }
      ),
      oauthDeps(fakeGrants().access)
    );
    expect(refused.status).toBe(400);
    expect(await errorOf(refused)).toBe('invalid_scope');
  });

  it('needs a DPoP proof from a first-party client and refuses one from a third-party client', async () => {
    const grants = fakeGrants();
    const fields = {
      grant_type: 'authorization_code',
      code: randomCredential(),
      redirect_uri: 'http://127.0.0.1:4100/callback',
      client_id: 'kilo-cli',
      code_verifier: VERIFIER,
    };
    const missing = await call(formRequest('/token', fields), oauthDeps(grants.access));
    expect(missing.status).toBe(400);
    expect(missing.headers.get('WWW-Authenticate')).toBe(
      'DPoP error="invalid_dpop_proof", algs="EdDSA ES256 ES384"'
    );
    expect(await errorOf(missing)).toBe('invalid_dpop_proof');

    const thirdParty = await call(
      formRequest(
        '/token',
        { ...fields, client_id: THIRD_PARTY },
        { DPoP: await dpopProof(await dpopKey()) }
      ),
      oauthDeps(grants.access)
    );
    expect(await errorOf(thirdParty)).toBe('invalid_request');
    expect(grants.calls).toEqual([]);
  });

  it('maps each refused exchange to its OAuth error and publishes what its statement revoked', async () => {
    for (const outcome of ['invalid_grant', 'invalid_scope', 'invalid_target'] as const) {
      const revoked = outcome === 'invalid_grant' ? [grantEntry()] : [];
      const grants = fakeGrants({ exchangeCode: async () => ({ outcome, feedEntries: revoked }) });
      const feed = recordingPublisher();
      const response = await call(
        formRequest('/token', {
          grant_type: 'authorization_code',
          code: randomCredential(),
          redirect_uri: 'https://client.example.com/callback',
          client_id: THIRD_PARTY,
          code_verifier: VERIFIER,
        }),
        oauthDeps(grants.access, { publish: feed.publish })
      );
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe(outcome);
      expect(feed.batches).toEqual([revoked]);
    }
  });

  it('answers a retry after a failed signing with the same grant and the same refresh token', async () => {
    const grants = fakeGrants({
      exchangeCode: async () => ({
        outcome: 'issued',
        refreshExpiresAt: new Date(Date.now() + 30 * 86_400_000),
        ...minted(),
      }),
    });
    const key = await dpopKey();
    const code = randomCredential();
    const exchange = async () =>
      formRequest(
        '/token',
        {
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'http://127.0.0.1:4100/callback',
          client_id: 'kilo-cli',
          code_verifier: VERIFIER,
        },
        { DPoP: await dpopProof(key) }
      );
    const failed = await call(
      await exchange(),
      oauthDeps(grants.access, { sign: async () => ({ status: 'unavailable' }) })
    );
    // First-party authorization codes are strictly single-use: once the code is spent before
    // signing, a signer 503 turns into 400 invalid_grant so the client restarts sign-in instead of
    // replaying the spent code into grant revocation.
    expect(failed.status).toBe(400);
    expect(await errorOf(failed)).toBe('invalid_grant');
    const [first] = grants.calls.map(({ input }) => input as ExchangeCodeInput);
    expect(first.grantId).toBe(await grantIdOfCode(code));
    expect(first.binding.kind).toBe('first_party');
  });
});

describe('token endpoint: refresh_token', () => {
  const firstParty = async (key = Promise.resolve(dpopKey())) => {
    const grantId = crypto.randomUUID();
    return { grantId, token: firstPartyRefreshToken(grantId, randomCredential()), key: await key };
  };

  it('logs distinct invalid_scope details at warn and keeps refusing ungranted scopes without audit', async () => {
    const rows: { environment: string; refusal: TokenRefusal }[] = [];
    const pending: Promise<unknown>[] = [];
    const refusals: TokenRefusals = {
      write: async (environment, refusal) => {
        rows.push({ environment, refusal });
      },
      background: work => {
        pending.push(work);
      },
      windows: new Map(),
      now: () => 1_000_000,
    };
    const parse = (spy: { mock: { calls: unknown[][] } }) =>
      spy.mock.calls.map(([line]) => JSON.parse(String(line)));
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const grant = await firstParty();
      const details = ['scope_not_granted', 'scope_role_denied'] as const;
      for (const detail of details) {
        const grants = fakeGrants({
          refreshFirstParty: async input => {
            input.onInvalidScope?.(detail);
            return { outcome: 'invalid_scope' };
          },
        });
        const refused = await call(
          formRequest(
            '/token',
            {
              grant_type: 'refresh_token',
              refresh_token: grant.token,
              client_id: 'kilo-cli',
              scope: 'gateway:models.read',
            },
            { DPoP: await dpopProof(grant.key) }
          ),
          oauthDeps(grants.access, { refusals })
        );
        expect(refused.status).toBe(400);
        expect(await errorOf(refused)).toBe('invalid_scope');
      }
      await Promise.all(pending);
      expect(parse(errors)).toEqual([]);
      expect(parse(warnings)).toEqual([
        {
          event: 'uts.token.refused',
          error: 'invalid_scope',
          reason: 'invalid_scope',
          detail: 'scope_not_granted',
          grantType: 'refresh_token',
          clientKind: 'first_party',
          client: 'kilo-cli',
        },
        {
          event: 'uts.token.refused',
          error: 'invalid_scope',
          reason: 'invalid_scope',
          detail: 'scope_role_denied',
          grantType: 'refresh_token',
          clientKind: 'first_party',
          client: 'kilo-cli',
        },
      ]);
      expect(rows).toEqual([]);
    } finally {
      warnings.mockRestore();
      errors.mockRestore();
    }
  });

  it('mints from a DPoP-bound first-party grant without a new refresh token', async () => {
    const grant = await firstParty();
    const grants = fakeGrants({
      refreshFirstParty: async () => ({ outcome: 'issued', ...minted() }),
    });
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: 'refresh_token',
          refresh_token: grant.token,
          client_id: 'kilo-cli',
          scope: 'gateway:models.read',
        },
        { DPoP: await dpopProof(grant.key) }
      ),
      oauthDeps(grants.access)
    );
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.refresh_token).toBeUndefined();
    const input = grants.calls[0].input as FirstPartyRefreshInput;
    expect(input).toMatchObject({
      grantId: grant.grantId,
      scopes: ['gateway:models.read'],
      resources: null,
    });
    expect(Buffer.from(input.proof.jkt)).toEqual(grant.key.thumbprint);
    expect((await verifiedClaims(body.access_token, 'gateway')).claims.sid).toBe(grant.grantId);
  });

  it('refuses ES384 with a wrong key or curve before reading the grant', async () => {
    const grant = await firstParty(dpopKey('ES384'));
    const other = await dpopKey('ES384');
    const legacy = await dpopKey('ES256');
    const grants = fakeGrants();
    for (const jwk of [other.jwk, legacy.jwk, { ...grant.key.jwk, crv: 'P-521' }]) {
      const response = await call(
        formRequest(
          '/token',
          { grant_type: 'refresh_token', refresh_token: grant.token, client_id: 'kilo-cli' },
          { DPoP: await dpopProof({ ...grant.key, jwk }) }
        ),
        oauthDeps(grants.access)
      );
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_dpop_proof');
    }
    expect(grants.calls).toEqual([]);
  });

  it('answers a retryable 503 while a prepared hold masks the account', async () => {
    const grant = await firstParty();
    const grants = fakeGrants({
      refreshFirstParty: async () => ({ outcome: 'temporarily_unavailable' }),
    });
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: 'refresh_token',
          refresh_token: grant.token,
          client_id: 'kilo-cli',
          scope: 'gateway:models.read',
        },
        { DPoP: await dpopProof(grant.key) }
      ),
      oauthDeps(grants.access)
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(response)).toBe('temporarily_unavailable');
  });

  it('signs a token for a role-limited organization scope only for an allowed role in the org', async () => {
    const request = async (orgId: string | null, orgRole: UtsOrgRole | null) => {
      const grant = await firstParty();
      const grants = fakeGrants({
        refreshFirstParty: async () => ({
          outcome: 'issued',
          ...minted({ scopes: ['ai-attribution:identity.read'], orgId, orgRole }),
        }),
      });
      return await call(
        formRequest(
          '/token',
          {
            grant_type: 'refresh_token',
            refresh_token: grant.token,
            client_id: 'kilo-cli',
            scope: 'ai-attribution:identity.read',
          },
          { DPoP: await dpopProof(grant.key) }
        ),
        oauthDeps(grants.access)
      );
    };
    const org = crypto.randomUUID();
    for (const [orgId, role] of [
      [null, null],
      [org, 'admin'],
      [org, 'billing_manager'],
      [org, null],
    ] as const) {
      const refused = await request(orgId, role);
      expect(refused.status).toBe(400);
      expect(await errorOf(refused)).toBe('invalid_grant');
    }

    for (const role of ['owner', 'member'] as const) {
      const signed = await request(org, role);
      expect(signed.status).toBe(200);
      const body = TokenResponseSchema.parse(await signed.json());
      expect((await verifiedClaims(body.access_token, 'ai-attribution')).claims.org).toBe(org);
    }
  });

  it('never signs the personal mobile diff for an organization-bound refresh', async () => {
    const scope = 'session-ingest:sessions.diff';
    const org = crypto.randomUUID();
    const grant = await firstParty();
    const grants = fakeGrants({
      refreshFirstParty: async () => ({
        outcome: 'issued',
        ...minted({ scopes: [scope], orgId: org, orgRole: 'owner' }),
      }),
    });
    const sign = vi.fn(async () => ({ status: 'unavailable' as const }));
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: 'refresh_token',
          refresh_token: grant.token,
          client_id: 'kilo-mobile',
          scope,
        },
        { DPoP: await dpopProof(grant.key) }
      ),
      oauthDeps(grants.access, { sign })
    );
    expect(await errorOf(response)).toBe('invalid_grant');
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([
    ['kilo-cli', 'user-data-export:exports.dispatch'],
    ['kilo-cli', 'gateway:unknown.read'],
    [THIRD_PARTY, 'kilo-api:profile.read'],
    [THIRD_PARTY, 'ai-attribution:identity.read'],
  ])(
    'refuses %s a requested scope it may not hold before the statement, and a minted one before signing',
    async (clientId, scope) => {
      const firstPartyClient = clientId === 'kilo-cli';
      const request = async (form: Record<string, string>) => {
        const grant = await firstParty();
        const body = {
          grant_type: 'refresh_token',
          refresh_token: firstPartyClient ? grant.token : randomCredential(),
          client_id: clientId,
          ...form,
        };
        return firstPartyClient
          ? formRequest('/token', body, { DPoP: await dpopProof(grant.key) })
          : formRequest('/token', body);
      };
      const issued = {
        outcome: 'issued',
        familyId: crypto.randomUUID(),
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        ...minted({ scopes: [scope] }),
      } as const;

      const named = fakeGrants({
        refreshFirstParty: async () => issued,
        refreshThirdParty: async () => issued,
      });
      const before = await call(await request({ scope }), oauthDeps(named.access));
      expect(before.status).toBe(400);
      expect(await errorOf(before)).toBe('invalid_scope');
      expect(named.calls).toEqual([]);

      // A grant that holds such a scope (the registry changed after it was created) signs nothing.
      const stored = fakeGrants({
        refreshFirstParty: async () => issued,
        refreshThirdParty: async () => issued,
      });
      let signed = false;
      const after = await call(
        await request({}),
        oauthDeps(stored.access, {
          sign: async () => {
            signed = true;
            return { status: 'unavailable' };
          },
        })
      );
      expect(after.status).toBe(400);
      expect(await errorOf(after)).toBe('invalid_scope');
      expect(stored.calls.map(({ method }) => method)).toEqual(
        firstPartyClient ? ['refreshFirstParty'] : ['refreshThirdParty']
      );
      expect(signed).toBe(false);
    }
  );

  it('passes the proof jti to the grant statement and refuses a proof it recorded before', async () => {
    const grant = await firstParty();
    const recorded = new Set<string>();
    const grants = fakeGrants({
      refreshFirstParty: async input => {
        if (recorded.has(input.proof.jti)) return { outcome: 'dpop_replay' };
        recorded.add(input.proof.jti);
        return { outcome: 'issued', ...minted() };
      },
    });
    const proof = await dpopProof(grant.key);
    const send = () =>
      call(
        formRequest(
          '/token',
          { grant_type: 'refresh_token', refresh_token: grant.token, client_id: 'kilo-cli' },
          { DPoP: proof }
        ),
        oauthDeps(grants.access)
      );
    expect((await send()).status).toBe(200);
    const replayed = await send();
    expect(replayed.status).toBe(400);
    expect(replayed.headers.get('WWW-Authenticate')).toMatch(/^DPoP error="invalid_dpop_proof"/);
    expect(await errorOf(replayed)).toBe('invalid_dpop_proof');
    expect([...recorded]).toEqual([decodeJwt(proof).jti]);
  });

  it('answers invalid_grant for a key mismatch, reuse and a malformed token', async () => {
    const grant = await firstParty();
    const mismatch = fakeGrants({ refreshFirstParty: async () => ({ outcome: 'dpop_mismatch' }) });
    const mismatched = await call(
      formRequest(
        '/token',
        { grant_type: 'refresh_token', refresh_token: grant.token, client_id: 'kilo-cli' },
        { DPoP: await dpopProof(grant.key) }
      ),
      oauthDeps(mismatch.access)
    );
    expect(await errorOf(mismatched)).toBe('invalid_grant');

    const family = grantEntry();
    const reuse = fakeGrants({
      refreshThirdParty: async () => ({ outcome: 'reuse_detected', feedEntries: [family] }),
    });
    for (const outcome of ['published', 'unpublished'] as const) {
      const feed = recordingPublisher(outcome);
      const reused = await call(
        formRequest('/token', {
          grant_type: 'refresh_token',
          refresh_token: randomCredential(),
          client_id: THIRD_PARTY,
        }),
        oauthDeps(reuse.access, { publish: feed.publish })
      );
      // A failed publish changes nothing in the answer; the backfill adds the entry.
      expect(await errorOf(reused)).toBe('invalid_grant');
      expect(feed.batches).toEqual([[family]]);
    }

    const none = fakeGrants();
    const malformed = await call(
      formRequest('/token', {
        grant_type: 'refresh_token',
        refresh_token: 'kilo_rt_short',
        client_id: 'kilo-cli',
      }),
      oauthDeps(none.access)
    );
    expect(await errorOf(malformed)).toBe('invalid_grant');
    expect(none.calls).toEqual([]);
  });

  it('rotates a third-party refresh token and signs fresh Gateway access', async () => {
    const presented = randomCredential();
    const familyId = crypto.randomUUID();
    const grants = fakeGrants({
      refreshThirdParty: async () => ({
        outcome: 'issued',
        familyId,
        refreshExpiresAt: new Date(Date.now() + 86_400_000),
        ...minted({ scopes: [KILO_GATEWAY_INFERENCE_SCOPE] }),
      }),
    });
    const response = await call(
      formRequest('/token', {
        grant_type: 'refresh_token',
        refresh_token: presented,
        client_id: THIRD_PARTY,
      }),
      oauthDeps(grants.access)
    );
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.refresh_token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(body.refresh_token).not.toBe(presented);
    const { claims } = await verifiedClaims(body.access_token, KILO_GATEWAY_AUDIENCE);
    expect(claims).toMatchObject({
      sid: familyId,
      client_id: THIRD_PARTY,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
    });
  });

  it('answers 429 with Retry-After when a third-party token rotated moments ago (B3-28)', async () => {
    const grants = fakeGrants({
      refreshThirdParty: async () => ({ outcome: 'slow_down', retryAfterSeconds: 17 }),
    });
    const feed = recordingPublisher('published');
    const response = await call(
      formRequest('/token', {
        grant_type: 'refresh_token',
        refresh_token: randomCredential(),
        client_id: THIRD_PARTY,
      }),
      oauthDeps(grants.access, { publish: feed.publish })
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('17');
    expect(await errorOf(response)).toBe('temporarily_unavailable');
    expect(feed.batches).toEqual([]);
  });

  it('answers 503 for a retryable store failure or a signer that does not answer', async () => {
    const failing = fakeGrants({
      refreshThirdParty: async () => {
        throw storeFailure('retryable');
      },
    });
    const thirdParty = () =>
      formRequest('/token', {
        grant_type: 'refresh_token',
        refresh_token: randomCredential(),
        client_id: THIRD_PARTY,
      });
    const stored = await call(thirdParty(), oauthDeps(failing.access));
    expect(stored.status).toBe(503);
    expect(stored.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(stored)).toBe('temporarily_unavailable');

    const issued = fakeGrants({
      refreshThirdParty: async () => ({
        outcome: 'issued',
        familyId: crypto.randomUUID(),
        refreshExpiresAt: new Date(Date.now() + 1000),
        ...minted(),
      }),
    });
    const unsigned = await call(
      thirdParty(),
      oauthDeps(issued.access, { sign: async () => ({ status: 'unavailable' }) })
    );
    // The refresh token was already rotated by the statement: this credential is spent, so the
    // answer is terminal and the client reauthorizes instead of replaying into revocation.
    expect(unsigned.status).toBe(400);
    expect(await errorOf(unsigned)).toBe('invalid_grant');
  });

  it('answers 500 for a permanent store failure and terminal invalid_grant for a signer failure after rotation', async () => {
    const thirdParty = () =>
      formRequest('/token', {
        grant_type: 'refresh_token',
        refresh_token: randomCredential(),
        client_id: THIRD_PARTY,
      });
    const failing = fakeGrants({
      refreshThirdParty: async () => {
        throw storeFailure('permanent');
      },
    });
    expect((await call(thirdParty(), oauthDeps(failing.access))).status).toBe(500);
    const issued = fakeGrants({
      refreshThirdParty: async () => ({
        outcome: 'issued',
        familyId: crypto.randomUUID(),
        refreshExpiresAt: new Date(Date.now() + 1000),
        ...minted(),
      }),
    });
    // The rotation already committed: whatever the signer failure, this credential is spent.
    const refused = await call(
      thirdParty(),
      oauthDeps(issued.access, { sign: async () => ({ status: 'misconfigured' }) })
    );
    expect(refused.status).toBe(400);
    expect(await errorOf(refused)).toBe('invalid_grant');
  });
});

it('refuses DPoP headers on all pre-registered token grants and on introspection', async () => {
  const grants = fakeGrants();
  const signIn = fakeSignIn();
  const deps = oauthDeps(grants.access);
  const grant = deviceCodeGrant(deps, signIn.deps.signIn, deps.clients);
  const served = oauthDeps(grants.access, {
    device: { status: 'served', grant, pages: deviceDeps(signIn.deps) },
  });
  const key = await dpopKey();
  const requests = [
    [
      '/token',
      {
        grant_type: 'authorization_code',
        code: randomCredential(),
        code_verifier: VERIFIER,
        redirect_uri: 'http://127.0.0.1:49153/callback',
      },
    ],
    ['/token', { grant_type: 'refresh_token', refresh_token: randomCredential() }],
    ['/token', { grant_type: UTS_GRANT_TYPES.deviceCode, device_code: randomCredential() }],
  ] as const;
  for (const [path, fields] of requests) {
    const response = await call(
      formRequest(
        path,
        { ...fields, client_id: PREREGISTERED },
        {
          DPoP: await dpopProof(key, `${config.endpoints.issuer}${path}`),
        }
      ),
      served
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_request');
  }
  expect(grants.calls).toEqual([]);
  expect(signIn.calls).toEqual([]);
});

describe('token endpoint: request shape', () => {
  it.each([
    ['no grant type', {}, 'invalid_request'],
    ['client credentials', { grant_type: 'client_credentials' }, 'unsupported_grant_type'],
    [
      'the device grant without its hook',
      { grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
      'unsupported_grant_type',
    ],
    [
      'an unknown client',
      { grant_type: 'refresh_token', refresh_token: 'x', client_id: 'nobody' },
      'invalid_client',
    ],
    [
      'more than 8 scopes',
      {
        grant_type: 'refresh_token',
        refresh_token: 'x',
        client_id: THIRD_PARTY,
        scope: Array.from({ length: 9 }, (_, i) => `gateway:p${i}`).join(' '),
      },
      'invalid_scope',
    ],
    [
      'a resource without a scope',
      {
        grant_type: 'refresh_token',
        refresh_token: 'x',
        client_id: THIRD_PARTY,
        scope: 'gateway:models.read',
        resource: ['urn:kilo:service:gateway', 'urn:kilo:service:mcp'],
      },
      'invalid_target',
    ],
  ])('refuses %s', async (_name, fields: Record<string, string | string[]>, error) => {
    const grants = fakeGrants();
    const response = await call(formRequest('/token', fields), oauthDeps(grants.access));
    expect(await errorOf(response)).toBe(error);
    expect(grants.calls).toEqual([]);
  });

  it('hands the device grant to its hook when one is wired', async () => {
    const response = await call(
      formRequest('/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
      oauthDeps(fakeGrants().access, {
        device: {
          status: 'served',
          grant: async () => new Response('hook', { status: 418 }),
          pages: deviceDeps({ config, signIn: unexpectedStore, methods: noSignInMethods }),
        },
      })
    );
    expect(response.status).toBe(418);
  });

  it('refuses a JSON body and another method', async () => {
    const json = new Request(`${config.endpoints.issuer}/token`, {
      method: 'POST',
      body: '{}',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(await errorOf(await call(json, oauthDeps(fakeGrants().access)))).toBe('invalid_request');
    const get = await call(
      new Request(`${config.endpoints.issuer}/token`),
      oauthDeps(fakeGrants().access)
    );
    expect(get.status).toBe(405);
  });
});

describe('authorization endpoint', () => {
  const jkt = Buffer.alloc(32, 7).toString('base64url');
  const authorizeUrl = (params: Record<string, string | string[]>) => {
    const url = new URL(`${config.endpoints.issuer}/authorize`);
    for (const [name, value] of Object.entries(params)) {
      for (const item of Array.isArray(value) ? value : [value])
        url.searchParams.append(name, item);
    }
    return new Request(url);
  };
  const base = {
    response_type: 'code',
    client_id: 'kilo-cli',
    redirect_uri: 'http://127.0.0.1:4100/callback',
    code_challenge: Buffer.alloc(32, 1).toString('base64url'),
    code_challenge_method: 'S256',
    scope: 'kilo-chat:messages.read gateway:models.read',
    state: 'state-1',
    dpop_jkt: jkt,
  };
  const approve: AuthorizationHandoff = async (_request, pending) =>
    pending.client.kind === 'first_party'
      ? {
          status: 'approved',
          approval: {
            accountId: 'oauth/user',
            browserSessionId: null,
            authTime: new Date(),
            amr: ['passkey'],
            orgId: null,
            clientKind: 'first_party',
          },
        }
      : {
          status: 'approved',
          approval: {
            accountId: 'oauth/user',
            browserSessionId: null,
            authTime: new Date(),
            amr: ['oauth'],
            orgId: null,
            clientKind: 'third_party',
            consentId: crypto.randomUUID(),
          },
        };
  const redirectOf = (response: Response) =>
    new URL(response.headers.get('Location') ?? 'about:blank');

  it('distinguishes CLI organization ineligibility from explicit denial and preserves OAuth correlation', async () => {
    const requested = authorizeUrl({
      ...base,
      org: crypto.randomUUID(),
      scope: KILO_API_UTS_SCOPES.permissionPolicyRead,
    });
    const grants = fakeGrants();
    for (const [handoff, expected] of [
      [{ status: 'refused', error: 'access_denied' }, 'account_cannot_authorize'],
      [{ status: 'denied' }, null],
    ] as const) {
      const response = await call(
        requested.clone(),
        oauthDeps(grants.access, { handoff: async () => handoff })
      );
      const { searchParams } = redirectOf(response);
      expect(searchParams.get('error')).toBe('access_denied');
      expect(searchParams.get('error_description')).toBe(
        expected === null ? 'the user denied the request' : 'the account cannot authorize'
      );
      expect(searchParams.get('error_reason')).toBe(expected);
      expect(searchParams.get('state')).toBe(base.state);
      expect(searchParams.get('iss')).toBe(config.endpoints.issuer);
      expect(searchParams.has('code')).toBe(false);
    }
    expect(grants.calls).toEqual([]);
  });

  it('forwards an actionable refusal description and keeps the default when none is given', async () => {
    const requested = authorizeUrl({
      ...base,
      org: crypto.randomUUID(),
      scope: KILO_API_UTS_SCOPES.permissionPolicyRead,
    });
    const actionable =
      'organization SSO is misconfigured; ask an organization admin to verify the organization has one active SSO connection and a verified domain';
    for (const [decision, expected] of [
      [{ status: 'refused', error: 'server_error', description: actionable }, actionable],
      [{ status: 'refused', error: 'server_error' }, 'the authorization could not be completed'],
    ] as const) {
      const grants = fakeGrants();
      const response = await call(
        requested.clone(),
        oauthDeps(grants.access, { handoff: async () => decision })
      );
      const { searchParams } = redirectOf(response);
      expect(searchParams.get('error')).toBe('server_error');
      expect(searchParams.get('error_description')).toBe(expected);
      expect(searchParams.get('state')).toBe(base.state);
      expect(searchParams.get('iss')).toBe(config.endpoints.issuer);
      expect(searchParams.has('code')).toBe(false);
      expect(grants.calls).toEqual([]);
    }
  });

  it('forwards a refusal description for prompt=none dependency failures', async () => {
    const actionable =
      'organization SSO is misconfigured; ask an organization admin to verify the organization has one active SSO connection and a verified domain';
    const knownClient = async (clientId: string) => ({
      kind: 'client' as const,
      client: {
        clientId,
        name: 'Example',
        redirectUris: ['https://client.example.com/callback'],
        authorizationCode: true,
        deviceGrant: false,
      },
    });
    const requested = authorizeUrl({
      ...base,
      client_id: THIRD_PARTY,
      redirect_uri: 'https://client.example.com/callback',
      dpop_jkt: '',
      scope: 'openid',
      prompt: 'none',
    });
    for (const [decision, expected] of [
      [{ status: 'refused', error: 'server_error', description: actionable }, actionable],
      [{ status: 'refused', error: 'server_error' }, 'the authorization could not be completed'],
    ] as const) {
      const grants = fakeGrants();
      const response = await call(
        requested.clone(),
        oauthDeps(grants.access, {
          clients: knownClient,
          handoff: async () => decision,
        })
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        error: 'server_error',
        error_description: expected,
      });
      expect(grants.calls).toEqual([]);
    }
  });

  it('issues a code bound to the DPoP key and returns it with state and iss', async () => {
    let pending: PendingAuthorization | undefined;
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const response = await call(
      authorizeUrl({
        ...base,
        resource: ['urn:kilo:service:gateway', 'urn:kilo:service:kilo-chat'],
      }),
      oauthDeps(grants.access, {
        handoff: async (request, next) => {
          pending = next;
          return await approve(request, next);
        },
      })
    );
    expect(response.status).toBe(302);
    const location = redirectOf(response);
    expect(`${location.origin}${location.pathname}`).toBe('http://127.0.0.1:4100/callback');
    expect(location.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('state')).toBe('state-1');
    expect(location.searchParams.get('iss')).toBe(config.endpoints.issuer);
    expect(pending).toMatchObject({
      scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
      audiences: ['gateway', 'kilo-chat'],
      client: { kind: 'first_party', clientClass: 'desktop' },
    });
    const issued = grants.calls[0].input as IssueCodeInput;
    expect(issued.client).toEqual({
      kind: 'first_party',
      clientId: 'kilo-cli',
      dpopJkt: Buffer.from(jkt, 'base64url'),
    });
    expect(issued.codeChallenge).toBe(base.code_challenge);
  });

  it('accepts an AI gateway endpoint URL as the resource of a gateway inference request', async () => {
    const resource = gatewayEndpointResource(config.environment, '/api/v1/messages');
    if (resource === null) throw new Error('missing AI gateway endpoint resource');
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const accepted = await call(
      authorizeUrl({ ...base, scope: KILO_GATEWAY_INFERENCE_SCOPE, resource }),
      oauthDeps(grants.access, { handoff: approve })
    );
    expect(redirectOf(accepted).searchParams.get('code')).not.toBeNull();
    expect(grants.calls).toMatchObject([
      {
        method: 'issueCode',
        input: {
          audiences: [KILO_GATEWAY_AUDIENCE],
          scopes: [KILO_GATEWAY_INFERENCE_SCOPE],
        },
      },
    ]);

    // Only the registered path names the gateway: a near miss is not its resource.
    const unregistered = fakeGrants();
    const refused = await call(
      authorizeUrl({ ...base, scope: KILO_GATEWAY_INFERENCE_SCOPE, resource: `${resource}/extra` }),
      oauthDeps(unregistered.access, { handoff: approve })
    );
    expect(redirectOf(refused).searchParams.get('error')).toBe('invalid_target');
    expect(unregistered.calls).toEqual([]);
  });

  it('persists more than eight registered CLI scopes for a personal grant', async () => {
    const cliScopes = Object.entries(UTS_SCOPE_REGISTRY)
      .filter(
        ([, entry]) =>
          entry.issuance === 'grant' &&
          entry.allowedClients.includes('kilo-cli') &&
          !entry.requiresOrgClaim
      )
      .map(([scope]) => scope)
      .sort();
    // The CLI's scopes span more audiences than one authorization may name; the audience limit
    // has its own test below, so this one keeps the scopes of the first audiences that fit.
    const audiences = [...new Set(cliScopes.map(scope => scope.split(':')[0]))].slice(
      0,
      UTS_MAX_TOKENS_PER_CALL
    );
    const scopes = cliScopes.filter(scope => audiences.includes(scope.split(':')[0]));
    expect(scopes.length).toBeGreaterThan(8);
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const response = await call(
      authorizeUrl({ ...base, scope: scopes.join(' ') }),
      oauthDeps(grants.access, { handoff: approve })
    );
    expect(redirectOf(response).searchParams.get('code')).not.toBeNull();
    expect(grants.calls).toEqual([
      { method: 'issueCode', input: expect.objectContaining({ scopes }) },
    ]);
  });

  it('accepts the public grant limit and refuses an otherwise valid scope beyond it', async () => {
    const policy = testScopes('gateway:models.read');
    if (policy === null) throw new Error('missing fixture scope');
    const scopes = Array.from(
      { length: UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES + 1 },
      (_, index) => `gateway:permission${index}`
    );
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const deps = oauthDeps(grants.access, { handoff: approve, scopes: () => policy });
    const refused = await call(authorizeUrl({ ...base, scope: scopes.join(' ') }), deps);
    expect(redirectOf(refused).searchParams.get('error')).toBe('invalid_scope');
    expect(grants.calls).toEqual([]);
    const accepted = await call(authorizeUrl({ ...base, scope: scopes.slice(1).join(' ') }), deps);
    expect(redirectOf(accepted).searchParams.get('code')).not.toBeNull();
    expect(grants.calls).toHaveLength(1);
  });

  it('refuses nine registered audiences before handing off to sign-in', async () => {
    const policy = testScopes('gateway:models.read');
    if (policy === null) throw new Error('missing fixture scope');
    const scopes = Array.from({ length: 9 }, (_, index) => `service${index}:read`);
    const grants = fakeGrants();
    const response = await call(
      authorizeUrl({ ...base, scope: scopes.join(' ') }),
      oauthDeps(grants.access, {
        scopes: scope => ({ ...policy, audience: scope.split(':')[0] }),
      })
    );
    expect(redirectOf(response).searchParams.get('error')).toBe('invalid_target');
    expect(grants.calls).toEqual([]);
  });

  it('validates named resources against scopes without the scope audience cap', async () => {
    const policy = testScopes('gateway:models.read');
    if (policy === null) throw new Error('missing fixture scope');
    const scopes = Array.from({ length: 9 }, (_, index) => `service${index}:read`);
    const grants = fakeGrants();
    const response = await call(
      authorizeUrl({
        ...base,
        scope: scopes.join(' '),
        resource: 'urn:kilo:service:service0',
      }),
      oauthDeps(grants.access, {
        scopes: scope => ({ ...policy, audience: scope.split(':')[0] }),
      })
    );
    expect(redirectOf(response).searchParams.get('error')).toBe('invalid_target');
    expect(redirectOf(response).searchParams.get('error_description')).toBe(
      'each resource must name a Kilo service that a scope belongs to'
    );
    expect(grants.calls).toEqual([]);
  });

  it('returns an unsupported response_mode error in the default query mode for a first-party client', async () => {
    const grants = fakeGrants();
    let handedOff = false;
    for (const response_mode of [['fragment'], ['query', 'query']]) {
      const response = await call(
        authorizeUrl({ ...base, response_mode }),
        oauthDeps(grants.access, {
          handoff: async () => {
            handedOff = true;
            return { status: 'denied' };
          },
        })
      );
      expect(response.status).toBe(302);
      const location = redirectOf(response);
      expect(`${location.origin}${location.pathname}`).toBe('http://127.0.0.1:4100/callback');
      expect(location.searchParams.get('error')).toBe('invalid_request');
      expect(location.searchParams.get('error_description')).toBe('response_mode must be query');
      expect(location.searchParams.get('state')).toBe(base.state);
      expect(location.searchParams.get('iss')).toBe(config.endpoints.issuer);
      expect(location.searchParams.has('code')).toBe(false);
    }
    expect(handedOff).toBe(false);
    expect(grants.calls).toEqual([]);
  });

  it('shows an error without redirecting for a bad client or redirect URI', async () => {
    const deps = oauthDeps(fakeGrants().access, {
      handoff: approve,
      clients: async () => ({ kind: 'refused', reason: 'document missing' }),
    });
    // An empty parameter counts as absent (RFC 6749 section 3.1).
    for (const [params, status, error] of [
      [{ ...base, client_id: 'nobody' }, 400, 'invalid_client'],
      [{ ...base, redirect_uri: 'http://localhost:4100/callback' }, 400, 'invalid_request'],
      [{ ...base, redirect_uri: '' }, 400, 'invalid_request'],
      [{ ...base, client_id: THIRD_PARTY }, 400, 'invalid_client'],
    ] as const) {
      const response = await call(authorizeUrl(params), deps);
      expect(response.headers.get('Location')).toBeNull();
      expect(response.status).toBe(status);
      expect(await errorOf(response)).toBe(error);
    }
  });

  it('only issues extension codes for an enrolled callback and a scope the registry admits', async () => {
    const redirect = 'https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/kilo-account';
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const deps = oauthDeps(grants.access, { handoff: approve });
    const enabled = { ...deps, config: { ...config, extensionRedirectUris: [redirect] } };
    const inputs = {
      ...base,
      client_id: 'kilo-extension',
      redirect_uri: redirect,
      resource: 'http://localhost:3000',
      scope: 'kilo-api:profile.read',
    };
    const disabled = await call(authorizeUrl(inputs), deps);
    expect(disabled.status).toBe(400);
    expect(disabled.headers.get('Location')).toBeNull();

    const wrongCallback = await call(
      authorizeUrl({ ...inputs, redirect_uri: `${redirect}/elsewhere` }),
      enabled
    );
    expect(wrongCallback.status).toBe(400);
    expect(wrongCallback.headers.get('Location')).toBeNull();

    const wrongScope = redirectOf(
      await call(authorizeUrl({ ...inputs, scope: 'kilo-api:sessions.write' }), enabled)
    );
    expect(wrongScope.searchParams.get('error')).toBe('invalid_scope');
    const wrongAudience = redirectOf(
      await call(authorizeUrl({ ...inputs, resource: 'http://localhost:3010' }), enabled)
    );
    expect(wrongAudience.searchParams.get('error')).toBe('invalid_target');
    const wrongTenant = redirectOf(
      await call(authorizeUrl({ ...inputs, org: crypto.randomUUID() }), enabled)
    );
    expect(wrongTenant.searchParams.get('error')).toBe('invalid_request');
    expect(grants.calls).toEqual([]);

    const approved = redirectOf(await call(authorizeUrl(inputs), enabled));
    expect(`${approved.origin}${approved.pathname}`).toBe(redirect);
    expect(approved.searchParams.get('state')).toBe(inputs.state);
    expect(approved.searchParams.get('iss')).toBe(config.endpoints.issuer);
    expect(approved.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(grants.calls).toMatchObject([
      {
        method: 'issueCode',
        input: {
          client: { kind: 'first_party', clientId: 'kilo-extension' },
          scopes: ['kilo-api:profile.read'],
          audiences: ['kilo-api'],
          orgId: null,
          extensionRedirectUris: [redirect],
        },
      },
    ]);
  });

  it.each([
    ['current', KILO_EXTENSION_ORG_AGENT_SCOPES],
    ['previous', KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES],
  ] as const)(
    'stores a selected organization only for the %s extension scope profile and approved target',
    async (_profile, orgScopes) => {
      const [redirect] = KILO_EXTENSION_RELEASE_REDIRECT_URIS;
      const resource = resourceOriginOf('production', KILO_API_AUDIENCE);
      if (redirect === undefined || resource === null)
        throw new Error('missing extension release origins');
      const orgId = crypto.randomUUID();
      const browserSessionId = crypto.randomUUID();
      const grants = fakeGrants({
        issueCode: async () => ({ outcome: 'issued', orgRole: 'member' }),
      });
      const inputs = {
        ...base,
        client_id: 'kilo-extension',
        redirect_uri: redirect,
        resource,
        scope: orgScopes.join(' '),
        org: orgId,
      };
      const depsFor = (approvedOrg: string | null) => ({
        ...oauthDeps(grants.access, {
          handoff: async () => ({
            status: 'approved',
            approval: {
              accountId: 'oauth/user',
              amr: ['sso'],
              authTime: new Date(),
              browserSessionId,
              clientKind: 'first_party',
              orgId: approvedOrg,
            },
          }),
        }),
        config: {
          ...config,
          environment: 'production' as const,
        },
      });
      const uncorrelated = redirectOf(
        await call(authorizeUrl({ ...inputs, state: '' }), depsFor(orgId))
      );
      expect(uncorrelated.searchParams.get('error')).toBe('invalid_request');
      const extraScope = redirectOf(
        await call(
          authorizeUrl({ ...inputs, scope: `${orgScopes.join(' ')} kilo-api:profile.read` }),
          depsFor(orgId)
        )
      );
      expect(extraScope.searchParams.get('error')).toBe('invalid_request');
      for (const other of [null, crypto.randomUUID()]) {
        const refused = redirectOf(await call(authorizeUrl(inputs), depsFor(other)));
        expect(refused.searchParams.get('error')).toBe('access_denied');
      }
      expect(grants.calls).toEqual([]);
      const approved = redirectOf(await call(authorizeUrl(inputs), depsFor(orgId)));
      expect(approved.searchParams.get('code')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(grants.calls).toMatchObject([
        {
          method: 'issueCode',
          input: {
            audiences: ['kilo-api'],
            browserSessionId,
            orgId,
            scopes: orgScopes,
          },
        },
      ]);
    }
  );

  it.each([
    ['another response type', { response_type: 'token' }, 'unsupported_response_type'],
    ['a plain PKCE method', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['no scope', { scope: '' }, 'invalid_scope'],
    [
      'nine resources',
      {
        scope: 'gateway:models.read',
        resource: Array.from({ length: 9 }, (_, index) => `urn:kilo:service:service${index}`),
      },
      'invalid_target',
    ],
    ['a resource no scope belongs to', { resource: 'urn:kilo:service:mcp' }, 'invalid_target'],
    ['no DPoP key for a first-party client', { dpop_jkt: '' }, 'invalid_request'],
    ['a repeated state', { state: ['a', 'b'] }, 'invalid_request'],
  ])(
    'redirects %s back with its error',
    async (_name, change: Record<string, string | string[]>, error) => {
      const grants = fakeGrants();
      const response = await call(
        authorizeUrl({ ...base, ...change }),
        oauthDeps(grants.access, { handoff: approve })
      );
      expect(response.status).toBe(302);
      const location = redirectOf(response);
      expect(location.searchParams.get('error')).toBe(error);
      expect(location.searchParams.get('iss')).toBe(config.endpoints.issuer);
      expect(grants.calls).toEqual([]);
    }
  );

  it('redirects a denial, passes an interaction through, and maps store outcomes', async () => {
    const denied = await call(
      authorizeUrl(base),
      oauthDeps(fakeGrants().access, { handoff: async () => ({ status: 'denied' }) })
    );
    expect(redirectOf(denied).searchParams.get('error')).toBe('access_denied');
    expect(redirectOf(denied).searchParams.get('state')).toBe('state-1');

    const page = new Response('sign in', { status: 200 });
    const interaction = await call(
      authorizeUrl(base),
      oauthDeps(fakeGrants().access, {
        handoff: async () => ({ status: 'interaction', response: page }),
      })
    );
    expect(await interaction.text()).toBe('sign in');

    const blocked = await call(
      authorizeUrl(base),
      oauthDeps(fakeGrants({ issueCode: async () => ({ outcome: 'access_denied' }) }).access, {
        handoff: approve,
      })
    );
    expect(redirectOf(blocked).searchParams.get('error')).toBe('access_denied');
    const limited = await call(
      authorizeUrl(base),
      oauthDeps(fakeGrants({ issueCode: async () => ({ outcome: 'grant_limit' }) }).access, {
        handoff: approve,
      })
    );
    const limitedLocation = redirectOf(limited);
    expect(limitedLocation.searchParams.get('error')).toBe('access_denied');
    expect(limitedLocation.searchParams.get('error_description')).toBe(GRANT_LIMIT_DESCRIPTION);

    const unavailable = await call(
      authorizeUrl(base),
      oauthDeps(
        fakeGrants({
          issueCode: async () => {
            throw storeFailure('retryable');
          },
        }).access,
        { handoff: approve }
      )
    );
    expect(redirectOf(unavailable).searchParams.get('error')).toBe('temporarily_unavailable');
    const broken = await call(
      authorizeUrl(base),
      oauthDeps(
        fakeGrants({
          issueCode: async () => {
            throw storeFailure('permanent');
          },
        }).access,
        { handoff: approve }
      )
    );
    expect(redirectOf(broken).searchParams.get('error')).toBe('server_error');
  });

  it('does not store a mobile diff code if the approval selects an organization', async () => {
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: 'owner' }) });
    const response = await call(
      authorizeUrl({
        ...base,
        client_id: 'kilo-mobile',
        redirect_uri: 'com.kilocode.kiloapp:/oauth/callback',
        scope: 'session-ingest:sessions.diff',
      }),
      oauthDeps(grants.access, {
        handoff: async (request, pending) => {
          const decision = await approve(request, pending);
          if (decision.status !== 'approved') return decision;
          return { ...decision, approval: { ...decision.approval, orgId: crypto.randomUUID() } };
        },
      })
    );
    expect(redirectOf(response).searchParams.get('error')).toBe('invalid_scope');
    expect(grants.calls).toEqual([]);
  });

  it('refuses an organization scope without an organization or with a role outside its roles', async () => {
    const issuedAs = (orgRole: UtsOrgRole | null) => async () =>
      ({ outcome: 'issued', orgRole }) as const;
    const scoped = { ...base, scope: 'ai-attribution:identity.read' };
    const without = fakeGrants({ issueCode: issuedAs(null) });
    const refused = await call(
      authorizeUrl(scoped),
      oauthDeps(without.access, { handoff: approve })
    );
    expect(redirectOf(refused).searchParams.get('error')).toBe('invalid_scope');
    expect(without.calls).toEqual([]);

    const org = crypto.randomUUID();
    const inOrg: AuthorizationHandoff = async (request, next) => {
      const decision = await approve(request, next);
      return decision.status === 'approved'
        ? { ...decision, approval: { ...decision.approval, orgId: org } }
        : decision;
    };
    // The code statement refuses a role outside the scope's roles itself (migration 0005), and
    // the endpoint hands out nothing.
    const roleRefused = fakeGrants({ issueCode: async () => ({ outcome: 'invalid_scope' }) });
    const admin = await call(
      authorizeUrl(scoped),
      oauthDeps(roleRefused.access, { handoff: inOrg })
    );
    expect(redirectOf(admin).searchParams.get('error')).toBe('invalid_scope');
    expect(redirectOf(admin).searchParams.get('code')).toBeNull();
    expect(roleRefused.calls.map(item => item.method)).toEqual(['issueCode']);

    for (const role of ['owner', 'member'] as const) {
      const withOrg = fakeGrants({ issueCode: issuedAs(role) });
      const issued = await call(
        authorizeUrl(scoped),
        oauthDeps(withOrg.access, { handoff: inOrg })
      );
      expect(redirectOf(issued).searchParams.get('code')).not.toBeNull();
      expect((withOrg.calls[0].input as IssueCodeInput).orgId).toBe(org);
    }
  });

  it('refuses an account-only scope bound to an organization before storing a code', async () => {
    const org = crypto.randomUUID();
    const inOrg: AuthorizationHandoff = async (request, pending) => {
      const decision = await approve(request, pending);
      return decision.status === 'approved'
        ? {
            status: 'approved',
            approval: {
              ...decision.approval,
              clientKind: 'first_party',
              browserSessionId: 'session-1',
              orgId: org,
            },
          }
        : decision;
    };
    const grants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: 'member' }),
    });
    const { dpop_jkt: _dpopJkt, ...webBase } = base;
    // The kilo-web authorization is served with the Web sign-in.
    const deps = oauthDeps(grants.access, {
      config,
      handoff: inOrg,
    });
    deps.web = { ...deps.web, keys: async () => ({ status: 'ready', keys: new Map() }) };
    const response = await call(
      authorizeUrl({
        ...webBase,
        client_id: 'kilo-web',
        redirect_uri: 'http://localhost:3000/api/auth/uts/callback',
        scope: 'session-ingest:instances.read',
      }),
      deps
    );
    expect(redirectOf(response).searchParams.get('error')).toBe('invalid_scope');
    expect(grants.calls).toEqual([]);
  });

  it('issues a personal mobile grant for the organization scopes without an organization', async () => {
    // A mobile sign-in names no organization: the organization write is a personal grant, and
    // creation acts before any organization exists. The Web receiver re-reads the target
    // organization and the caller's live membership before it writes.
    const scopes = ['kilo-api:organizations.create', 'kilo-api:organizations.write'];
    const grants = fakeGrants({ issueCode: async () => ({ outcome: 'issued', orgRole: null }) });
    const response = await call(
      authorizeUrl({
        ...base,
        client_id: KILO_MOBILE_CLIENT_ID,
        redirect_uri: 'com.kilocode.kiloapp:/oauth/callback',
        scope: scopes.join(' '),
      }),
      oauthDeps(grants.access, { handoff: approve })
    );
    const { searchParams } = redirectOf(response);
    expect(searchParams.get('error')).toBeNull();
    expect(searchParams.get('code')).not.toBeNull();
    expect(grants.calls).toEqual([
      { method: 'issueCode', input: expect.objectContaining({ scopes, orgId: null }) },
    ]);
  });

  const mobileAuthorize = (params: Record<string, string | string[]>) =>
    authorizeUrl({
      ...base,
      client_id: KILO_MOBILE_CLIENT_ID,
      redirect_uri: 'com.kilocode.kiloapp:/oauth/callback',
      scope: 'kilo-api:profile.read',
      ...params,
    });
  /** Runs the request only to read what the hand-off was given. */
  const pendingOf = async (
    request: Request,
    overrides: Parameters<typeof oauthDeps>[1] = {}
  ): Promise<PendingAuthorization | undefined> => {
    let pending: PendingAuthorization | undefined;
    await call(
      request,
      oauthDeps(fakeGrants().access, {
        ...overrides,
        handoff: async (_request, next) => {
          pending = next;
          return { status: 'denied' };
        },
      })
    );
    return pending;
  };

  it('carries a mobile provider hint to the hand-off so the sign-in starts that provider', async () => {
    const pending = await pendingOf(mobileAuthorize({ provider: 'google' }));
    expect(pending?.signInHint).toEqual({ kind: 'provider', provider: 'google' });
  });

  it('drops a malformed, repeated or unknown mobile provider hint', async () => {
    const providers: (string | string[])[] = ['evil', ['google', 'google']];
    for (const provider of providers) {
      const pending = await pendingOf(mobileAuthorize({ provider }));
      expect(pending).toBeDefined();
      expect(pending?.signInHint).toBeUndefined();
    }
  });

  it('carries the mobile SSO hint like the web BFF, and never a connection', async () => {
    const CONNECTION = 'conn_01E4ZCR3C56J083X43JQXF3JK5';
    const pending = await pendingOf(
      mobileAuthorize({ sso: 'true', domain: 'example.com', connection_id: CONNECTION })
    );
    expect(pending?.signInHint).toEqual({ kind: 'sso', domain: 'example.com' });
    expect(pending?.ssoConnectionId).toBeUndefined();
  });

  it('prefers the mobile SSO hint over a provider hint in the same request', async () => {
    const pending = await pendingOf(
      mobileAuthorize({ sso: 'true', domain: 'example.com', provider: 'google' })
    );
    expect(pending?.signInHint).toEqual({ kind: 'sso', domain: 'example.com' });
  });

  it('carries a valid login_hint address, normalized, to the hand-off', async () => {
    const pending = await pendingOf(mobileAuthorize({ login_hint: ' User@Example.COM ' }));
    expect(pending?.loginHint).toBe('user@example.com');
  });

  it('drops a malformed, repeated or oversized login_hint without failing the request', async () => {
    const hints: (string | string[])[] = [
      'not-an-address',
      '"><script>x</script>@example.com',
      'a <b@example.com>',
      ['a@example.com', 'b@example.com'],
      `${'a'.repeat(65)}@example.com`,
    ];
    for (const login_hint of hints) {
      const pending = await pendingOf(mobileAuthorize({ login_hint }));
      expect(pending).toBeDefined();
      expect(pending?.loginHint).toBeUndefined();
    }
  });

  it('derives the SSO hint domain from login_hint when the request names none', async () => {
    const pending = await pendingOf(
      mobileAuthorize({ sso: 'true', login_hint: 'user@corp.example' })
    );
    expect(pending?.signInHint).toEqual({ kind: 'sso', domain: 'corp.example' });
    expect(pending?.loginHint).toBe('user@corp.example');
    // An explicit domain wins over the address's.
    const named = await pendingOf(
      mobileAuthorize({ sso: 'true', domain: 'example.com', login_hint: 'user@corp.example' })
    );
    expect(named?.signInHint).toEqual({ kind: 'sso', domain: 'example.com' });
    // An invalid explicit domain falls back to the address's.
    const invalid = await pendingOf(
      mobileAuthorize({ sso: 'true', domain: 'not-a-domain', login_hint: 'user@corp.example' })
    );
    expect(invalid?.signInHint).toEqual({ kind: 'sso', domain: 'corp.example' });
  });

  it('does not start a provider for a third-party client that names one', async () => {
    const pending = await pendingOf(
      authorizeUrl({
        ...base,
        client_id: THIRD_PARTY,
        redirect_uri: 'https://client.example.com/callback',
        dpop_jkt: '',
        provider: 'google',
      }),
      {
        clients: async clientId => ({
          kind: 'client',
          client: {
            clientId,
            name: 'Example',
            redirectUris: ['https://client.example.com/callback'],
            authorizationCode: true,
            deviceGrant: false,
          },
        }),
      }
    );
    expect(pending).toBeDefined();
    expect(pending?.signInHint).toBeUndefined();
  });

  it('carries the WorkOS connection hint to the hand-off only for the web BFF', async () => {
    const CONNECTION = 'conn_01E4ZCR3C56J083X43JQXF3JK5';
    let publicPending: PendingAuthorization | undefined;
    await call(
      authorizeUrl({ ...base, connection_id: CONNECTION }),
      oauthDeps(fakeGrants().access, {
        handoff: async (_request, pending) => {
          publicPending = pending;
          return { status: 'denied' };
        },
      })
    );
    // The public client's request reached the hand-off, just without the connection hint.
    expect(publicPending).toBeDefined();
    expect(publicPending?.ssoConnectionId).toBeUndefined();

    let webPending: PendingAuthorization | undefined;
    const { dpop_jkt: _dpopJkt, ...webBase } = base;
    const deps = oauthDeps(fakeGrants().access, {
      config,
      handoff: async (_request, pending) => {
        webPending = pending;
        return { status: 'denied' };
      },
    });
    deps.web = { ...deps.web, keys: async () => ({ status: 'ready', keys: new Map() }) };
    await call(
      authorizeUrl({
        ...webBase,
        client_id: 'kilo-web',
        redirect_uri: 'http://localhost:3000/api/auth/uts/callback',
        scope: 'session-ingest:instances.read',
        connection_id: CONNECTION,
      }),
      deps
    );
    expect(webPending?.ssoConnectionId).toBe(CONNECTION);
    // The connection is its own hint: it never doubles as the page's SSO domain hint.
    expect(webPending?.signInHint).toBeUndefined();
  });

  /** A third-party client whose metadata names one redirect URI. */
  const knownClient: ThirdPartyClients = async clientId => ({
    kind: 'client',
    client: {
      clientId,
      name: 'Example',
      redirectUris: ['https://client.example.com/callback'],
      authorizationCode: true,
      deviceGrant: false,
    },
  });

  it('authorizes a third-party client from its metadata with the consent the hand-off names', async () => {
    const grants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    const response = await call(
      authorizeUrl({
        ...base,
        client_id: THIRD_PARTY,
        redirect_uri: 'https://client.example.com/callback',
        scope: KILO_GATEWAY_INFERENCE_SCOPE,
        dpop_jkt: '',
      }),
      oauthDeps(grants.access, { handoff: approve, clients: knownClient })
    );
    expect(redirectOf(response).searchParams.get('code')).not.toBeNull();
    expect((grants.calls[0].input as IssueCodeInput).client).toMatchObject({
      kind: 'third_party',
      clientId: THIRD_PARTY,
    });

    const lookupFailure = await call(
      authorizeUrl({
        ...base,
        client_id: THIRD_PARTY,
        redirect_uri: 'https://client.example.com/callback',
      }),
      oauthDeps(fakeGrants().access, {
        handoff: approve,
        clients: async () => ({ kind: 'unavailable', retryAfterSeconds: 60 }),
      })
    );
    expect(lookupFailure.status).toBe(503);
    expect(lookupFailure.headers.get('Retry-After')).not.toBeNull();
    expect(lookupFailure.headers.get('Location')).toBeNull();
  });

  it('does not increase the third-party authorization cap for otherwise valid scopes', async () => {
    const policy = testScopes('gateway:models.read');
    if (policy === null) throw new Error('missing fixture scope');
    const scopes = Array.from({ length: 9 }, (_, index) => `gateway:permission${index}`);
    const grants = fakeGrants();
    const response = await call(
      authorizeUrl({
        ...base,
        client_id: THIRD_PARTY,
        redirect_uri: 'https://client.example.com/callback',
        dpop_jkt: '',
        scope: scopes.join(' '),
      }),
      oauthDeps(grants.access, { clients: knownClient, scopes: () => policy })
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
    expect(await errorOf(response)).toBe('invalid_scope');
    expect(grants.calls).toEqual([]);
  });

  it.each([
    ['an unsupported response type', { response_type: 'token' }, 'unsupported_response_type'],
    ['no PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['a repeated state', { state: ['one', 'two'] }, 'invalid_request'],
    ['an unknown scope', { scope: 'gateway:unknown.read' }, 'invalid_scope'],
    ['a DPoP key', { dpop_jkt: jkt }, 'invalid_request'],
  ])(
    'shows a third-party error before the hand-off for %s, never a redirect to the URI its own document lists',
    async (_name, change, error) => {
      let handedOff = false;
      const response = await call(
        authorizeUrl({
          ...base,
          client_id: THIRD_PARTY,
          redirect_uri: 'https://client.example.com/callback',
          dpop_jkt: '',
          ...change,
        }),
        oauthDeps(fakeGrants().access, {
          clients: knownClient,
          handoff: async () => {
            handedOff = true;
            return { status: 'denied' };
          },
        })
      );
      expect(response.status).toBe(400);
      expect(response.headers.get('Location')).toBeNull();
      expect(await errorOf(response)).toBe(error);
      expect(handedOff).toBe(false);
    }
  );

  it('redirects a third-party denial once the user acted in the hand-off', async () => {
    const response = await call(
      authorizeUrl({
        ...base,
        client_id: THIRD_PARTY,
        redirect_uri: 'https://client.example.com/callback',
        dpop_jkt: '',
      }),
      oauthDeps(fakeGrants().access, {
        clients: knownClient,
        handoff: async () => ({ status: 'denied' }),
      })
    );
    expect(response.status).toBe(302);
    expect(redirectOf(response).origin).toBe('https://client.example.com');
    expect(redirectOf(response).searchParams.get('error')).toBe('access_denied');
  });

  it.each(['data:text/html,hi', 'javascript:alert(1)'])(
    'refuses a cached redirect URI %s the blocklist refuses',
    async uri => {
      const response = await call(
        authorizeUrl({ ...base, client_id: THIRD_PARTY, redirect_uri: uri, dpop_jkt: '' }),
        oauthDeps(fakeGrants().access, {
          clients: async clientId => ({
            kind: 'client',
            client: {
              clientId,
              name: 'Example',
              redirectUris: [uri],
              authorizationCode: true,
              deviceGrant: false,
            },
          }),
        })
      );
      expect(response.status).toBe(400);
      expect(response.headers.get('Location')).toBeNull();
      expect(await errorOf(response)).toBe('invalid_request');
    }
  );

  it.each([
    'cursor://anysphere.cursor-retrieval/oauth/callback',
    'vscode://vscode.github-authentication/did-authenticate',
  ])('accepts the private-use redirect %s of a real MCP client', async uri => {
    const response = await call(
      authorizeUrl({ ...base, client_id: THIRD_PARTY, redirect_uri: uri, dpop_jkt: '' }),
      oauthDeps(fakeGrants().access, {
        clients: async clientId => ({
          kind: 'client',
          client: {
            clientId,
            name: 'Example',
            redirectUris: [uri],
            authorizationCode: true,
            deviceGrant: false,
          },
        }),
        handoff: async () => ({ status: 'denied' }),
      })
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')?.startsWith(uri)).toBe(true);
  });

  it('answers 429 with Retry-After when the network used its metadata fetch allowance', async () => {
    let address: string | null = 'unset';
    const request = authorizeUrl({
      ...base,
      client_id: THIRD_PARTY,
      redirect_uri: 'https://client.example.com/callback',
    });
    const response = await call(
      new Request(request, { headers: { 'CF-Connecting-IP': '203.0.113.9' } }),
      oauthDeps(fakeGrants().access, {
        clients: async (_clientId, from) => {
          address = from;
          return { kind: 'rate_limited', retryAfterSeconds: 17 };
        },
      })
    );
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('17');
    expect(response.headers.get('Location')).toBeNull();
    expect(await errorOf(response)).toBe('temporarily_unavailable');
    expect(address).toBe('203.0.113.9');
  });

  it.each([
    ['an unregistered scope', 'kilo-cli', 'gateway:unknown.read'],
    ['a scope of another first-party client', 'kilo-cli', 'user-data-export:exports.dispatch'],
    ['a scope for the web app only', 'kilo-cli', 'uts:security.read'],
    ['a scope that is not third-party-safe', THIRD_PARTY, 'kilo-api:profile.read'],
    ['a first-party-only service scope', THIRD_PARTY, 'event-service:events.subscribe'],
    ['an exchange-only scope for a third-party client', THIRD_PARTY, 'kilo-api:mcp.read'],
    ['an exchange-only scope for the CLI', 'kilo-cli', 'kilo-api:mcp.read'],
    ['the exchange-only call scope for a third-party client', THIRD_PARTY, 'kilo-api:mcp.call'],
    ['the exchange-only call scope for the CLI', 'kilo-cli', 'kilo-api:mcp.call'],
    ['invoke consent for the CLI loopback', 'kilo-cli', KILO_MCP_CATALOG_INVOKE_SCOPE],
  ])('refuses %s before the hand-off and stores nothing', async (_name, clientId, scope) => {
    const grants = fakeGrants({
      issueCode: async () => ({ outcome: 'issued', orgRole: null }),
    });
    let handedOff = false;
    const thirdParty = clientId === THIRD_PARTY;
    const response = await call(
      authorizeUrl({
        ...base,
        client_id: clientId,
        scope,
        ...(thirdParty
          ? { redirect_uri: 'https://client.example.com/callback', dpop_jkt: '' }
          : {}),
      }),
      oauthDeps(grants.access, {
        clients: knownClient,
        handoff: async (request, next) => {
          handedOff = true;
          return await approve(request, next);
        },
      })
    );
    if (thirdParty) {
      expect(response.status).toBe(400);
      expect(response.headers.get('Location')).toBeNull();
      expect(await errorOf(response)).toBe('invalid_scope');
    } else {
      expect(redirectOf(response).searchParams.get('error')).toBe('invalid_scope');
      expect(redirectOf(response).searchParams.get('code')).toBeNull();
    }
    expect(handedOff).toBe(false);
    expect(grants.calls.filter(item => item.method === 'issueCode')).toEqual([]);
  });
});

describe('anonymous token endpoint limits', () => {
  it('limits /revoke before the identity store', async () => {
    const grants = fakeGrants({
      revoke: async () => ({ outcome: 'unknown', feedEntries: [] }),
    });
    const deps = oauthDeps(grants.access);
    const address = '192.0.2.20';
    const submit = (clientId: string, clientIp = address) =>
      call(
        formRequest(
          '/revoke',
          { token: randomCredential(), client_id: clientId },
          { 'CF-Connecting-IP': clientIp }
        ),
        deps
      );
    for (let request = 0; request < 60; request++) {
      expect((await submit(THIRD_PARTY)).status).toBe(200);
    }

    const limited = await submit('https://another.example.com/metadata.json');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(grants.calls).toHaveLength(60);
    expect((await submit(THIRD_PARTY, '192.0.2.22')).status).toBe(200);
    expect(grants.calls).toHaveLength(61);
  });

  it('releases the anonymous token refusal slot for authenticated kilo-web callers, while keeping it for unauthenticated refusals', async () => {
    const pair = await generateKeyPair('Ed25519', { extractable: true });
    const pub = await exportJWK(pair.publicKey);
    const kid = `${KILO_WEB_KID_PREFIX}${await calculateJwkThumbprint(pub)}`;
    const jwksRaw = JSON.stringify({ keys: [{ ...pub, kid, alg: 'EdDSA', use: 'sig' }] });
    const keys = await webClientKeys({ KILO_WEB_CLIENT_JWKS: jwksRaw });
    const webAddress = '192.0.2.91';
    const anonAddress = '192.0.2.92';
    const verifier = randomCredential();
    const validCode = randomCredential();
    const signAssertion = async () => {
      const now = Math.floor(Date.now() / 1000);
      return await new SignJWT({
        iss: KILO_WEB_CLIENT_ID,
        sub: KILO_WEB_CLIENT_ID,
        aud: config.endpoints.issuer,
        iat: now,
        exp: now + 60,
        jti: `web-jti-${crypto.randomUUID()}`,
      })
        .setProtectedHeader({ alg: 'EdDSA', kid, typ: 'client-authentication+jwt' })
        .sign(pair.privateKey);
    };
    const nowMs = Date.now();
    const baseDeps = oauthDeps(fakeGrants().access);
    const deps = oauthDeps(fakeGrants().access, {
      web: {
        ...baseDeps.web,
        keys: async () => keys,
        sessions: async work =>
          await work({
            exchangeCode: async (input: { codeHash: Uint8Array }) => {
              if (
                Buffer.from(input.codeHash).equals(
                  Buffer.from(
                    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(validCode))
                  )
                )
              ) {
                return {
                  outcome: 'issued',
                  subjectId: 'user-1',
                  orgId: null,
                  orgRole: null,
                  authTime: new Date(nowMs),
                  amr: ['passkey'],
                  scopes: ['uts:browser-session.read'],
                  tokenIds: [crypto.randomUUID()],
                  mintTime: new Date(nowMs),
                  session: {
                    sessionId: crypto.randomUUID(),
                    subject: 'user-1',
                    authTime: new Date(nowMs),
                    amr: ['passkey'],
                    sso: null,
                    issuedAt: new Date(nowMs),
                    idleExpiresAt: new Date(nowMs + 3_600_000),
                    expiresAt: new Date(nowMs + 86_400_000),
                  },
                };
              }
              return { outcome: 'invalid_grant' };
            },
          } as never),
      },
    });
    for (let attempt = 0; attempt < 125; attempt++) {
      const response = await call(
        formRequest(
          '/token',
          {
            grant_type: UTS_GRANT_TYPES.authorizationCode,
            code: 'bogus-code',
            code_verifier: verifier,
            client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
            client_assertion: await signAssertion(),
          },
          { 'CF-Connecting-IP': webAddress }
        ),
        deps
      );
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_grant');
    }
    const succeeded = await call(
      formRequest(
        '/token',
        {
          grant_type: UTS_GRANT_TYPES.authorizationCode,
          code: validCode,
          code_verifier: verifier,
          client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
          client_assertion: await signAssertion(),
        },
        { 'CF-Connecting-IP': webAddress }
      ),
      deps
    );
    expect(succeeded.status).toBe(200);

    for (let attempt = 0; attempt < 120; attempt++) {
      const response = await call(
        formRequest(
          '/token',
          {
            grant_type: UTS_GRANT_TYPES.authorizationCode,
            code: 'bogus-code',
            code_verifier: verifier,
            client_id: 'kilo-cli',
            redirect_uri: 'http://127.0.0.1:4100/callback',
          },
          { 'CF-Connecting-IP': anonAddress }
        ),
        deps
      );
      expect(response.status).toBe(400);
    }
    const limited = await call(
      formRequest(
        '/token',
        {
          grant_type: UTS_GRANT_TYPES.authorizationCode,
          code: 'bogus-code',
          code_verifier: verifier,
          client_id: 'kilo-cli',
          redirect_uri: 'http://127.0.0.1:4100/callback',
        },
        { 'CF-Connecting-IP': anonAddress }
      ),
      deps
    );
    expect(limited.status).toBe(429);
  });

  it('limits /introspect before checking a first-party DPoP proof', async () => {
    const grants = fakeGrants({ introspect: async () => ({ outcome: 'inactive' }) });
    const deps = oauthDeps(grants.access);
    const address = '192.0.2.23';
    const headers = { 'CF-Connecting-IP': address };
    const key = await dpopKey();
    const body = {
      token: firstPartyRefreshToken(crypto.randomUUID(), randomCredential()),
      client_id: 'kilo-cli',
    };
    for (let request = 0; request < 60; request++) {
      const proof = await dpopProof(key, INTROSPECT_URL);
      expect(
        (await call(formRequest('/introspect', body, { ...headers, DPoP: proof }), deps)).status
      ).toBe(200);
    }

    const limited = await call(formRequest('/introspect', body, headers), deps);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(grants.calls).toHaveLength(60);
    const otherIpProof = await dpopProof(key, INTROSPECT_URL);
    expect(
      (
        await call(
          formRequest('/introspect', body, {
            'CF-Connecting-IP': '192.0.2.24',
            DPoP: otherIpProof,
          }),
          deps
        )
      ).status
    ).toBe(200);
    expect(grants.calls).toHaveLength(61);
  });
});

describe('revocation endpoint', () => {
  it('revokes a pre-registered client refresh token and publishes the family revocation', async () => {
    const entry = { ...grantEntry(), kind: 'third_party_family' as const, revokedBefore: null };
    const grants = fakeGrants({
      revoke: async () => ({ outcome: 'revoked', feedEntries: [entry] }),
    });
    const feed = recordingPublisher();
    const response = await call(
      formRequest('/revoke', { client_id: PREREGISTERED, token: randomCredential() }),
      oauthDeps(grants.access, { publish: feed.publish })
    );
    expect(response.status).toBe(200);
    expect(grants.calls).toEqual([
      { method: 'revoke', input: expect.objectContaining({ clientId: PREREGISTERED }) },
    ]);
    expect(feed.batches).toEqual([[entry]]);
  });

  it('revokes a refresh token, publishes its feed entry, and answers 200 for unknown and malformed tokens', async () => {
    const entry = grantEntry();
    const grants = fakeGrants({
      revoke: async () => ({ outcome: 'revoked', feedEntries: [entry] }),
    });
    const feed = recordingPublisher();
    const token = firstPartyRefreshToken(crypto.randomUUID(), randomCredential());
    const revoked = await call(
      formRequest('/revoke', { token, client_id: 'kilo-cli' }),
      oauthDeps(grants.access, { publish: feed.publish })
    );
    expect(revoked.status).toBe(200);
    expect(grants.calls).toHaveLength(1);
    expect(feed.batches).toEqual([[entry]]);

    const unknown = fakeGrants({ revoke: async () => ({ outcome: 'unknown', feedEntries: [] }) });
    expect(
      (
        await call(
          formRequest('/revoke', { token, client_id: 'kilo-cli' }),
          oauthDeps(unknown.access)
        )
      ).status
    ).toBe(200);
    const none = fakeGrants();
    expect(
      (
        await call(
          formRequest('/revoke', { token: 'nonsense', client_id: 'kilo-cli' }),
          oauthDeps(none.access)
        )
      ).status
    ).toBe(200);
    expect(none.calls).toEqual([]);
  });

  it('refuses an access token and an unknown client', async () => {
    // A compact JWS shape; the endpoint refuses it before any lookup.
    const jwt = ['eyJhbGciOiJFZERTQSJ9', 'eyJzdWIiOiJ4In0', 'c2ln'].join('.');
    expect(
      await errorOf(
        await call(
          formRequest('/revoke', { token: jwt, client_id: 'kilo-cli' }),
          oauthDeps(fakeGrants().access)
        )
      )
    ).toBe('unsupported_token_type');
    const unknown = await call(
      formRequest('/revoke', { token: randomCredential(), client_id: 'nobody' }),
      oauthDeps(fakeGrants().access)
    );
    expect(unknown.status).toBe(400);
  });

  it('answers 200 for another client token (no oracle) and for unknown tokens without publishing feed entries', async () => {
    const mismatchGrants = fakeGrants({
      revoke: async () => ({ outcome: 'client_mismatch', feedEntries: [] }),
    });
    const mismatchFeed = recordingPublisher();
    const mismatch = await call(
      formRequest('/revoke', { token: randomCredential(), client_id: THIRD_PARTY }),
      oauthDeps(mismatchGrants.access, { publish: mismatchFeed.publish })
    );
    expect(mismatchGrants.calls).toHaveLength(1);
    expect(mismatch.status).toBe(200);
    expect(await mismatch.text()).toBe('');
    expect(mismatchFeed.batches).toHaveLength(0);

    const unknownGrants = fakeGrants({
      revoke: async () => ({ outcome: 'unknown', feedEntries: [] }),
    });
    const unknown = await call(
      formRequest('/revoke', { token: randomCredential(), client_id: THIRD_PARTY }),
      oauthDeps(unknownGrants.access)
    );
    expect(unknownGrants.calls).toHaveLength(1);
    expect(unknown.status).toBe(200);
    expect(await unknown.text()).toBe('');
  });

  it('answers 503 when neither feed object took the entry, and the revocation stands', async () => {
    const grants = fakeGrants({
      revoke: async () => ({ outcome: 'revoked', feedEntries: [grantEntry()] }),
    });
    const feed = recordingPublisher('unpublished');
    const response = await call(
      formRequest('/revoke', { token: randomCredential(), client_id: THIRD_PARTY }),
      oauthDeps(grants.access, { publish: feed.publish })
    );
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toBe('temporarily_unavailable');
    expect(grants.calls).toHaveLength(1);
    expect(feed.batches).toHaveLength(1);
  });

  it('answers 503 and 500 for store failures', async () => {
    for (const [failure, status] of [
      ['retryable', 503],
      ['permanent', 500],
    ] as const) {
      const grants = fakeGrants({
        revoke: async () => {
          throw storeFailure(failure);
        },
      });
      const response = await call(
        formRequest('/revoke', { token: randomCredential(), client_id: THIRD_PARTY }),
        oauthDeps(grants.access)
      );
      expect(response.status).toBe(status);
    }
  });

  it('authenticates kilo-web via single-use private_key_jwt and supports attest_jwt_client_auth on /revoke', async () => {
    const pair = await generateKeyPair('Ed25519', { extractable: true });
    const pub = await exportJWK(pair.publicKey);
    const kid = `${KILO_WEB_KID_PREFIX}${await calculateJwkThumbprint(pub)}`;
    const jwksRaw = JSON.stringify({ keys: [{ ...pub, kid, alg: 'EdDSA', use: 'sig' }] });
    const keys = await webClientKeys({ KILO_WEB_CLIENT_JWKS: jwksRaw });
    const now = Math.floor(Date.now() / 1000);
    const jti = `revoke-assertion-${crypto.randomUUID()}`;
    const assertion = await new SignJWT({
      iss: KILO_WEB_CLIENT_ID,
      sub: KILO_WEB_CLIENT_ID,
      aud: config.endpoints.issuer,
      iat: now,
      exp: now + 60,
      jti,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid, typ: 'client-authentication+jwt' })
      .sign(pair.privateKey);

    const seenJtis = new Set<string>();
    const revokedClients: string[] = [];
    const grants = fakeGrants({
      consumeJti: async use => {
        if (seenJtis.has(use.jti)) return false;
        seenJtis.add(use.jti);
        return true;
      },
      revoke: async input => {
        revokedClients.push(input.clientId);
        return { outcome: 'revoked', feedEntries: [] };
      },
    });
    const depsWithWeb = oauthDeps(grants.access, {
      web: { ...oauthDeps(grants.access).web, keys: async () => keys },
    });

    const ok = await call(
      formRequest('/revoke', {
        token: randomCredential(),
        client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
        client_assertion: assertion,
      }),
      depsWithWeb
    );
    expect(ok.status).toBe(200);

    // Replaying the same client assertion jti fails closed with 400 invalid_client (RFC 6749 §5.2).
    const replay = await call(
      formRequest('/revoke', {
        token: randomCredential(),
        client_assertion_type: UTS_CLIENT_ASSERTION_TYPE,
        client_assertion: assertion,
      }),
      depsWithWeb
    );
    expect(replay.status).toBe(400);
    expect(await errorOf(replay)).toBe('invalid_client');

    // Valid attest_jwt_client_auth on /revoke authenticates the client and calls grants.revoke.
    const attesterPair = await generateKeyPair('ES256', { extractable: true });
    const instancePair = await generateKeyPair('ES256', { extractable: true });
    const instancePub = await exportJWK(instancePair.publicKey);
    const attesterIssuer = 'https://attester.example.com';
    const attJwt = await new SignJWT({ cnf: { jwk: instancePub } })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation+jwt', kid: 'att-1' })
      .setIssuer(attesterIssuer)
      .setSubject(KILO_MOBILE_CLIENT_ID)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(attesterPair.privateKey);
    const popJwt = await new SignJWT({ jti: crypto.randomUUID() })
      .setProtectedHeader({ alg: 'ES256', typ: 'oauth-client-attestation-pop+jwt' })
      .setIssuer(KILO_MOBILE_CLIENT_ID)
      .setAudience(config.endpoints.issuer)
      .setIssuedAt()
      .sign(instancePair.privateKey);
    const attesterDeps = oauthDeps(grants.access, {
      clientAttesters: () => ({
        status: 'ready',
        keyOf: iss => (iss === attesterIssuer ? () => attesterPair.publicKey : null),
      }),
    });
    const revokesBefore = revokedClients.length;
    const okAttest = await call(
      formRequest(
        '/revoke',
        { token: randomCredential(), client_id: KILO_MOBILE_CLIENT_ID },
        {
          [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: attJwt,
          [UTS_CLIENT_ATTESTATION_HEADERS.pop]: popJwt,
        }
      ),
      attesterDeps
    );
    expect(okAttest.status).toBe(200);
    expect(revokedClients.length).toBe(revokesBefore + 1);
    expect(revokedClients.at(-1)).toBe(KILO_MOBILE_CLIENT_ID);

    // Invalid client attestation header on /revoke is refused with 401 invalid_client.
    const badAttest = await call(
      formRequest(
        '/revoke',
        { token: randomCredential(), client_id: KILO_MOBILE_CLIENT_ID },
        { [UTS_CLIENT_ATTESTATION_HEADERS.attestation]: 'not-a-jwt' }
      ),
      attesterDeps
    );
    expect(badAttest.status).toBe(401);
    expect(await errorOf(badAttest)).toBe('invalid_client');

    // RFC 8414 metadata advertises private_key_jwt and attest_jwt_client_auth for revocation.
    const meta = authorizationServerMetadata(
      config,
      { kind: 'ready', deps: attesterDeps },
      { webClientReady: true, deviceServed: false, parServed: false }
    );
    expect(meta.revocation_endpoint_auth_methods_supported).toEqual([
      'none',
      'private_key_jwt',
      UTS_ATTEST_JWT_CLIENT_AUTH,
    ]);
    expect(meta.revocation_endpoint_auth_signing_alg_values_supported).toContain('EdDSA');
  });
});

describe('introspection endpoint', () => {
  const active = {
    grantId: crypto.randomUUID(),
    subjectId: 'oauth/user',
    scopes: ['gateway:models.read', 'mcp:tools.read'],
    issuedAt: new Date(1_800_000_000_000),
    expiresAt: new Date(1_802_592_000_000),
  };

  it('answers an active first-party grant to its own client with a DPoP proof', async () => {
    const key = await dpopKey();
    const grants = fakeGrants({
      introspect: async () => ({ outcome: 'active', kind: 'first_party', ...active }),
    });
    const token = firstPartyRefreshToken(active.grantId, randomCredential());
    const proof = await dpopProof(key, INTROSPECT_URL);
    const response = await call(
      formRequest('/introspect', { token, client_id: 'kilo-cli' }, { DPoP: proof }),
      oauthDeps(grants.access)
    );
    expect(IntrospectionResponseSchema.parse(await response.json())).toEqual({
      active: true,
      token_type: 'refresh_token',
      client_id: 'kilo-cli',
      sub: 'oauth/user',
      scope: 'gateway:models.read mcp:tools.read',
      iat: 1_800_000_000,
      exp: 1_802_592_000,
      iss: config.endpoints.issuer,
      sid: active.grantId,
    });
    const body = {
      active: true,
      client_id: 'kilo-cli',
      sub: 'oauth/user',
      scope: 'gateway:models.read',
      iat: 1_800_000_000,
      exp: 1_802_592_000,
      iss: config.endpoints.issuer,
      sid: active.grantId,
    };
    expect(IntrospectionResponseSchema.safeParse(body).success).toBe(true);
    expect(
      IntrospectionResponseSchema.safeParse({ ...body, token_type: 'access_token' }).success
    ).toBe(false);
    const input = grants.calls[0].input as IntrospectInput;
    expect(input.proof?.jti).toBe(decodeJwt(proof).jti);
    expect(Buffer.from(input.proof?.jkt ?? [])).toEqual(key.thumbprint);
  });

  it('refuses a first-party proof the statement recorded before', async () => {
    const grants = fakeGrants({ introspect: async () => ({ outcome: 'dpop_replay' }) });
    const response = await call(
      formRequest(
        '/introspect',
        {
          token: firstPartyRefreshToken(active.grantId, randomCredential()),
          client_id: 'kilo-cli',
        },
        { DPoP: await dpopProof(await dpopKey(), INTROSPECT_URL) }
      ),
      oauthDeps(grants.access)
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_dpop_proof');
  });

  it('needs the proof for the introspection URL from a first-party client', async () => {
    const token = firstPartyRefreshToken(active.grantId, randomCredential());
    const wrongUrl = await call(
      formRequest(
        '/introspect',
        { token, client_id: 'kilo-cli' },
        { DPoP: await dpopProof(await dpopKey()) }
      ),
      oauthDeps(fakeGrants().access)
    );
    expect(await errorOf(wrongUrl)).toBe('invalid_dpop_proof');
  });

  it('refuses third-party public clients on /introspect per RFC 7662 section 2.1', async () => {
    const grants = fakeGrants();
    const response = await call(
      formRequest('/introspect', { token: randomCredential(), client_id: THIRD_PARTY }),
      oauthDeps(grants.access)
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('unauthorized_client');
    expect(grants.calls).toEqual([]);
  });

  it('refuses an access token or a random token without a DPoP proof per RFC 7662 section 2.1', async () => {
    const none = fakeGrants({ introspect: async () => ({ outcome: 'inactive' }) });
    const jwt = ['eyJhbGciOiJFZERTQSJ9', 'eyJzdWIiOiJ4In0', 'c2ln'].join('.');
    for (const token of [jwt, randomCredential()]) {
      const response = await call(
        formRequest('/introspect', { token, client_id: 'kilo-cli' }),
        oauthDeps(none.access)
      );
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe('invalid_dpop_proof');
    }
    expect(none.calls).toEqual([]);
  });

  it('answers inactive for an access token, a non-refresh token and an unknown first-party token', async () => {
    const none = fakeGrants({ introspect: async () => ({ outcome: 'inactive' }) });
    const key = await dpopKey();
    const jwt = ['eyJhbGciOiJFZERTQSJ9', 'eyJzdWIiOiJ4In0', 'c2ln'].join('.');
    expect(
      await (
        await call(
          formRequest(
            '/introspect',
            { token: jwt, client_id: 'kilo-cli' },
            { DPoP: await dpopProof(key, INTROSPECT_URL) }
          ),
          oauthDeps(none.access)
        )
      ).json()
    ).toEqual({ active: false });
    expect(
      await (
        await call(
          formRequest(
            '/introspect',
            { token: randomCredential(), client_id: 'kilo-cli' },
            { DPoP: await dpopProof(key, INTROSPECT_URL) }
          ),
          oauthDeps(none.access)
        )
      ).json()
    ).toEqual({ active: false });
    expect(
      await (
        await call(
          formRequest(
            '/introspect',
            {
              token: firstPartyRefreshToken(active.grantId, randomCredential()),
              client_id: 'kilo-cli',
            },
            { DPoP: await dpopProof(key, INTROSPECT_URL) }
          ),
          oauthDeps(none.access)
        )
      ).json()
    ).toEqual({ active: false });
    expect(none.calls).toHaveLength(1);
  });

  it('answers 503 instead of inactive while a prepared hold masks the account', async () => {
    const grants = fakeGrants({
      introspect: async () => ({ outcome: 'temporarily_unavailable' }),
    });
    const key = await dpopKey();
    const response = await call(
      formRequest(
        '/introspect',
        {
          token: firstPartyRefreshToken(active.grantId, randomCredential()),
          client_id: 'kilo-cli',
        },
        { DPoP: await dpopProof(key, INTROSPECT_URL) }
      ),
      oauthDeps(grants.access)
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await errorOf(response)).toBe('temporarily_unavailable');
  });

  it('refuses a request without a known client and answers 503 for a store failure', async () => {
    expect(
      (
        await call(
          formRequest('/introspect', { token: randomCredential() }),
          oauthDeps(fakeGrants().access)
        )
      ).status
    ).toBe(400);
    const unknown = await call(
      formRequest('/introspect', { token: randomCredential(), client_id: 'nobody' }),
      oauthDeps(fakeGrants().access)
    );
    expect(unknown.status).toBe(400);
    expect(await errorOf(unknown)).toBe('invalid_client');
    const failing = fakeGrants({
      introspect: async () => {
        throw storeFailure('retryable');
      },
    });
    const key = await dpopKey();
    expect(
      (
        await call(
          formRequest(
            '/introspect',
            {
              token: firstPartyRefreshToken(active.grantId, randomCredential()),
              client_id: 'kilo-cli',
            },
            { DPoP: await dpopProof(key, INTROSPECT_URL) }
          ),
          oauthDeps(failing.access)
        )
      ).status
    ).toBe(503);
  });
});

describe('mint Worker wiring', () => {
  const unprovisioned: Env = { ...env, IDENTITY_STORE: undefined };
  const fetchMint = (request: Request, target: Env = env) =>
    handleRequest(request, target, createExecutionContext());
  const metadata = async (response: Response) =>
    AuthorizationServerMetadataSchema.parse(await response.json());
  const metadataRequest = () =>
    new Request(`${config.endpoints.issuer}/.well-known/oauth-authorization-server`);

  it('serves no OAuth endpoint while the identity store is unbound', async () => {
    expect(
      (await fetchMint(formRequest('/token', { grant_type: 'refresh_token' }), unprovisioned))
        .status
    ).toBe(404);
    // RFC 8414 section 3.2 forbids the empty flow lists a document would carry: no document yet.
    const unbound = await fetchMint(metadataRequest(), unprovisioned);
    expect(unbound.status).toBe(503);
    expect(unbound.headers.get('Retry-After')).toBe('2');
    expect(await unbound.json()).toEqual({ error: 'temporarily_unavailable' });
  });

  it('lists the authorization, token, revocation and introspection endpoints once the store is bound, and the device grant only with its user-code secret', async () => {
    const deployed = await metadata(await fetchMint(metadataRequest()));
    expect(deployed).toMatchObject({
      authorization_endpoint: `${config.endpoints.issuer}/authorize`,
      token_endpoint: `${config.endpoints.issuer}/token`,
      revocation_endpoint: `${config.endpoints.issuer}/revoke`,
      registration_endpoint: `${config.endpoints.issuer}/register`,
      grant_types_supported: [
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:token-exchange',
        'urn:ietf:params:oauth:grant-type:jwt-bearer',
      ],
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      authorization_response_iss_parameter_supported: true,
      service_documentation: 'https://kilo.ai/docs/gateway/oauth',
      authorization_details_types_supported: ['kilo_mcp_tool'],
    });
    expect(deployed.introspection_endpoint).toBeUndefined();
    expect(deployed.introspection_endpoint_auth_methods_supported).toBeUndefined();
    expect(deployed.dpop_signing_alg_values_supported).toBeUndefined();
    expect(deployed.device_authorization_endpoint).toBeUndefined();
    expect(
      (await fetchMint(formRequest('/device_authorization', { client_id: 'kilo-cli' }))).status
    ).toBe(404);

    const withDevice = await metadata(
      await fetchMint(metadataRequest(), {
        ...env,
        ...envSettings({ DEVICE_USER_CODE_KEY: 'A'.repeat(43) }),
      })
    );
    expect(withDevice).toMatchObject({
      device_authorization_endpoint: `${config.endpoints.issuer}/device_authorization`,
      grant_types_supported: [
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:device_code',
        'urn:ietf:params:oauth:grant-type:token-exchange',
        'urn:ietf:params:oauth:grant-type:jwt-bearer',
      ],
    });
  });

  it('serves every other route, without the device grant, while the user-code secret is malformed', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const malformed: Env = { ...env, ...envSettings({ DEVICE_USER_CODE_KEY: 'not a key' }) };
      const response = await fetchMint(metadataRequest(), malformed);
      expect(response.status).toBe(200);
      const document = await metadata(response);
      expect(document.device_authorization_endpoint).toBeUndefined();
      // The token exchange of this layer stays listed; only the device grant leaves.
      expect(document.grant_types_supported).toEqual([
        'authorization_code',
        'refresh_token',
        'urn:ietf:params:oauth:grant-type:token-exchange',
        'urn:ietf:params:oauth:grant-type:jwt-bearer',
      ]);
      expect(errors.mock.calls).toEqual([]);
      expect(
        (
          await fetchMint(
            formRequest('/device_authorization', { client_id: 'kilo-cli' }),
            malformed
          )
        ).status
      ).toBe(404);
      expect(errors.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { event: 'uts.signin.misconfigured', method: 'device', missing: ['DEVICE_USER_CODE_KEY'] },
      ]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe('token endpoint: refused grants', () => {
  /** Refusal deps that record each scheduled write, on a clock the test moves. */
  function refusalRecorder() {
    const rows: { environment: string; refusal: TokenRefusal }[] = [];
    const pending: Promise<unknown>[] = [];
    const windows = new Map<string, number>();
    let now = 1_000_000;
    const refusals = {
      write: async (environment: string, refusal: TokenRefusal) => {
        rows.push({ environment, refusal });
      },
      background: (work: Promise<unknown>) => {
        pending.push(work);
      },
      windows,
      now: () => now,
    };
    return {
      rows,
      refusals,
      settled: () => Promise.all(pending),
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  const parse = (errors: { mock: { calls: unknown[][] } }): Record<string, unknown>[] =>
    errors.mock.calls.map(([line]) => JSON.parse(String(line)));

  const deviceCall = async (
    result: DeviceExchangeResult,
    recorder: { refusals: TokenRefusals }
  ) => {
    const store = fakeSignIn({ exchangeDeviceCode: async () => result });
    const hook = deviceCodeGrant(
      {
        config,
        sign: signerAccess(env, config),
        scopes: testScopes,
        publish: recordingPublisher().publish,
        refusals: recorder.refusals,
      },
      store.deps.signIn,
      unexpectedDeviceClient
    );
    const key = await dpopKey();
    return call(
      formRequest(
        '/token',
        {
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: randomCredential(),
          client_id: 'kilo-cli',
        },
        { DPoP: await dpopProof(key) }
      ),
      oauthDeps(fakeGrants().access, {
        device: { status: 'served', grant: hook, pages: deviceDeps(store.deps) },
        refusals: recorder.refusals,
      })
    );
  };

  it('logs one line and writes one denied row per kind per minute for a stored grant', async () => {
    const recorder = refusalRecorder();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const grants = fakeGrants({
        exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
      });
      const code = randomCredential();
      const request = () =>
        formRequest('/token', {
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'https://client.example.com/callback',
          client_id: THIRD_PARTY,
          code_verifier: VERIFIER,
        });
      const refused = await call(
        request(),
        oauthDeps(grants.access, { refusals: recorder.refusals })
      );
      expect(refused.status).toBe(400);
      expect(await errorOf(refused)).toBe('invalid_grant');
      await call(request(), oauthDeps(grants.access, { refusals: recorder.refusals }));
      await recorder.settled();

      const expected = {
        event: 'uts.token.refused',
        error: 'invalid_grant',
        reason: 'invalid_grant',
        grantType: 'authorization_code',
        clientKind: 'third_party',
      };
      expect(parse(errors)).toEqual([expected, expected]);
      expect(recorder.rows).toEqual([
        {
          environment: config.environment,
          refusal: {
            grantType: 'authorization_code',
            clientKind: 'third_party',
            reason: 'invalid_grant',
            clientId: THIRD_PARTY,
          },
        },
      ]);
      // Neither the line nor the row carries the code, the verifier or the raw client URL.
      const loggedText = errors.mock.calls.flat().join('\n');
      expect(loggedText).not.toContain(code);
      expect(loggedText).not.toContain(THIRD_PARTY);
      expect(JSON.stringify(recorder.rows)).not.toContain(code);
      expect(JSON.stringify(recorder.rows)).not.toContain(VERIFIER);

      recorder.advance(REFUSAL_AUDIT_INTERVAL_MS);
      await call(request(), oauthDeps(grants.access, { refusals: recorder.refusals }));
      await recorder.settled();
      expect(recorder.rows).toHaveLength(2);
    } finally {
      errors.mockRestore();
    }
  });

  it('logs an invalid_scope refusal at warn without a denied row', async () => {
    const recorder = refusalRecorder();
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const grants = fakeGrants({
        exchangeCode: async () => ({ outcome: 'invalid_scope', feedEntries: [] }),
      });
      const refused = await call(
        formRequest('/token', {
          grant_type: 'authorization_code',
          code: randomCredential(),
          redirect_uri: 'https://client.example.com/callback',
          client_id: THIRD_PARTY,
          code_verifier: VERIFIER,
        }),
        oauthDeps(grants.access, { refusals: recorder.refusals })
      );
      expect(refused.status).toBe(400);
      expect(await errorOf(refused)).toBe('invalid_scope');
      await recorder.settled();
      expect(parse(errors)).toEqual([]);
      expect(parse(warnings)).toEqual([
        {
          event: 'uts.token.refused',
          error: 'invalid_scope',
          reason: 'invalid_scope',
          grantType: 'authorization_code',
          clientKind: 'third_party',
        },
      ]);
      expect(recorder.rows).toEqual([]);
    } finally {
      warnings.mockRestore();
      errors.mockRestore();
    }
  });

  it('shares one denied row per refusal kind for distinct unverified third-party client URLs', async () => {
    const recorder = refusalRecorder();
    const grants = fakeGrants({
      exchangeCode: async () => ({ outcome: 'invalid_grant', feedEntries: [] }),
    });
    const otherClient = 'https://other.example.com/oauth/metadata.json';
    for (const clientId of [THIRD_PARTY, otherClient, THIRD_PARTY]) {
      const refused = await call(
        formRequest('/token', {
          grant_type: 'authorization_code',
          code: randomCredential(),
          redirect_uri: 'https://client.example.com/callback',
          client_id: clientId,
          code_verifier: VERIFIER,
        }),
        oauthDeps(grants.access, { refusals: recorder.refusals })
      );
      expect(refused.status).toBe(400);
    }
    await recorder.settled();
    // Unverified third-party URLs share the window; only the first refusal in the minute is audited.
    expect(recorder.rows.map(row => row.refusal.clientId)).toEqual([THIRD_PARTY]);
  });

  it('keeps the refusal slot for DB-backed 4xx answers, not for polling or success', () => {
    for (const error of [
      'invalid_grant',
      'invalid_client',
      'access_denied',
      'invalid_scope',
      'invalid_target',
      'invalid_dpop_proof',
      'invalid_request',
    ]) {
      expect(tokenErrorKeepsRefusalSlot(400, error)).toBe(true);
    }
    for (const error of [
      'authorization_pending',
      'slow_down',
      'temporarily_unavailable',
      'use_dpop_nonce',
    ]) {
      expect(tokenErrorKeepsRefusalSlot(400, error)).toBe(false);
    }
    expect(tokenErrorKeepsRefusalSlot(200, undefined)).toBe(false);
    expect(tokenErrorKeepsRefusalSlot(503, 'temporarily_unavailable')).toBe(false);
  });

  it('audits a grant-limit refusal without changing the access-denied response', async () => {
    const recorder = refusalRecorder();
    const grants = fakeGrants({
      exchangeCode: async () => ({ outcome: 'grant_limit', feedEntries: [] }),
    });
    const refused = await call(
      formRequest('/token', {
        grant_type: 'authorization_code',
        code: randomCredential(),
        redirect_uri: 'https://client.example.com/callback',
        client_id: THIRD_PARTY,
        code_verifier: VERIFIER,
      }),
      oauthDeps(grants.access, { refusals: recorder.refusals })
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({
      error: 'access_denied',
      error_description: THIRD_PARTY_GRANT_LIMIT_DESCRIPTION,
    });
    await recorder.settled();
    expect(recorder.rows).toEqual([
      {
        environment: config.environment,
        refusal: {
          grantType: 'authorization_code',
          clientKind: 'third_party',
          reason: 'grant_limit',
          clientId: THIRD_PARTY,
        },
      },
    ]);
  });

  it('logs a malformed code refusal without a denied row or a statement', async () => {
    const recorder = refusalRecorder();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const grants = fakeGrants();
      const refused = await call(
        formRequest('/token', {
          grant_type: 'authorization_code',
          code: 'not-a-code',
          redirect_uri: 'https://client.example.com/callback',
          client_id: THIRD_PARTY,
          code_verifier: VERIFIER,
        }),
        oauthDeps(grants.access, { refusals: recorder.refusals })
      );
      expect(refused.status).toBe(400);
      await recorder.settled();
      expect(parse(errors)).toEqual([
        {
          event: 'uts.token.refused',
          error: 'invalid_grant',
          reason: 'invalid_grant',
          grantType: 'authorization_code',
          clientKind: 'third_party',
        },
      ]);
      expect(recorder.rows).toEqual([]);
      expect(grants.calls).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('does not write a second denied row for a dpop_mismatch or reuse_detected', async () => {
    const recorder = refusalRecorder();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const key = await dpopKey();
      const grantId = crypto.randomUUID();
      const mismatched = await call(
        formRequest(
          '/token',
          {
            grant_type: 'refresh_token',
            refresh_token: firstPartyRefreshToken(grantId, randomCredential()),
            client_id: 'kilo-cli',
          },
          { DPoP: await dpopProof(key) }
        ),
        oauthDeps(
          fakeGrants({ refreshFirstParty: async () => ({ outcome: 'dpop_mismatch' }) }).access,
          { refusals: recorder.refusals }
        )
      );
      expect(mismatched.status).toBe(400);
      expect(await errorOf(mismatched)).toBe('invalid_grant');
      const reused = await call(
        formRequest('/token', {
          grant_type: 'refresh_token',
          refresh_token: randomCredential(),
          client_id: THIRD_PARTY,
        }),
        oauthDeps(
          fakeGrants({
            refreshThirdParty: async () => ({ outcome: 'reuse_detected', feedEntries: [] }),
          }).access,
          { refusals: recorder.refusals }
        )
      );
      expect(reused.status).toBe(400);
      expect(await errorOf(reused)).toBe('invalid_grant');
      await recorder.settled();
      const lines = parse(errors);
      expect(lines.map(line => line.reason)).toEqual(['dpop_mismatch', 'reuse_detected']);
      expect(lines[0]).toMatchObject({ clientKind: 'first_party', client: 'kilo-cli' });
      expect(lines[1]).not.toHaveProperty('client');
      expect(recorder.rows).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('logs a dpop_replay as a refused proof and audits it', async () => {
    const recorder = refusalRecorder();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const key = await dpopKey();
      const grantId = crypto.randomUUID();
      const refused = await call(
        formRequest(
          '/token',
          {
            grant_type: 'refresh_token',
            refresh_token: firstPartyRefreshToken(grantId, randomCredential()),
            client_id: 'kilo-cli',
          },
          { DPoP: await dpopProof(key) }
        ),
        oauthDeps(
          fakeGrants({ refreshFirstParty: async () => ({ outcome: 'dpop_replay' }) }).access,
          { refusals: recorder.refusals }
        )
      );
      expect(refused.status).toBe(400);
      expect(await errorOf(refused)).toBe('invalid_dpop_proof');
      await recorder.settled();
      expect(parse(errors)).toEqual([
        {
          event: 'uts.token.refused',
          error: 'invalid_dpop_proof',
          reason: 'dpop_replay',
          grantType: 'refresh_token',
          clientKind: 'first_party',
          client: 'kilo-cli',
        },
      ]);
      expect(recorder.rows).toEqual([
        {
          environment: config.environment,
          refusal: {
            grantType: 'refresh_token',
            clientKind: 'first_party',
            reason: 'dpop_replay',
            clientId: 'kilo-cli',
          },
        },
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it('logs a reused code whose statement already audited the denial without a second row', async () => {
    const recorder = refusalRecorder();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const grants = fakeGrants({
        exchangeCode: async () => ({
          outcome: 'invalid_grant',
          feedEntries: [],
          deniedAudited: true,
        }),
      });
      const refused = await call(
        formRequest('/token', {
          grant_type: 'authorization_code',
          code: randomCredential(),
          redirect_uri: 'https://client.example.com/callback',
          client_id: THIRD_PARTY,
          code_verifier: VERIFIER,
        }),
        oauthDeps(grants.access, { refusals: recorder.refusals })
      );
      expect(refused.status).toBe(400);
      expect(await errorOf(refused)).toBe('invalid_grant');
      await recorder.settled();
      expect(parse(errors)).toHaveLength(1);
      expect(recorder.rows).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('logs and audits a device grant-limit refusal', async () => {
    const recorder = refusalRecorder();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const refused = await deviceCall({ outcome: 'grant_limit', feedEntries: [] }, recorder);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toEqual({
        error: 'access_denied',
        error_description: GRANT_LIMIT_DESCRIPTION,
      });
      await recorder.settled();
      expect(parse(errors)).toEqual([
        {
          event: 'uts.token.refused',
          error: 'access_denied',
          reason: 'grant_limit',
          grantType: 'device_code',
          clientKind: 'first_party',
          client: 'kilo-cli',
        },
      ]);
      expect(recorder.rows).toEqual([
        {
          environment: config.environment,
          refusal: {
            grantType: 'device_code',
            clientKind: 'first_party',
            reason: 'grant_limit',
            clientId: 'kilo-cli',
          },
        },
      ]);
    } finally {
      errors.mockRestore();
    }
  });

  it('logs a device refusal whose statement already audited it without a second row', async () => {
    const recorder = refusalRecorder();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const refused = await deviceCall(
        { outcome: 'invalid_grant', feedEntries: [], deniedAudited: true },
        recorder
      );
      expect(refused.status).toBe(400);
      expect(await errorOf(refused)).toBe('invalid_grant');
      await recorder.settled();
      expect(parse(errors)).toEqual([
        {
          event: 'uts.token.refused',
          error: 'invalid_grant',
          reason: 'invalid_grant',
          grantType: 'device_code',
          clientKind: 'first_party',
          client: 'kilo-cli',
        },
      ]);
      expect(recorder.rows).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('keeps device polling answers quiet', async () => {
    const recorder = refusalRecorder();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const outcome of ['authorization_pending', 'slow_down'] as const) {
        const refused = await deviceCall({ outcome, feedEntries: [] }, recorder);
        expect(refused.status).toBe(400);
        expect(await errorOf(refused)).toBe(outcome);
      }
      await recorder.settled();
      expect(parse(errors)).toEqual([]);
      expect(recorder.rows).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });
});

describe('kilo-cli silent org refresh (/token org parameter)', () => {
  const orgId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const { cloudAgentSessionsRead, cloudAgentSessionsWrite } = KILO_API_UTS_SCOPES;

  it('forwards the Cloud Agent read request and mints a token with the exact org claim', async () => {
    const scope = cloudAgentSessionsRead;
    const key = await dpopKey();
    const grantId = crypto.randomUUID();
    const refreshToken = firstPartyRefreshToken(grantId, randomCredential());
    let seen: FirstPartyRefreshInput | undefined;
    const store = fakeGrants({
      refreshFirstParty: async input => {
        seen = input;
        return {
          outcome: 'issued',
          ...minted({
            orgId: input.requestedOrgId ?? null,
            orgRole: 'member',
            scopes: [scope],
          }),
        };
      },
    });
    const deps = oauthDeps(store.access);
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: 'refresh_token',
          client_id: 'kilo-cli',
          refresh_token: refreshToken,
          org: orgId.toUpperCase(),
          scope,
          resource: 'urn:kilo:service:kilo-api',
        },
        { DPoP: await dpopProof(key) }
      ),
      deps
    );
    expect(response.status).toBe(200);
    expect(seen).toMatchObject({ requestedOrgId: orgId, scopes: [scope] });
    const body = TokenResponseSchema.parse(await response.json());
    const { claims } = await verifiedClaims(body.issued_tokens[0].access_token, KILO_API_AUDIENCE);
    expect(claims.org).toBe(orgId);
    expect(claims.scope).toBe(scope);
  });

  it('stamps access token iat from the store mintTime on silent org refresh', async () => {
    const scope = cloudAgentSessionsRead;
    const key = await dpopKey();
    const grantId = crypto.randomUUID();
    const refreshToken = firstPartyRefreshToken(grantId, randomCredential());
    const mintTimeSeconds = Math.floor(Date.now() / 1000) - 3;
    const store = fakeGrants({
      refreshFirstParty: async input => ({
        outcome: 'issued',
        ...minted({
          orgId: input.requestedOrgId ?? null,
          orgRole: 'member',
          scopes: [scope],
          mintTime: new Date(mintTimeSeconds * 1000 + 750),
        }),
      }),
    });
    const deps = oauthDeps(store.access);
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: 'refresh_token',
          client_id: 'kilo-cli',
          refresh_token: refreshToken,
          org: orgId,
          scope,
          resource: 'urn:kilo:service:kilo-api',
        },
        { DPoP: await dpopProof(key) }
      ),
      deps
    );
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    const { claims } = await verifiedClaims(body.issued_tokens[0].access_token, KILO_API_AUDIENCE);
    expect(claims.iat).toBe(mintTimeSeconds);
  });

  it.each([
    ['old grant', cloudAgentSessionsRead, 'invalid_scope', 'invalid_scope'],
    ['non-member', cloudAgentSessionsRead, 'org_denied', 'access_denied'],
    ['enforced SSO', cloudAgentSessionsRead, 'interaction_required', 'interaction_required'],
    ['unsupported write', cloudAgentSessionsWrite, 'invalid_scope', 'invalid_scope'],
  ] as const)('returns the OAuth refusal for %s', async (_label, scope, outcome, error) => {
    const key = await dpopKey();
    const grantId = crypto.randomUUID();
    const refreshToken = firstPartyRefreshToken(grantId, randomCredential());
    const store = fakeGrants({
      refreshFirstParty: async () => ({ outcome }),
    });
    const deps = oauthDeps(store.access);
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: 'refresh_token',
          client_id: 'kilo-cli',
          refresh_token: refreshToken,
          org: orgId,
          scope,
          resource: 'urn:kilo:service:kilo-api',
        },
        { DPoP: await dpopProof(key) }
      ),
      deps
    );
    expect(response.status).toBe(400);
    if (error === 'interaction_required') {
      expect(await response.json()).toEqual({
        error,
        error_description: 'organization_sso_required',
      });
    } else {
      expect(await errorOf(response)).toBe(error);
    }
  });

  it('rejects malformed org or unsupported first-party clients before touching the store', async () => {
    const key = await dpopKey();
    const grantId = crypto.randomUUID();
    const refreshToken = firstPartyRefreshToken(grantId, randomCredential());
    const deps = oauthDeps(unexpectedStore);
    const badUuid = await call(
      formRequest(
        '/token',
        {
          grant_type: 'refresh_token',
          client_id: 'kilo-cli',
          refresh_token: refreshToken,
          org: 'not-a-uuid',
        },
        { DPoP: await dpopProof(key) }
      ),
      deps
    );
    expect(badUuid.status).toBe(400);
    expect(await errorOf(badUuid)).toBe('invalid_request');

    for (const unsupportedClient of [KILO_EXTENSION_CLIENT_ID, KILO_PI_CLIENT_ID]) {
      const wrongClient = await call(
        formRequest(
          '/token',
          {
            grant_type: 'refresh_token',
            client_id: unsupportedClient,
            refresh_token: refreshToken,
            org: orgId,
          },
          { DPoP: await dpopProof(key) }
        ),
        deps
      );
      expect(wrongClient.status).toBe(400);
      expect(await errorOf(wrongClient)).toBe('invalid_request');
    }
  });
});

describe('kilo-mobile silent org refresh (/token org parameter)', () => {
  const orgId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const {
    autoRoutingRead,
    autoRoutingWrite,
    cloudAgentOrgSessionHistoryHydrate,
    cloudAgentSessionsRead,
    cloudAgentSessionsWrite,
    codeReviewsWrite,
  } = KILO_API_UTS_SCOPES;

  const mobileOrgScopes = [
    autoRoutingRead,
    autoRoutingWrite,
    cloudAgentSessionsRead,
    cloudAgentSessionsWrite,
    cloudAgentOrgSessionHistoryHydrate,
    codeReviewsWrite,
  ] as const;
  it.each(mobileOrgScopes)(
    'forwards %s with canonical lowercase org and mints an org-bound mobile token',
    async scope => {
      const key = await dpopKey();
      const grantId = crypto.randomUUID();
      const refreshToken = firstPartyRefreshToken(grantId, randomCredential());
      const mintTimeSeconds = Math.floor(Date.now() / 1000) - 2;
      let seen: FirstPartyRefreshInput | undefined;
      const store = fakeGrants({
        refreshFirstParty: async input => {
          seen = input;
          return {
            outcome: 'issued',
            ...minted({
              orgId: input.requestedOrgId ?? null,
              orgRole: 'member',
              scopes: [scope],
              mintTime: new Date(mintTimeSeconds * 1000 + 500),
            }),
          };
        },
      });
      const deps = oauthDeps(store.access);
      const response = await call(
        formRequest(
          '/token',
          {
            grant_type: 'refresh_token',
            client_id: KILO_MOBILE_CLIENT_ID,
            refresh_token: refreshToken,
            org: orgId.toUpperCase(),
            scope,
            resource: 'urn:kilo:service:kilo-api',
          },
          { DPoP: await dpopProof(key) }
        ),
        deps
      );
      expect(response.status).toBe(200);
      expect(seen).toMatchObject({
        clientId: KILO_MOBILE_CLIENT_ID,
        requestedOrgId: orgId,
        scopes: [scope],
      });
      const body = TokenResponseSchema.parse(await response.json());
      const { claims } = await verifiedClaims(
        body.issued_tokens[0].access_token,
        KILO_API_AUDIENCE
      );
      expect(claims.client_id).toBe(KILO_MOBILE_CLIENT_ID);
      expect(claims.org).toBe(orgId);
      expect(claims.scope).toBe(scope);
      expect(claims.iat).toBe(mintTimeSeconds);
    }
  );

  it.each([
    ['old grant', cloudAgentOrgSessionHistoryHydrate, 'invalid_scope', 'invalid_scope'],
    ['non-member', cloudAgentSessionsRead, 'org_denied', 'access_denied'],
    ['enforced SSO', codeReviewsWrite, 'interaction_required', 'interaction_required'],
    ['unheld sessions.write', cloudAgentSessionsWrite, 'invalid_scope', 'invalid_scope'],
    ['unheld auto-routing.read', autoRoutingRead, 'invalid_scope', 'invalid_scope'],
    ['unheld auto-routing.write', autoRoutingWrite, 'invalid_scope', 'invalid_scope'],
    ['SSO sessions.write', cloudAgentSessionsWrite, 'interaction_required', 'interaction_required'],
    ['SSO auto-routing.read', autoRoutingRead, 'interaction_required', 'interaction_required'],
    ['SSO auto-routing.write', autoRoutingWrite, 'interaction_required', 'interaction_required'],
    ['child grant', cloudAgentSessionsRead, 'invalid_request', 'invalid_request'],
  ] as const)('returns the OAuth refusal for %s', async (_label, scope, outcome, error) => {
    const key = await dpopKey();
    const grantId = crypto.randomUUID();
    const refreshToken = firstPartyRefreshToken(grantId, randomCredential());
    const store = fakeGrants({
      refreshFirstParty: async () => ({ outcome }),
    });
    const deps = oauthDeps(store.access);
    const response = await call(
      formRequest(
        '/token',
        {
          grant_type: 'refresh_token',
          client_id: KILO_MOBILE_CLIENT_ID,
          refresh_token: refreshToken,
          org: orgId,
          scope,
          resource: 'urn:kilo:service:kilo-api',
        },
        { DPoP: await dpopProof(key) }
      ),
      deps
    );
    expect(response.status).toBe(400);
    if (error === 'interaction_required') {
      expect(await response.json()).toEqual({
        error,
        error_description: 'organization_sso_required',
      });
    } else {
      expect(await errorOf(response)).toBe(error);
    }
  });
});

describe('CORS on stateless OAuth discovery and machine endpoints', () => {
  const fetchMint = (request: Request, target: Env = env) =>
    handleRequest(request, target, createExecutionContext());

  it('answers OPTIONS preflight and sets wildcard CORS on discovery and token/revoke/introspect/par/device_authorization', async () => {
    for (const [path, methods] of [
      ['/.well-known/oauth-authorization-server', 'GET, HEAD, OPTIONS'],
      ['/.well-known/oauth-protected-resource', 'GET, HEAD, OPTIONS'],
      ['/token', 'POST, OPTIONS'],
      ['/revoke', 'POST, OPTIONS'],
      ['/introspect', 'POST, OPTIONS'],
      ['/par', 'POST, OPTIONS'],
      ['/device_authorization', 'POST, OPTIONS'],
    ] as const) {
      const preflight = await fetchMint(
        new Request(`${config.endpoints.issuer}${path}`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://app.example.com',
            'Access-Control-Request-Method': methods.split(',')[0],
          },
        })
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(preflight.headers.get('Access-Control-Allow-Methods')).toBe(methods);
      expect(preflight.headers.get('Access-Control-Allow-Credentials')).toBeNull();
    }

    const discovery = await fetchMint(
      new Request(`${config.endpoints.issuer}/.well-known/oauth-authorization-server`, {
        headers: { Origin: 'https://app.example.com' },
      })
    );
    expect(discovery.status).toBe(200);
    expect(discovery.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(discovery.headers.get('Access-Control-Expose-Headers')).toContain('Retry-After');

    const tokenErr = await fetchMint(
      formRequest('/token', { grant_type: 'refresh_token' }, { Origin: 'https://app.example.com' })
    );
    expect(tokenErr.headers.get('Access-Control-Allow-Origin')).toBe('*');

    // POST /register serves loopback native clients only and must never expose wildcard CORS.
    const registerPreflight = await fetchMint(
      new Request(`${config.endpoints.issuer}/register`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example.com',
          'Access-Control-Request-Method': 'POST',
        },
      })
    );
    expect(registerPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();

    const tokenGet = await fetchMint(new Request(`${config.endpoints.issuer}/token`));
    expect(tokenGet.status).toBe(405);
    expect(tokenGet.headers.get('Allow')).toBe('POST, OPTIONS');
    expect(tokenGet.headers.get('Access-Control-Allow-Origin')).toBe('*');

    const metadataHead = await fetchMint(
      new Request(`${config.endpoints.issuer}/.well-known/oauth-authorization-server`, {
        method: 'HEAD',
      })
    );
    expect(metadataHead.status).toBe(200);
    expect(await metadataHead.text()).toBe('');
    expect(metadataHead.headers.get('Access-Control-Allow-Origin')).toBe('*');

    const protectedHead = await fetchMint(
      new Request(`${config.endpoints.issuer}/.well-known/oauth-protected-resource`, {
        method: 'HEAD',
      })
    );
    expect(protectedHead.status).toBe(200);
    expect(await protectedHead.text()).toBe('');

    const metadataPost = await fetchMint(
      new Request(`${config.endpoints.issuer}/.well-known/oauth-authorization-server`, {
        method: 'POST',
      })
    );
    expect(metadataPost.status).toBe(405);
    expect(metadataPost.headers.get('Allow')).toBe('GET, HEAD, OPTIONS');

    const unprovisionedPreflight = await fetchMint(
      new Request(`${config.endpoints.issuer}/token`, { method: 'OPTIONS' }),
      { ...env, IDENTITY_STORE: undefined }
    );
    expect(unprovisionedPreflight.status).toBe(404);
  });

  it('rejects mixed endpoint-specific and audience-wide resources when scope is omitted on /token', async () => {
    const deps = oauthDeps(unexpectedStore);
    const body = new URLSearchParams([
      ['grant_type', 'refresh_token'],
      ['client_id', THIRD_PARTY],
      ['refresh_token', randomCredential()],
      ['resource', 'http://localhost:3010/api/v1/profile'],
      ['resource', 'http://localhost:8815/mcp'],
    ]);
    const mixed = await call(
      new Request(`${config.endpoints.issuer}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      }),
      deps
    );
    expect(mixed.status).toBe(400);
    expect(await errorOf(mixed)).toBe('invalid_target');
  });

  it('never sets CORS headers on cookie-bearing, sign-in, account, or internal endpoints', async () => {
    for (const path of ['/authorize', '/signin/apps', '/account/pats', '/internal/subjects']) {
      const preflight = await fetchMint(
        new Request(`${config.endpoints.issuer}${path}`, {
          method: 'OPTIONS',
          headers: { Origin: 'https://app.example.com' },
        })
      );
      expect(preflight.status).not.toBe(204);
      expect(preflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
  });
});
