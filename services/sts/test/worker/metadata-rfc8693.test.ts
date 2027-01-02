import {
  createExecutionContext,
  runDurableObjectAlarm,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from 'cloudflare:test';
import {
  AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN,
  GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
  LOCAL_STS_BASE_PORT,
  LOCAL_STS_ISSUER,
  LOCAL_STS_PORT,
  O11Y_LOCAL_ORIGIN,
  O11Y_LOCAL_PORT,
  O11Y_PRODUCTION_ORIGIN,
  SESSION_SYNC_PRODUCTION_ORIGIN,
  STS_AUTHORIZATION_SERVER_METADATA_PATH,
  STS_OAUTH_TOKEN_HTTP_PATH,
  STS_PROTECTED_RESOURCE_METADATA_PATH,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  secretCrudResultHttpStatus,
} from '@kilocode/sts-contracts';
import { UTS_ACR_AAL2, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { createLocalJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearDenialBuffers } from '../../src/audit/denials';
import { VERIFIER_RETRY_AFTER_SECONDS } from '../../src/constants';
import { TokenSignerDO } from '../../src/dos/TokenSignerDO';
import { getDenialStub } from '../../src/dos/stubs';
import { readConfig, type StsConfig } from '../../src/env';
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
  OAUTH_TOKEN_TYPE_JWT,
} from '../../src/oauth-token-exchange';
import { loadPolicies } from '../../src/policy/load';
import { resetMintRateBuckets, type MintAuthority } from '../../src/tokens/mint';
import type { BodyReadResult } from '../../src/types';
import { resetDenialObject } from './reset';
import { createProvider, providerFetch, signToken } from './support';
import { env } from './test-env';

const config = readConfig(env);
const FLY_ISSUER = 'https://oidc.fly.io/acme';

const TEST_SCOPES = {
  gateway: { scopes: ['gateway:models.read', 'gateway:models.write'] },
  sts: { scopes: ['sts:secret-crud'] },
  other: { scopes: ['other:read'] },
  'git-token-service': { scopes: ['git-token-service:rpc.tokens.read'] },
  'session-sync': { scopes: ['session-sync:internal.call'] },
  o11y: { scopes: ['o11y:api-metrics.write'] },
  'ai-gateway-secure-proxy': { scopes: ['ai-gateway-secure-proxy:request.forward'] },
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
scopes: [
  'gateway:models.read',
  'sts:secret-crud',
  'git-token-service:rpc.tokens.read',
  'session-sync:internal.call',
  'ai-gateway-secure-proxy:request.forward',
]
`,
    'web.yaml': `
workload: web
environments: [development]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: web
  appId: '4444'
secrets: []
scopes: ['o11y:api-metrics.write']
`,
    'fly-app-prod.yaml': `
workload: fly-app-prod
environments: [production]
identity:
  kind: fly-oidc
  org: acme
  orgId: '1111'
  app: fly-app-prod
  appId: '3333'
secrets: []
scopes: ['gateway:models.read']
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
    expect(stsBearerChallenge(config, 'insufficient_scope')).toBe(
      `Bearer resource_metadata="${config.issuer}${STS_PROTECTED_RESOURCE_METADATA_PATH}", error="insufficient_scope"`
    );
    expect(stsBearerChallenge(config, 'insufficient_scope', STS_SECRET_CRUD.scope)).toBe(
      `Bearer resource_metadata="${config.issuer}${STS_PROTECTED_RESOURCE_METADATA_PATH}", error="insufficient_scope", scope="sts:secret-crud"`
    );
    expect(stsStepUpChallenge(config)).toBe(
      `Bearer error="insufficient_user_authentication", error_description="approver passkey step-up required", acr_values="${UTS_ACR_AAL2}", max_age="600", resource_metadata="${config.issuer}${STS_PROTECTED_RESOURCE_METADATA_PATH}"`
    );
  });
});

describe('STS RFC 8693 OAuth 2.0 Token Exchange facade (POST /oauth/token)', () => {
  beforeEach(async () => {
    clearDenialBuffers();
    await resetDenialObject(getDenialStub(env, config));
  });

  afterEach(async () => {
    clearDenialBuffers();
    await resetDenialObject(getDenialStub(env, config));
  });

  async function closeDenialWindows(): Promise<void> {
    await runInDurableObject(getDenialStub(env, config), (_instance, state) => {
      state.storage.sql.exec(`UPDATE denial_window SET minute = '2020-01-01T00:00'`);
    });
  }

  type DenialEvent = {
    type: string;
    data: {
      outcome: string;
      actor: { id: string };
      attributes: Record<string, unknown>;
    };
  };

  function denialEvents(): Promise<DenialEvent[]> {
    return runInDurableObject(getDenialStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ event: string }>('SELECT event FROM audit_event ORDER BY seq')
        .toArray()
        .map(row => JSON.parse(row.event))
    );
  }

  function denialRows(): Promise<Array<Record<string, unknown>>> {
    return runInDurableObject(getDenialStub(env, config), (_instance, state) =>
      state.storage.sql
        .exec<{ denial: string }>('SELECT denial FROM denial_window')
        .toArray()
        .map(row => JSON.parse(row.denial))
    );
  }

  async function exchange(
    body: URLSearchParams,
    options?: {
      method?: string;
      contentType?: string | null;
      claims?: JWTPayload;
      verifier?: IdentityVerifier;
      expiresAt?: number;
      readBody?: (request: Request, limit: number) => Promise<BodyReadResult>;
      config?: StsConfig;
    }
  ) {
    const exchangeConfig = options?.config ?? config;
    let verifier = options?.verifier;
    if (verifier === undefined) {
      const provider = await createProvider(FLY_ISSUER, config.issuer);
      const subjectToken = await signToken(
        provider,
        options?.claims ?? {
          org_id: '1111',
          org_name: 'acme',
          app_id: '2222',
          app_name: 'fly-app',
        },
        {
          audience: config.issuer,
          ...(options?.expiresAt !== undefined ? { expiresAt: options.expiresAt } : {}),
        }
      );
      if (body.get('subject_token') === '__VALID__') body.set('subject_token', subjectToken);
      verifier = new IdentityVerifier({
        policies: TEST_POLICIES.all(),
        environment: exchangeConfig.environment,
        audience: config.issuer,
        fetch: providerFetch([provider]).fetch,
      });
    }
    const ctx = createExecutionContext();
    const contentType =
      options?.contentType === undefined
        ? 'application/x-www-form-urlencoded'
        : options.contentType;
    const request = new Request(`${exchangeConfig.issuer}${STS_OAUTH_TOKEN_HTTP_PATH}`, {
      method: options?.method ?? 'POST',
      headers: contentType === null ? undefined : { 'content-type': contentType },
      body: options?.method === 'GET' ? undefined : body.toString(),
    });
    if (contentType === null) {
      // A string Request body defaults to `text/plain;charset=UTF-8`; remove it so the
      // missing-header branch is actually exercised.
      request.headers.delete('content-type');
      expect(request.headers.get('content-type')).toBeNull();
    }
    const response = await handleOAuthTokenExchange({
      request,
      env,
      ctx,
      config: exchangeConfig,
      authority: AUTHORITY,
      verifier,
      readBody: options?.readBody ?? (async req => ({ status: 'ok', text: await req.text() })),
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

  it('accepts form Content-Type values with parameters, whitespace, and case variations', async () => {
    for (const contentType of [
      'application/x-www-form-urlencoded; charset=utf-8',
      'APPLICATION/X-WWW-FORM-URLENCODED',
      '  Application/X-Www-Form-Urlencoded ; charset=UTF-8  ',
    ]) {
      const response = await exchange(
        new URLSearchParams({
          grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: '__VALID__',
          subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
          scope: 'gateway:models.read',
        }),
        { contentType }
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
    }
  });

  it('rejects a missing Content-Type before reading the body or verifying identity without recording a denial', async () => {
    let readBodyCalls = 0;
    let verifierCalls = 0;
    const verifier = {
      verify: async () => {
        verifierCalls += 1;
        throw new Error('content-type validation must run before identity verification');
      },
    } as unknown as IdentityVerifier;

    const response = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: 'not-a-jwt',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      }),
      {
        contentType: null,
        verifier,
        readBody: async () => {
          readBodyCalls += 1;
          return { status: 'ok', text: '' };
        },
      }
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    expect(await response.json()).toEqual({
      error: 'invalid_request',
      error_description: 'content-type must be application/x-www-form-urlencoded',
    });
    expect(readBodyCalls).toBe(0);
    expect(verifierCalls).toBe(0);
    expect(await denialRows()).toEqual([]);
  });

  it('maps a timed out body read to 408 invalid_request before verifying identity without recording a denial', async () => {
    let verifierCalls = 0;
    const verifier = {
      verify: async () => {
        verifierCalls += 1;
        throw new Error('body timeout must be handled before identity verification');
      },
    } as unknown as IdentityVerifier;

    const response = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: 'not-a-jwt',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      }),
      {
        verifier,
        readBody: async () => ({ status: 'timed_out' }),
      }
    );
    expect(response.status).toBe(408);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    expect(await response.json()).toEqual({
      error: 'invalid_request',
      error_description: 'request body timed out',
    });
    expect(verifierCalls).toBe(0);
    expect(await denialRows()).toEqual([]);
  });

  it('rejects disallowed subject_token_type values before verifying identity without recording a denial', async () => {
    let verifierCalls = 0;
    const verifier = {
      verify: async () => {
        verifierCalls += 1;
        throw new Error('subject_token_type validation must run before identity verification');
      },
    } as unknown as IdentityVerifier;

    for (const subjectTokenType of [
      OAUTH_TOKEN_TYPE_ACCESS_TOKEN,
      'urn:ietf:params:oauth:token-type:refresh_token',
      'not-a-token-type',
    ]) {
      const response = await exchange(
        new URLSearchParams({
          grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: 'not-a-jwt',
          subject_token_type: subjectTokenType,
          scope: 'gateway:models.read',
        }),
        { verifier }
      );
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        error_description: 'subject_token_type must be id_token or jwt',
      });
    }

    expect(verifierCalls).toBe(0);
    expect(await denialRows()).toEqual([]);

    const jwtResponse = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_JWT,
        scope: 'gateway:models.read',
      })
    );
    expect(jwtResponse.status).toBe(200);
    expect(await jwtResponse.json()).toMatchObject({
      issued_token_type: OAUTH_TOKEN_TYPE_ACCESS_TOKEN,
      token_type: 'Bearer',
      scope: 'gateway:models.read',
    });
  });

  it('maps provider discovery and JWKS outages to 503 temporarily_unavailable with Retry-After', async () => {
    const provider = await createProvider(FLY_ISSUER, config.issuer);
    const subjectToken = await signToken(
      provider,
      {
        org_id: '1111',
        org_name: 'acme',
        app_id: '2222',
        app_name: 'fly-app',
      },
      { audience: config.issuer }
    );

    for (const stage of ['discovery', 'jwks'] as const) {
      const fetch = providerFetch([provider]);
      fetch.faults[stage] = 'error';
      const verifier = new IdentityVerifier({
        policies: TEST_POLICIES.all(),
        environment: config.environment,
        audience: config.issuer,
        fetch: fetch.fetch,
      });

      const response = await exchange(
        new URLSearchParams({
          grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: subjectToken,
          subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
          scope: 'gateway:models.read',
        }),
        { verifier }
      );
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe(String(VERIFIER_RETRY_AFTER_SECONDS));
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
      expect(await response.json()).toEqual({
        error: 'temporarily_unavailable',
        error_description: 'identity provider keys are temporarily unavailable',
      });
    }

    expect(await denialRows()).toEqual([]);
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

  it('audits a verified provider subject_token whose workload is unknown', async () => {
    const response = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      }),
      {
        claims: {
          org_id: '1111',
          org_name: 'acme',
          app_id: '9999',
          app_name: 'unknown-app',
        },
      }
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    expect(await response.json()).toEqual({
      error: 'invalid_grant',
      error_description: 'subject_token was rejected',
    });

    await closeDenialWindows();
    expect(await runDurableObjectAlarm(getDenialStub(env, config))).toBe(true);
    const events = await denialEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('ai.kilo.sts.token.denied');
    expect(events[0]?.data.outcome).toBe('denied');
    expect(events[0]?.data.actor.id).toBe('fly:1111/9999');
    expect(events[0]?.data.attributes).toMatchObject({
      channel: 'http',
      reason: 'unknown_workload',
      workload: 'fly:1111/9999',
      count: 1,
      overflow: true,
    });
  });

  it('audits a verified provider subject_token matching another environment', async () => {
    const response = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      }),
      {
        claims: {
          org_id: '1111',
          org_name: 'acme',
          app_id: '3333',
          app_name: 'fly-app-prod',
        },
      }
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_grant',
      error_description: 'subject_token was rejected',
    });

    await closeDenialWindows();
    expect(await runDurableObjectAlarm(getDenialStub(env, config))).toBe(true);
    const events = await denialEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('ai.kilo.sts.token.denied');
    expect(events[0]?.data.outcome).toBe('denied');
    expect(events[0]?.data.actor.id).toBe('fly-app-prod');
    expect(events[0]?.data.attributes).toMatchObject({
      channel: 'http',
      reason: 'environment_mismatch',
      workload: 'fly-app-prod',
      count: 1,
      overflow: false,
      claims: [
        'app_id=3333',
        'app_name=fly-app-prod',
        'org_id=1111',
        'org_name=acme',
        'provider=fly',
      ],
    });
  });

  it('does not record a denial for an unverified malformed subject_token', async () => {
    const response = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: 'not.a.jwt',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      })
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('pragma')).toBe('no-cache');
    expect(await response.json()).toEqual({
      error: 'invalid_grant',
      error_description: 'subject_token was rejected',
    });
    expect(await denialRows()).toEqual([]);
  });

  it('rejects mismatched and repeated resource parameters before verifying identity', async () => {
    let verifierCalls = 0;
    const verifier = {
      verify: async () => {
        verifierCalls += 1;
        throw new Error('resource validation must run before identity verification');
      },
    } as unknown as IdentityVerifier;

    const mismatched: Array<{ scope: string; resources: string[] }> = [
      { scope: 'gateway:models.read', resources: ['urn:kilo:service:other'] },
      { scope: 'gateway:models.read', resources: ['other'] },
      { scope: 'gateway:models.read', resources: [config.issuer] },
    ];
    const repeated: string[][] = [
      ['gateway', 'gateway'],
      ['gateway', ''],
      ['gateway', 'other'],
    ];

    for (const testCase of mismatched) {
      const body = new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: 'not-a-jwt',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: testCase.scope,
      });
      for (const resource of testCase.resources) body.append('resource', resource);

      const response = await exchange(body, { verifier });
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
      expect(await response.json()).toEqual({
        error: 'invalid_target',
        error_description: 'resource must match the requested scope audience',
      });
    }

    for (const resources of repeated) {
      const body = new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: 'not-a-jwt',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      });
      for (const resource of resources) body.append('resource', resource);

      const response = await exchange(body, { verifier });
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        error_description: 'resource must not be repeated',
      });
    }

    for (const audience of ['gateway', 'other']) {
      const body = new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: 'not-a-jwt',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      });
      body.append('audience', audience);
      body.append('audience', audience);

      const response = await exchange(body, { verifier });
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        error_description: 'audience must not be repeated',
      });
    }

    expect(verifierCalls).toBe(0);
    expect(await denialRows()).toEqual([]);
  });

  it('rejects missing, empty, repeated, multi-value, and malformed scope before verifying identity', async () => {
    let verifierCalls = 0;
    const verifier = {
      verify: async () => {
        verifierCalls += 1;
        throw new Error('scope validation must run before identity verification');
      },
    } as unknown as IdentityVerifier;

    const requiredOnceCases: string[][] = [
      [],
      [''],
      ['gateway:models.read', 'gateway:models.read'],
    ];
    for (const scopeValues of requiredOnceCases) {
      const body = new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: 'not-a-jwt',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
      });
      for (const scope of scopeValues) body.append('scope', scope);

      const response = await exchange(body, { verifier });
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
      expect(await response.json()).toEqual({
        error: 'invalid_request',
        error_description: 'scope is required once',
      });
    }

    for (const scope of [
      'gateway:models.read sts:secret-crud',
      'not-a-scope',
      'gateway:',
      ':models.read',
    ]) {
      const response = await exchange(
        new URLSearchParams({
          grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: 'not-a-jwt',
          subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
          scope,
        }),
        { verifier }
      );
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
      expect(await response.json()).toEqual({
        error: 'invalid_scope',
        error_description: 'scope must name one STS scope',
      });
    }

    expect(verifierCalls).toBe(0);
    expect(await denialRows()).toEqual([]);
  });

  it('accepts matching RFC 9728 resource origins for non-STS audiences and rejects other origins', async () => {
    const webClaims: JWTPayload = {
      org_id: '1111',
      org_name: 'acme',
      app_id: '4444',
      app_name: 'web',
    };
    const cases = [
      { scope: 'git-token-service:rpc.tokens.read', origin: GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN },
      { scope: 'o11y:api-metrics.write', origin: O11Y_PRODUCTION_ORIGIN, claims: webClaims },
      { scope: 'o11y:api-metrics.write', origin: O11Y_LOCAL_ORIGIN, claims: webClaims },
    ];
    for (const testCase of cases) {
      for (const field of ['audience', 'resource'] as const) {
        const body = new URLSearchParams({
          grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: '__VALID__',
          subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
          scope: testCase.scope,
        });
        body.set(field, testCase.origin);

        const response = await exchange(body, { claims: testCase.claims });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ scope: testCase.scope });
      }
    }

    const crossAudience = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'git-token-service:rpc.tokens.read',
        resource: SESSION_SYNC_PRODUCTION_ORIGIN,
      })
    );
    expect(crossAudience.status).toBe(400);
    expect(await crossAudience.json()).toMatchObject({ error: 'invalid_target' });

    expect(new URL(LOCAL_STS_ISSUER).port).toBe(String(LOCAL_STS_PORT));
    const issuerWithOffset = (offset: number): StsConfig => {
      const issuer = new URL(LOCAL_STS_ISSUER);
      issuer.port = String(LOCAL_STS_BASE_PORT + offset);
      return { ...config, issuer: issuer.origin };
    };
    const o11yOriginWithOffset = (offset: number): string => {
      const origin = new URL(O11Y_LOCAL_ORIGIN);
      origin.port = String(O11Y_LOCAL_PORT + offset);
      return origin.origin;
    };
    const exchangeO11y = (
      targetConfig: StsConfig,
      target: string,
      field: 'audience' | 'resource'
    ) => {
      const body = new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'o11y:api-metrics.write',
      });
      body.set(field, target);
      return exchange(body, { config: targetConfig, claims: webClaims });
    };

    for (const offset of [25, 5000]) {
      const shiftedConfig = issuerWithOffset(offset);
      for (const field of ['audience', 'resource'] as const) {
        const response = await exchangeO11y(shiftedConfig, o11yOriginWithOffset(offset), field);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ scope: 'o11y:api-metrics.write' });
      }
    }

    const maxOffsetConfig = issuerWithOffset(5000);
    const rejectedTargets: Array<[StsConfig, string]> = [
      [maxOffsetConfig, o11yOriginWithOffset(5001)],
      [issuerWithOffset(5001), o11yOriginWithOffset(5001)],
    ];
    const belowBaseIssuer = new URL(LOCAL_STS_ISSUER);
    belowBaseIssuer.port = String(LOCAL_STS_BASE_PORT - 25);
    rejectedTargets.push([
      { ...config, issuer: belowBaseIssuer.origin },
      o11yOriginWithOffset(-25),
    ]);
    const httpsIssuer = new URL(LOCAL_STS_ISSUER);
    httpsIssuer.protocol = 'https:';
    httpsIssuer.port = String(LOCAL_STS_BASE_PORT + 25);
    rejectedTargets.push([{ ...config, issuer: httpsIssuer.origin }, o11yOriginWithOffset(25)]);
    const nonLocalIssuer = new URL(LOCAL_STS_ISSUER);
    nonLocalIssuer.hostname = '127.0.0.1';
    nonLocalIssuer.port = String(LOCAL_STS_BASE_PORT + 25);
    rejectedTargets.push([{ ...config, issuer: nonLocalIssuer.origin }, o11yOriginWithOffset(25)]);
    for (const [targetConfig, target] of rejectedTargets) {
      const response = await exchangeO11y(targetConfig, target, 'resource');
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_target' });
    }

    const productionConfig: StsConfig = { ...config, environment: 'production' };
    for (const field of ['audience', 'resource'] as const) {
      const body = new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'ai-gateway-secure-proxy:request.forward',
      });
      body.set(field, AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN);
      const response = await exchange(body);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        scope: 'ai-gateway-secure-proxy:request.forward',
      });
    }

    for (const target of [
      GIT_TOKEN_SERVICE_PRODUCTION_ORIGIN,
      SESSION_SYNC_PRODUCTION_ORIGIN,
      `${AI_GATEWAY_SECURE_PROXY_PRODUCTION_ORIGIN}/`,
    ]) {
      for (const field of ['audience', 'resource'] as const) {
        const body = new URLSearchParams({
          grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
          subject_token: '__VALID__',
          subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
          scope: 'ai-gateway-secure-proxy:request.forward',
        });
        body.set(field, target);
        const response = await exchange(body);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'invalid_target' });
      }
    }

    const productionLocalOrigin = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'o11y:api-metrics.write',
        resource: O11Y_LOCAL_ORIGIN,
      }),
      { config: productionConfig, claims: webClaims }
    );
    expect(productionLocalOrigin.status).toBe(400);
    expect(await productionLocalOrigin.json()).toMatchObject({ error: 'invalid_target' });
  });

  it('maps attestation_expiring and unknown_scope mint denials and records their denials', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expiring = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.read',
      }),
      { expiresAt: now + 30 }
    );
    expect(expiring.status).toBe(400);
    expect(expiring.headers.get('cache-control')).toBe('no-store');
    expect(expiring.headers.get('pragma')).toBe('no-cache');
    expect(await expiring.json()).toEqual({
      error: 'invalid_grant',
      error_description: 'grant denied: attestation_expiring',
    });

    const unknownScope = await exchange(
      new URLSearchParams({
        grant_type: OAUTH_TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: '__VALID__',
        subject_token_type: OAUTH_TOKEN_TYPE_ID_TOKEN,
        scope: 'gateway:models.missing',
      })
    );
    expect(unknownScope.status).toBe(400);
    expect(unknownScope.headers.get('cache-control')).toBe('no-store');
    expect(unknownScope.headers.get('pragma')).toBe('no-cache');
    expect(await unknownScope.json()).toEqual({
      error: 'invalid_scope',
      error_description: 'scope denied: unknown_scope',
    });

    const rows = await denialRows();
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(
      expect.objectContaining({
        kind: 'token',
        channel: 'http',
        reason: 'attestation_expiring',
        actor: 'fly-app',
        audience: 'gateway',
        scope: 'gateway:models.read',
      })
    );
    expect(rows).toContainEqual(
      expect.objectContaining({
        kind: 'token',
        channel: 'http',
        reason: 'unknown_scope',
        actor: 'fly-app',
      })
    );
  });
});
