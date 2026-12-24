import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  SecurityPrincipalRequestSchema,
  TokenExchangeResponseSchema,
  TokenExchangeSlowDownSchema,
  UTS_ACCESS_TOKEN_TYPE_URN,
  UTS_ACR_AAL2,
  UTS_GRANT_TYPES,
  UTS_WORK_GRANT_TOKEN_TYPE,
  UtsAccessTokenClaimsSchema,
  UtsPublicJwkSchema,
  WorkGrantLinkSchema,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { createExecutionContext } from 'cloudflare:test';
import { createVerifier } from '@kilocode/verify';
import {
  SignJWT,
  calculateJwkThumbprint,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import { describe, expect, it, vi } from 'vitest';
import type { AccessTokenKeys } from '../../src/account/bearer';
import {
  type ExchangeService,
  type StsCallerCheck,
  type StsCallerVerifier,
} from '../../src/exchange/endpoint';
import { newExchangeWindows } from '../../src/exchange/limits';
import type { DelegatedExchangeInput } from '../../src/grants/store';
import { handleOAuthRequest } from '../../src/oauth/routes';
import type { SignerAccess } from '../../src/token/mint';
import type { WorkSources } from '../../src/workflow-grants/work-source-store';
import { errorOf, fakeGrants, formRequest, oauthDeps, storeFailure } from './oauth-support';
import { keySet, utsFeed } from './support';
import { config } from './test-env';

/**
 * The RFC 8693 broker exchange at `/token` (src/exchange/endpoint.ts) with a stand-in STS
 * verifier, a subject key the test holds, a recording grant store and the test pool's real signer
 * objects for the result.
 */

const THIRD_PARTY = 'https://client.example.com/oauth/client.json';
const ACCOUNT = 'exchange/runtime-user';
const API_ORIGIN = 'http://localhost:3000';
const caller: StsCallerCheck = {
  status: 'verified',
  caller: { workload: 'kilo-mcp', scope: 'uts:token-exchange' },
};

const subjectKey = await (async () => {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = `uts-token-05-${await calculateJwkThumbprint(jwk, 'sha256')}`;
  return {
    privateKey,
    kid,
    key: UtsPublicJwkSchema.parse({ ...jwk, kid, alg: 'EdDSA', use: 'sig' }),
  };
})();

const subjectKeys: AccessTokenKeys = async kid =>
  kid === subjectKey.kid ? { status: 'found', key: subjectKey.key } : { status: 'unknown' };

type SubjectClaims = Record<string, unknown> & { iat: number; exp: number };

/** A subject token of `kilo-mcp:catalog.read`, valid 10 minutes unless `overrides` says otherwise. */
async function subjectToken(overrides: Partial<SubjectClaims> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: config.endpoints.issuer,
    aud: 'kilo-mcp',
    sub: ACCOUNT,
    client_id: THIRD_PARTY,
    jti: crypto.randomUUID(),
    scope: KILO_MCP_CATALOG_READ_SCOPE,
    sid: crypto.randomUUID(),
    auth_time: now - 120,
    amr: ['passkey'],
    env: 'development',
    iat: now,
    exp: now + 600,
    ...overrides,
  };
  return await new SignJWT(claims)
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: subjectKey.kid })
    .sign(subjectKey.privateKey);
}

function exchangeService(overrides: Partial<ExchangeService> = {}): ExchangeService {
  return {
    callers: async () => caller,
    keys: subjectKeys,
    windows: newExchangeWindows(),
    now: Date.now,
    ...overrides,
  };
}

async function exchangeRequest(
  subject: string,
  fields: Record<string, string> = {},
  authorization: string | null = 'Bearer sts.caller.token'
): Promise<Request> {
  return formRequest(
    '/token',
    {
      grant_type: UTS_GRANT_TYPES.tokenExchange,
      subject_token: subject,
      subject_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      requested_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      resource: API_ORIGIN,
      scope: KILO_API_MCP_READ_SCOPE,
      ...fields,
    },
    authorization === null ? {} : { Authorization: authorization }
  );
}

const issuedStore = () =>
  fakeGrants({
    exchangeDelegated: async () => ({ outcome: 'issued', tokenId: crypto.randomUUID() }),
  });

async function call(
  request: Request,
  grants = issuedStore(),
  exchange: ExchangeService | null = exchangeService(),
  sign?: SignerAccess
): Promise<Response> {
  const response = await handleOAuthRequest(
    request,
    '/token',
    oauthDeps(grants.access, { exchange, ...(sign === undefined ? {} : { sign }) })
  );
  if (response === null) throw new Error('the token endpoint did not answer');
  return response;
}

describe('work source exchange', () => {
  const scope = 'cloud-agent-next:security-analysis.control';
  const actor = 'security-auto-analysis';
  const grant = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const finding = `finding:${crypto.randomUUID()}`;
  const target = `${finding}:${'a'.repeat(64)}`;
  const parent = crypto.randomUUID();
  const root = `security-config:${crypto.randomUUID()}`;
  const org = crypto.randomUUID();
  const resolved = 'exchange/resolved-owner';

  function workExchange() {
    const exchange = vi.fn(async (input: Parameters<WorkSources['exchange']>[0]) => {
      if (input.grantId !== grant || input.target !== target)
        return { outcome: 'invalid_grant' as const };
      if (!input.linkValidated) {
        if (input.validateLink === undefined)
          return {
            outcome: 'validate_link' as const,
            parent_grant_id: parent,
            org_id: org,
            root,
          };
        const validation = await input.validateLink(
          WorkGrantLinkSchema.parse({ grant_id: parent, target, scope, root, org })
        );
        if (validation === 'unavailable') return { outcome: 'unavailable' as const };
        if (validation !== 'valid') return { outcome: 'invalid_grant' as const };
      }
      let resolvedSubject = input.resolvedSubject;
      if (resolvedSubject === null) {
        if (input.resolvePrincipal === undefined)
          return { outcome: 'resolve_principal' as const, org_id: org };
        const resolvedPrincipal = await input.resolvePrincipal(
          SecurityPrincipalRequestSchema.parse({ org, target: finding, grant_id: grant })
        );
        if (resolvedPrincipal.status === 'unavailable') return { outcome: 'unavailable' as const };
        if (resolvedPrincipal.status !== 'resolved') return { outcome: 'invalid_grant' as const };
        resolvedSubject = resolvedPrincipal.subject;
      }
      return resolvedSubject === resolved
        ? {
            outcome: 'issued' as const,
            token_id: crypto.randomUUID(),
            org_id: org,
            subject_id: resolved,
            parent_grant_id: parent,
          }
        : { outcome: 'invalid_grant' as const };
    });
    const service = exchangeService({
      callers: async () => ({
        status: 'verified',
        caller: { workload: actor, scope: 'uts:token-exchange' },
      }),
      work: {
        store: {
          create: async () => ({ outcome: 'invalid_session' }),
          findRoot: async () => null,
          derive: async () => null,
          exchange,
          revoke: async () => ({ outcome: 'not_found', feed_entries: [] }),
        },
        validateLink: async input =>
          input.org === org &&
          input.target === target &&
          input.root === root &&
          input.grant_id === parent &&
          input.scope === scope
            ? 'valid'
            : 'not_found',
        resolvePrincipal: async input =>
          input.org === org && input.target === finding && input.grant_id === grant
            ? { status: 'resolved', subject: resolved }
            : { status: 'not_found' },
      },
    });
    return { exchange, service };
  }

  async function exchangeBound(
    subject: string,
    fields: Record<string, string> = {},
    work = workExchange()
  ) {
    return call(
      await exchangeRequest(subject, {
        resource: 'http://localhost:8794',
        subject_token_type: UTS_WORK_GRANT_TOKEN_TYPE,
        scope,
        target,
        ...fields,
      }),
      issuedStore(),
      work.service
    );
  }

  it('binds the selected principal, actor and grant target, and refuses exchanging the issued JWT', async () => {
    const work = workExchange();
    const response = await exchangeBound(grant.toUpperCase(), {}, work);
    expect(response.status).toBe(200);
    expect(work.exchange).toHaveBeenCalledTimes(1);
    const body = TokenExchangeResponseSchema.parse(await response.json());
    const { payload } = await jwtVerify(body.access_token, createLocalJWKSet(await keySet()), {
      issuer: config.endpoints.issuer,
      audience: 'cloud-agent-next',
      typ: 'at+jwt',
    });
    expect(UtsAccessTokenClaimsSchema.parse(payload)).toMatchObject({
      workflow_grant: true,
      sid: grant,
      workflow_root: parent,
      target,
      sub: resolved,
      org,
      act: { sub: actor },
      scope,
    });
    expect((await exchangeBound(body.access_token)).status).toBe(400);
    expect(
      (await exchangeBound(body.access_token, { subject_token_type: UTS_ACCESS_TOKEN_TYPE_URN }))
        .status
    ).toBe(400);
  });

  it('rejects a child exchanged with a mixed-case grant ID after child-only revocation', async () => {
    const response = await exchangeBound(grant.toUpperCase());
    const { access_token } = TokenExchangeResponseSchema.parse(await response.json());
    const feed = await utsFeed();
    const keys = [...(await keySet()).keys, feed.key];
    const verifier = createVerifier({
      audience: 'cloud-agent-next',
      environment: 'development',
      resourceMetadataUrl: `${config.endpoints.issuer}/.well-known/oauth-protected-resource`,
      uts: {
        issuer: config.endpoints.issuer,
        jwks: async () => ({ body: { keys }, age: 0, oldestAge: 0 }),
        scopeRegistry: (_audience, scope) => utsScopeEntry(scope),
        revocation: feed.source,
      },
    });
    const ctx = createExecutionContext();
    const verify = () => verifier.verify(`Bearer ${access_token}`, { issuer: 'uts', scope }, ctx);
    expect(await verify()).toMatchObject({ ok: true });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 31_000);
      const now = Date.now();
      feed.entries = [
        {
          kind: 'workflow_grant',
          id: grant,
          revokedBefore: null,
          revokedAt: now,
          expiresAt: now + 1_200_000,
        },
      ];
      expect(await verify()).toMatchObject({ ok: false, status: 401, reason: 'revoked_session' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a changed target and a destination for another actor', async () => {
    const otherTarget = await exchangeBound(grant, { target: `${finding}:${'b'.repeat(64)}` });
    expect(await errorOf(otherTarget)).toBe('invalid_grant');
    const otherActor = await exchangeBound(grant, {
      scope: 'cloud-agent-next:webhook.org-bot.execute',
    });
    expect(await errorOf(otherActor)).toBe('invalid_scope');
    const override = await exchangeBound(grant, { user_id: 'exchange/some-other-user' });
    expect(await errorOf(override)).toBe('invalid_request');
  });
});

describe('the broker exchange', () => {
  it('issues kilo-api:mcp.read for the subject with act kilo-mcp, its client, sid and org, for 300 seconds', async () => {
    const org = '4b7f8c2e-2f7a-4c1d-9a6e-3c5b1d2e7f80';
    const sid = crypto.randomUUID();
    const subject = await subjectToken({ sid, org });
    const tokenId = crypto.randomUUID();
    const grants = fakeGrants({
      exchangeDelegated: async () => ({ outcome: 'issued', tokenId }),
    });
    const response = await call(await exchangeRequest(subject), grants);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = TokenExchangeResponseSchema.parse(await response.json());
    expect(body).toMatchObject({
      issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
      token_type: 'Bearer',
      scope: KILO_API_MCP_READ_SCOPE,
    });
    // The remaining lifetime at the moment of the answer, never the nominal 300 inflated.
    expect(body.expires_in).toBeGreaterThan(290);
    expect(body.expires_in).toBeLessThanOrEqual(300);
    const { payload } = await jwtVerify(body.access_token, createLocalJWKSet(await keySet()), {
      issuer: config.endpoints.issuer,
      audience: 'kilo-api',
      typ: 'at+jwt',
    });
    const claims = UtsAccessTokenClaimsSchema.parse(payload);
    expect(claims).toMatchObject({
      sub: ACCOUNT,
      client_id: THIRD_PARTY,
      sid,
      org,
      scope: KILO_API_MCP_READ_SCOPE,
      act: { sub: 'kilo-mcp' },
      req: 'kilo-mcp',
      amr: ['passkey'],
      acr: UTS_ACR_AAL2,
      env: 'development',
    });
    expect(claims.exp - claims.iat).toBe(300);
    const [statement] = grants.calls;
    expect(statement.method).toBe('exchangeDelegated');
    const input = statement.input as DelegatedExchangeInput;
    expect(input).toMatchObject({
      clientKind: 'third_party',
      accountId: ACCOUNT,
      clientId: THIRD_PARTY,
      grantId: sid,
      orgId: org,
      subjectScope: KILO_MCP_CATALOG_READ_SCOPE,
      subjectKid: subjectKey.kid,
      scope: KILO_API_MCP_READ_SCOPE,
      actor: 'kilo-mcp',
      lifetimeSeconds: 300,
    });
    // The statement named the token id in its audit row, and the signed token carries it.
    expect(claims.jti).toBe(tokenId);
    expect(grants.calls).toHaveLength(1);
  });

  it('B4-38: never emits dlg on an ordinary broker exchange', async () => {
    const sid = crypto.randomUUID();
    const response = await call(await exchangeRequest(await subjectToken({ sid })));
    expect(response.status).toBe(200);
    const body = TokenExchangeResponseSchema.parse(await response.json());
    expect(body.delegation_id).toBeUndefined();
    const claims = UtsAccessTokenClaimsSchema.parse(
      (await jwtVerify(body.access_token, createLocalJWKSet(await keySet()))).payload
    );
    expect(claims.dlg).toBeUndefined();
    expect(claims.sid).toBe(sid);
  });

  it.each([
    ['codeReviews.retrigger', undefined],
    ['user.listDeviceSessions', 'aaaa0000-0000-4000-8000-000000000001'],
  ])('signs the exact call target %s and preserves the grant tenant', async (target, org) => {
    const sid = crypto.randomUUID();
    const subject = await subjectToken({ scope: KILO_MCP_CATALOG_INVOKE_SCOPE, sid, org });
    const grants = issuedStore();
    const response = await call(
      await exchangeRequest(subject, { scope: KILO_API_MCP_CALL_SCOPE, target }),
      grants
    );
    expect(response.status).toBe(200);
    const body = TokenExchangeResponseSchema.parse(await response.json());
    expect(body.scope).toBe(KILO_API_MCP_CALL_SCOPE);
    const claims = UtsAccessTokenClaimsSchema.parse(
      (await jwtVerify(body.access_token, createLocalJWKSet(await keySet()))).payload
    );
    expect(claims).toMatchObject({
      sub: ACCOUNT,
      sid,
      scope: KILO_API_MCP_CALL_SCOPE,
      target,
      act: { sub: 'kilo-mcp' },
      req: 'kilo-mcp',
    });
    expect(claims.org).toBe(org);
    expect(claims.exp - claims.iat).toBe(300);
    expect(grants.calls[0]?.input).toMatchObject({
      subjectScope: KILO_MCP_CATALOG_INVOKE_SCOPE,
      scope: KILO_API_MCP_CALL_SCOPE,
      actor: 'kilo-mcp',
      orgId: org ?? null,
      lifetimeSeconds: 300,
    });
  });

  it('refuses a targetless read exchange from an invoke consent', async () => {
    const grants = issuedStore();
    const subject = await subjectToken({ scope: KILO_MCP_CATALOG_INVOKE_SCOPE });
    const response = await call(await exchangeRequest(subject), grants);
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_scope');
    expect(grants.calls).toEqual([]);
  });

  it('refuses an ineligible first-party invoke subject', async () => {
    const grants = issuedStore();
    const subject = await subjectToken({
      scope: KILO_MCP_CATALOG_INVOKE_SCOPE,
      client_id: 'kilo-cli',
    });
    const request = await exchangeRequest(subject, {
      scope: KILO_API_MCP_CALL_SCOPE,
      target: 'models.preferred',
    });
    const response = await call(request, grants);
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('invalid_grant');
    expect(grants.calls).toEqual([]);
  });

  it.each<[string, Record<string, string>, string]>([
    ['the call scope without a target', { scope: KILO_API_MCP_CALL_SCOPE }, 'invalid_request'],
    ...[
      'admin.users.list',
      'debug.badInputError',
      'organizations.seatPurchases',
      'activeSessions.createWebTicket',
      'kiloChat.getToken',
      'kiloclaw.getGoogleSetupCommand',
      'organizations.kiloclaw.getGoogleSetupCommand',
      'dolthub.getInstallationCredentials',
      'gitlab.regenerateWebhookSecret',
      'organizations.reviewAgent.rotateGitLabWebhookSecret',
      'kiloPass.getChurnkeyAuthHash',
      'kiloPass.getCustomerPortalUrl',
      'kiloclaw.createBillingPortalSession',
      'kiloclaw.getCustomerPortalUrl',
      'organizations.subscription.getCustomerPortalUrl',
      'kiloclaw.readFile',
      'kiloclaw.writeFile',
      'organizations.kiloclaw.readFile',
      'organizations.kiloclaw.writeFile',
      'user.resetAPIKey',
    ].map((target): [string, Record<string, string>, string] => [
      target,
      { scope: KILO_API_MCP_CALL_SCOPE, target },
      'invalid_target',
    ]),
    [
      'a malformed target',
      { scope: KILO_API_MCP_CALL_SCOPE, target: 'models list' },
      'invalid_request',
    ],
    ['a target on the read scope', { target: 'models.list' }, 'invalid_request'],
  ])('refuses %s with no statement', async (_name, fields, error) => {
    const grants = issuedStore();
    const response = await call(
      await exchangeRequest(await subjectToken({ scope: KILO_MCP_CATALOG_INVOKE_SCOPE }), fields),
      grants
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe(error);
    expect(grants.calls).toEqual([]);
  });

  it('carries no org when the subject has none, never a new one, and serves a kilo-cli subject', async () => {
    const subject = await subjectToken({ client_id: 'kilo-cli' });
    const grants = issuedStore();
    const response = await call(await exchangeRequest(subject), grants);
    expect(response.status).toBe(200);
    const body = TokenExchangeResponseSchema.parse(await response.json());
    const claims = UtsAccessTokenClaimsSchema.parse(
      (await jwtVerify(body.access_token, createLocalJWKSet(await keySet()))).payload
    );
    expect(claims.org).toBeUndefined();
    expect(claims.client_id).toBe('kilo-cli');
    expect((grants.calls[0].input as DelegatedExchangeInput).clientKind).toBe('first_party');
  });

  it('caps the lifetime at the subject token, and refuses one with under 30 seconds left', async () => {
    const now = Math.floor(Date.now() / 1000);
    const short = await call(await exchangeRequest(await subjectToken({ exp: now + 100 })));
    expect(short.status).toBe(200);
    const body = TokenExchangeResponseSchema.parse(await short.json());
    expect(body.expires_in).toBeLessThanOrEqual(100);
    expect(body.expires_in).toBeGreaterThan(90);

    const grants = issuedStore();
    const nearlyOver = await call(
      await exchangeRequest(await subjectToken({ exp: now + 20 })),
      grants
    );
    expect(nearlyOver.status).toBe(400);
    expect(await errorOf(nearlyOver)).toBe('invalid_grant');
    const expired = await call(
      await exchangeRequest(await subjectToken({ iat: now - 700, exp: now - 100 })),
      grants
    );
    expect(await errorOf(expired)).toBe('invalid_grant');
    expect(grants.calls).toEqual([]);
  });

  it.each<[string, StsCallerCheck | null, number, string]>([
    ['no bearer', null, 401, 'invalid_client'],
    ['an invalid STS token', { status: 'invalid' }, 401, 'invalid_client'],
    [
      'another workload',
      { status: 'verified', caller: { workload: 'unknown-workload', scope: 'uts:token-exchange' } },
      401,
      'invalid_client',
    ],
    [
      'another STS scope',
      { status: 'verified', caller: { workload: 'kilo-mcp', scope: 'uts:subjects.revoke' } },
      401,
      'invalid_client',
    ],
    [
      'an STS key set that does not answer',
      { status: 'unavailable' },
      503,
      'temporarily_unavailable',
    ],
  ])('refuses %s before any statement', async (_name, check, status, error) => {
    const grants = issuedStore();
    const callers: StsCallerVerifier = async () => check ?? caller;
    const response = await call(
      await exchangeRequest(await subjectToken(), {}, check === null ? null : 'Bearer sts.token'),
      grants,
      exchangeService({ callers })
    );
    expect(response.status).toBe(status);
    expect(await errorOf(response)).toBe(error);
    if (status === 401) expect(response.headers.get('WWW-Authenticate')).toBe('Bearer realm="uts"');

    if (status === 503) expect(response.headers.get('Retry-After')).not.toBeNull();
    expect(grants.calls).toEqual([]);
  });

  it.each<[string, Record<string, string>, string]>([
    [
      'another subject token type',
      { subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' },
      'invalid_request',
    ],
    [
      'another requested type',
      { requested_token_type: 'urn:ietf:params:oauth:token-type:jwt' },
      'invalid_request',
    ],
    [
      'an actor token',
      { actor_token: 'x', actor_token_type: UTS_ACCESS_TOKEN_TYPE_URN },
      'invalid_request',
    ],
    ['an audience parameter', { audience: 'kilo-api' }, 'invalid_request'],
    ['a scope only a grant mints', { scope: 'kilo-api:profile.read' }, 'invalid_scope'],
    ['an unregistered scope', { scope: 'kilo-api:admin.write' }, 'invalid_scope'],
    [
      'the subject scope itself',
      { scope: KILO_MCP_CATALOG_READ_SCOPE, resource: 'http://localhost:8815/mcp' },
      'invalid_scope',
    ],
    ['the urn resource', { resource: 'urn:kilo:service:kilo-api' }, 'invalid_target'],
    ['a resource with a path', { resource: `${API_ORIGIN}/api` }, 'invalid_target'],
    ['the production resource', { resource: 'https://app.kilo.ai' }, 'invalid_target'],
  ])('refuses %s with no statement', async (_name, fields, error) => {
    const grants = issuedStore();
    const response = await call(await exchangeRequest(await subjectToken(), fields), grants);
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe(error);
    expect(grants.calls).toEqual([]);
  });

  it.each<[string, () => Promise<string>, string]>([
    [
      'a token under an unknown kid',
      async () => {
        const { privateKey } = await generateKeyPair('EdDSA');
        return await new SignJWT({ sub: ACCOUNT })
          .setProtectedHeader({
            alg: 'EdDSA',
            typ: 'at+jwt',
            kid: 'uts-token-01-' + 'A'.repeat(43),
          })
          .sign(privateKey);
      },
      'invalid_grant',
    ],
    [
      'a token of another audience',
      () =>
        subjectToken({ aud: 'kilo-api', scope: 'kilo-api:profile.read', client_id: 'kilo-cli' }),
      'invalid_grant',
    ],
    [
      'a token of another audience with a kilo-mcp scope',
      () => subjectToken({ aud: 'kilo-api' }),
      'invalid_grant',
    ],
    [
      'a delegated subject token',
      () => subjectToken({ act: { sub: 'kilo-mcp' } }),
      'invalid_grant',
    ],
    ['a token without sid', () => subjectToken({ sid: undefined }), 'invalid_grant'],
    [
      'a token of another issuer',
      () => subjectToken({ iss: 'https://uts.kiloapps.io' }),
      'invalid_grant',
    ],
    ['a token of another environment', () => subjectToken({ env: 'production' }), 'invalid_grant'],
    ['a token of an unknown client', () => subjectToken({ client_id: 'kilo-tv' }), 'invalid_grant'],
    [
      'a token of a client the scope does not allow',
      () => subjectToken({ client_id: 'kilo-web' }),
      'invalid_grant',
    ],
  ])('refuses %s before the store', async (_name, token, error) => {
    const grants = issuedStore();
    const response = await call(await exchangeRequest(await token()), grants);
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe(error);
    expect(grants.calls).toEqual([]);
  });

  it('answers the store refusals: no consent is invalid_scope, an ended grant invalid_grant', async () => {
    for (const outcome of ['invalid_scope', 'invalid_grant'] as const) {
      const grants = fakeGrants({ exchangeDelegated: async () => ({ outcome }) });
      const response = await call(await exchangeRequest(await subjectToken()), grants);
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe(outcome);
      expect(grants.calls).toHaveLength(1);
    }
  });

  it('answers 503 with Retry-After when the store or the signer fails, and 500 when the store refuses the call', async () => {
    const failing = (failure: 'retryable' | 'permanent') =>
      fakeGrants({
        exchangeDelegated: async () => {
          throw storeFailure(failure);
        },
      });
    const retryable = await call(await exchangeRequest(await subjectToken()), failing('retryable'));
    expect(retryable.status).toBe(503);
    expect(retryable.headers.get('Retry-After')).toBe('2');
    const permanent = await call(await exchangeRequest(await subjectToken()), failing('permanent'));
    expect(permanent.status).toBe(500);
    const grants = issuedStore();
    const unsigned = await call(
      await exchangeRequest(await subjectToken()),
      grants,
      exchangeService(),
      async () => ({ status: 'unavailable' })
    );
    expect(unsigned.status).toBe(503);
    expect(unsigned.headers.get('Retry-After')).toBe('2');
    // The statement committed its audit row before the signer call failed.
    expect(grants.calls).toHaveLength(1);
  });

  it('answers 503 when the subject keys cannot be read', async () => {
    const grants = issuedStore();
    const response = await call(
      await exchangeRequest(await subjectToken()),
      grants,
      exchangeService({ keys: async () => ({ status: 'unavailable' }) })
    );
    expect(response.status).toBe(503);
    expect(grants.calls).toEqual([]);
  });

  it('limits a subject sid to 60 exchanges a minute: the 61st answers 429 slow_down with limit subject', async () => {
    let now = Date.parse('2026-11-26T12:00:00Z');
    const service = exchangeService({ now: () => now });
    const sid = crypto.randomUUID();
    const nowSeconds = () => Math.floor(now / 1000);
    const token = await subjectToken({ sid, iat: nowSeconds(), exp: nowSeconds() + 600 });
    const grants = issuedStore();
    // The real signer checks its clock, so the exchanges here use a fake signer.
    const sign: SignerAccess = async (_grant, claims) => ({
      status: 'signed',
      tokens: claims.map(() => 'signed.token.value'),
    });
    for (let index = 0; index < 60; index += 1) {
      expect((await call(await exchangeRequest(token), grants, service, sign)).status).toBe(200);
    }
    now += 20_000;
    const limited = await call(await exchangeRequest(token), grants, service, sign);
    expect(limited.status).toBe(429);
    expect(TokenExchangeSlowDownSchema.parse(await limited.json())).toEqual({
      error: 'slow_down',
      limit: 'subject',
    });
    expect(limited.headers.get('Retry-After')).toBe('40');
    expect(grants.calls).toHaveLength(60);
    // Another sid is not limited, and the window resets after a minute.
    const other = await subjectToken({ iat: nowSeconds(), exp: nowSeconds() + 600 });
    expect((await call(await exchangeRequest(other), grants, service, sign)).status).toBe(200);
    now += 40_000;
    expect((await call(await exchangeRequest(token), grants, service, sign)).status).toBe(200);
  });

  it('limits the calling workload to 600 exchanges a minute: the 601st answers 429 with limit caller', async () => {
    let now = Date.parse('2026-11-26T12:00:00Z');
    const service = exchangeService({ now: () => now });
    const grants = issuedStore();
    const sign: SignerAccess = async (_grant, claims) => ({
      status: 'signed',
      tokens: claims.map(() => 'signed.token.value'),
    });
    const nowSeconds = Math.floor(now / 1000);
    // Distinct sids, so only the caller limit applies.
    for (let index = 0; index < 600; index += 1) {
      const token = await subjectToken({ iat: nowSeconds, exp: nowSeconds + 600 });
      expect((await call(await exchangeRequest(token), grants, service, sign)).status).toBe(200);
    }
    now += 1_500;
    const token = await subjectToken({ iat: nowSeconds, exp: nowSeconds + 600 });
    const limited = await call(await exchangeRequest(token), grants, service, sign);
    expect(limited.status).toBe(429);
    expect(TokenExchangeSlowDownSchema.parse(await limited.json()).limit).toBe('caller');
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect(Number(limited.headers.get('Retry-After'))).toBeLessThanOrEqual(60);
    expect(grants.calls).toHaveLength(600);
  });

  it('is not offered without an STS token verifier', async () => {
    const response = await call(await exchangeRequest(await subjectToken()), issuedStore(), null);
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('unsupported_grant_type');
  });
});
