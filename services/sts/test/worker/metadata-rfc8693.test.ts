import { createExecutionContext, SELF, waitOnExecutionContext } from 'cloudflare:test';
import {
  STS_AUTHORIZATION_SERVER_METADATA_PATH,
  STS_OAUTH_TOKEN_HTTP_PATH,
  STS_PROTECTED_RESOURCE_METADATA_PATH,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  secretCrudResultHttpStatus,
} from '@kilocode/sts-contracts';
import { UTS_ACR_AAL2, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TokenSignerDO } from '../../src/dos/TokenSignerDO';
import { readConfig } from '../../src/env';
import { handleRequest } from '../../src/http';
import { IdentityVerifier } from '../../src/identity/verify';
import {
  OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
  stsBearerChallenge,
  stsStepUpChallenge,
} from '../../src/metadata';
import {
  handleOAuthTokenExchange,
  OAUTH_TOKEN_TYPE_ACCESS_TOKEN,
  OAUTH_TOKEN_TYPE_ID_TOKEN,
} from '../../src/oauth-token-exchange';
import { loadPolicies } from '../../src/policy/load';
import { resetMintRateBuckets, type MintAuthority } from '../../src/tokens/mint';
import { createProvider, providerFetch, signToken } from './support';
import { env } from './test-env';

const config = readConfig(env);
const FLY_ISSUER = 'https://oidc.fly.io/acme';

const TEST_SCOPES = {
  gateway: { scopes: ['gateway:models.read', 'gateway:models.write'] },
  sts: { scopes: ['sts:secret-crud'] },
  other: { scopes: ['other:read'] },
} as const;

const TEST_POLICIES = loadPolicies(
  {
    'fly-app.yaml': `
workload: fly-app
environments: [development]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-app
  appId: '2222'
secrets: []
scopes: ['gateway:models.read', 'sts:secret-crud']
`,
  },
  { scopeRegistry: TEST_SCOPES }
);

const AUTHORITY: MintAuthority = {
  policies: TEST_POLICIES,
  scopes: TEST_SCOPES,
};

beforeEach(() => {
  resetMintRateBuckets();
  TokenSignerDO.policyIndexOverride = TEST_POLICIES;
  TokenSignerDO.scopeRegistryOverride = TEST_SCOPES;
});

afterEach(() => {
  TokenSignerDO.policyIndexOverride = null;
  TokenSignerDO.scopeRegistryOverride = null;
});

describe('STS RFC 8414 & RFC 9728 metadata endpoints', () => {
  it('serves RFC 8414 authorization server metadata on GET and HEAD', async () => {
    const get = await SELF.fetch(`${config.issuer}${STS_AUTHORIZATION_SERVER_METADATA_PATH}`);
    expect(get.status).toBe(200);
    expect(get.headers.get('cache-control')).toBe('public, max-age=300');
    const metadata = (await get.json()) as Record<string, unknown>;
    expect(metadata).toEqual({
      issuer: config.issuer,
      jwks_uri: `${config.issuer}/.well-known/jwks.json`,
      token_endpoint: `${config.issuer}${STS_OAUTH_TOKEN_HTTP_PATH}`,
      grant_types_supported: [OAUTH_TOKEN_EXCHANGE_GRANT_TYPE],
      token_endpoint_auth_methods_supported: ['none'],
    });
    expect('response_types_supported' in metadata).toBe(false);

    const head = await SELF.fetch(`${config.issuer}${STS_AUTHORIZATION_SERVER_METADATA_PATH}`, {
      method: 'HEAD',
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');

    const post = await SELF.fetch(`${config.issuer}${STS_AUTHORIZATION_SERVER_METADATA_PATH}`, {
      method: 'POST',
    });
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD');
  });

  it('serves RFC 9728 protected resource metadata on GET and HEAD', async () => {
    const get = await SELF.fetch(`${config.issuer}${STS_PROTECTED_RESOURCE_METADATA_PATH}`);
    expect(get.status).toBe(200);
    expect(get.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await get.json()).toEqual({
      resource: config.issuer,
      authorization_servers: [config.issuer, UTS_ENDPOINTS[config.environment].issuer],
      scopes_supported: [STS_SECRET_CRUD.scope, STS_SECRET_CRUD_APPROVE.scope],
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo STS',
    });

    const head = await SELF.fetch(`${config.issuer}${STS_PROTECTED_RESOURCE_METADATA_PATH}`, {
      method: 'HEAD',
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('formats RFC 9728 Bearer and RFC 9470 step-up challenges and maps step_up_stale to 401', () => {
    expect(secretCrudResultHttpStatus({ status: 'refused', reason: 'step_up_stale' })).toBe(401);
    expect(stsBearerChallenge(config, 'invalid_token')).toBe(
      `Bearer resource_metadata="${config.issuer}${STS_PROTECTED_RESOURCE_METADATA_PATH}", error="invalid_token"`
    );
    expect(stsStepUpChallenge(config)).toBe(
      `Bearer error="insufficient_user_authentication", error_description="approver passkey step-up required", acr_values="${UTS_ACR_AAL2}", max_age="600", resource_metadata="${config.issuer}${STS_PROTECTED_RESOURCE_METADATA_PATH}"`
    );
  });
});

describe('STS RFC 8693 OAuth 2.0 Token Exchange facade (POST /oauth/token)', () => {
  async function exchange(
    body: URLSearchParams,
    options?: { method?: string; contentType?: string }
  ) {
    const provider = await createProvider(FLY_ISSUER, config.issuer);
    const subjectToken = await signToken(
      provider,
      { org_id: '1111', org_name: 'acme', app_id: '2222', app_name: 'fly-app' },
      { audience: config.issuer }
    );
    if (body.get('subject_token') === '__VALID__') body.set('subject_token', subjectToken);
    const verifier = new IdentityVerifier({
      policies: TEST_POLICIES.all(),
      environment: config.environment,
      audience: config.issuer,
      fetch: providerFetch([provider]).fetch,
    });
    const ctx = createExecutionContext();
    const request = new Request(`${config.issuer}${STS_OAUTH_TOKEN_HTTP_PATH}`, {
      method: options?.method ?? 'POST',
      headers: { 'content-type': options?.contentType ?? 'application/x-www-form-urlencoded' },
      body: options?.method === 'GET' ? undefined : body.toString(),
    });
    const response = await handleOAuthTokenExchange({
      request,
      env,
      ctx,
      config,
      authority: AUTHORITY,
      verifier,
      readBody: async req => ({ status: 'ok', text: await req.text() }),
    });
    await waitOnExecutionContext(ctx);
    return response;
  }

  it('exchanges a verified provider OIDC token for a signed STS access token', async () => {
    const response = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
        resource: 'urn:kilo:service:gateway',
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      issued_token_type: OAUTH_TOKEN_TYPE_ACCESS_TOKEN,
      token_type: 'Bearer',
      scope: 'gateway:models.read',
    });
    expect(typeof body.access_token).toBe('string');
    expect(typeof body.expires_in).toBe('number');

    const jwksResponse = await handleRequest(
      new Request(`${config.issuer}/.well-known/jwks.json`),
      env,
      createExecutionContext(),
      AUTHORITY
    );
    const jwks = (await jwksResponse.json()) as { keys: Array<Record<string, unknown>> };
    const { payload } = await jwtVerify(body.access_token as string, createLocalJWKSet(jwks), {
      issuer: config.issuer,
      audience: 'gateway',
      typ: 'at+jwt',
    });
    expect(payload.sub).toBe('service:fly-app');
    expect(payload.scope).toBe('gateway:models.read');

    // Echoing the RFC 9728 `resource` origin (`config.issuer`) succeeds for `sts:*` scopes.
    const stsResourceResponse = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'sts:secret-crud',
        resource: config.issuer,
        audience: config.issuer,
      })
    );
    expect(stsResourceResponse.status).toBe(200);
    const stsBody = (await stsResourceResponse.json()) as Record<string, unknown>;
    expect(stsBody.scope).toBe('sts:secret-crud');
  });

  it('rejects non-POST, non-form Content-Type, unsupported grant_type, and actor_token', async () => {
    const get = await exchange(new URLSearchParams(), { method: 'GET' });
    expect(get.status).toBe(405);
    expect(get.headers.get('allow')).toBe('POST');

    const jsonReq = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      }),
      { contentType: 'application/json' }
    );
    expect(jsonReq.status).toBe(400);
    expect(await jsonReq.json()).toEqual({
      error: 'invalid_request',
      error_description: 'content-type must be application/x-www-form-urlencoded',
    });

    const wrongGrant = await exchange(
      new URLSearchParams({
        grant_type: 'client_credentials',
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      })
    );
    expect(wrongGrant.status).toBe(400);
    expect(await wrongGrant.json()).toMatchObject({ error: 'unsupported_grant_type' });

    const actor = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        actor_token: 'abc',
        scope: 'gateway:models.read',
      })
    );
    expect(actor.status).toBe(400);
    expect(await actor.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('maps policy denials to RFC 8693 / RFC 6749 error codes', async () => {
    const badTarget = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
        audience: 'other',
      })
    );
    expect(badTarget.status).toBe(400);
    expect(await badTarget.json()).toMatchObject({ error: 'invalid_target' });

    const deniedScope = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.write',
      })
    );
    expect(deniedScope.status).toBe(400);
    expect(await deniedScope.json()).toMatchObject({ error: 'invalid_scope' });

    const deniedAud = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'other:read',
      })
    );
    expect(deniedAud.status).toBe(400);
    expect(await deniedAud.json()).toMatchObject({ error: 'invalid_target' });

    const badSubject = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: 'not.a.jwt',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      })
    );
    expect(badSubject.status).toBe(400);
    expect(await badSubject.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('enforces route wiring, query-string refusal, repeated params, and 4 KiB body cap via SELF.fetch', async () => {
    const withQuery = await SELF.fetch(
      `${config.issuer}${STS_OAUTH_TOKEN_HTTP_PATH}?grant_type=${OAUTH_TOKEN_EXCHANGE_GRANT_TYPE}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: 'some.jwt.token',
          subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
          scope: 'gateway:models.read',
        }).toString(),
      }
    );
    expect(withQuery.status).toBe(400);
    expect(await withQuery.json()).toEqual({
      error: 'invalid_request',
      error_description: 'send token exchange parameters in the form body',
    });

    const oversized = await SELF.fetch(`${config.issuer}${STS_OAUTH_TOKEN_HTTP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${OAUTH_TOKEN_EXCHANGE_GRANT_TYPE}&subject_token=${'a'.repeat(5000)}`,
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toMatchObject({ error: 'invalid_request' });

    const repeated = await SELF.fetch(`${config.issuer}${STS_OAUTH_TOKEN_HTTP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `grant_type=${OAUTH_TOKEN_EXCHANGE_GRANT_TYPE}&subject_token=a&subject_token=b&subject_token_type=${OAUTH_TOKEN_TYPE_ID_TOKEN}&scope=gateway:models.read`,
    });
    expect(repeated.status).toBe(400);
    expect(await repeated.json()).toMatchObject({ error: 'invalid_request' });
  });
});
