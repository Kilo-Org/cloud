import {
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
  UTS_ID_JAG_JWT_TYPE,
  resourceOfAudience,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { paramsOf } from '../../src/oauth/params';
import { exchangeClientCredentialsAssertion } from '../../src/oidc-exchange/client-credentials';
import { handleClientCredentialsGrant } from '../../src/oidc-exchange/http-handler';
import { clearOidcJwksCache, type JwkKey } from '../../src/oidc-exchange/ssrf-jwks';

const UTS_ISSUER = 'https://uts.kiloapps.io';
const IDP_ISSUER = 'https://idp.acme.example.com';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BOT = 'bot-sa-22222222-2222-4222-8222-222222222222';
const MCP_RESOURCE = 'https://mcp.kiloapps.io/mcp';
const GATEWAY_RESOURCE = resourceOfAudience('kilo-gateway');

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const json64 = (value: unknown) => base64Url(new TextEncoder().encode(JSON.stringify(value)));

const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
  'sign',
  'verify',
])) as CryptoKeyPair;
const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
publicJwk.kid = 'sa-1';
publicJwk.use = 'sig';

async function clientAssertion(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const protectedHeader = { alg: 'ES256', kid: 'sa-1', typ: 'JWT', ...header };
  const payload = {
    iss: IDP_ISSUER,
    sub: BOT,
    aud: UTS_ISSUER,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 120,
    ...claims,
  };
  const input = `${json64(protectedHeader)}.${json64(payload)}`;
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    keyPair.privateKey,
    new TextEncoder().encode(input)
  );
  return `${input}.${base64Url(new Uint8Array(signature))}`;
}

function policy(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pol-cc-1',
    orgId: ORG_ID,
    botUserId: BOT,
    name: 'acme m2m',
    issuer: IDP_ISSUER,
    audience: null,
    subjectPattern: BOT,
    extraClaims: {},
    maxTtlSeconds: 300,
    status: 'active',
    createdBy: 'u1',
    createdAt: new Date().toISOString(),
    revokedAt: null,
    lastUsedAt: null,
    ...overrides,
  };
}

function fakeStore(rows: unknown[], proofs = new Set<string>()) {
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) =>
      work({
        select: () => ({
          from: () => ({
            where: async () => rows,
          }),
        }),
        update: () => ({
          set: () => ({ where: () => ({ returning: async () => [{ id: 'pol-cc-1' }] }) }),
        }),
        insert: () => ({
          values: (row: { jkt: Uint8Array; jti: string }) => ({
            onConflictDoNothing: () => ({
              returning: async () => {
                const key = `${base64Url(row.jkt)}:${row.jti}`;
                if (proofs.has(key)) return [];
                proofs.add(key);
                return [{ jti: row.jti }];
              },
            }),
          }),
        }),
      }),
  };
  return { store: store as never, proofs };
}

function jwksFetch(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${IDP_ISSUER}/.well-known/openid-configuration`) {
      return new Response(JSON.stringify({ issuer: IDP_ISSUER, jwks_uri: `${IDP_ISSUER}/jwks` }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === `${IDP_ISSUER}/jwks`) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('OAuth Client Credentials private_key_jwt grant (SEP-1046)', () => {
  beforeEach(() => {
    clearOidcJwksCache();
  });

  it('mints a kilo-mcp:catalog.read token with policy sid when targeting the MCP resource', async () => {
    let signedClaims: Record<string, unknown> | undefined;
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion(),
        resources: [MCP_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async claims => {
        signedClaims = claims;
        return 'signed-mcp-cc-token';
      },
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({
      ok: true,
      accessToken: 'signed-mcp-cc-token',
      scope: KILO_MCP_CATALOG_READ_SCOPE,
      policyId: 'pol-cc-1',
    });
    expect(signedClaims).toMatchObject({
      sub: BOT,
      org: ORG_ID,
      aud: 'kilo-mcp',
      scope: KILO_MCP_CATALOG_READ_SCOPE,
      sid: 'pol-cc-1',
    });
  });

  it('mints kilo-mcp:catalog.invoke when explicitly requested for the MCP resource', async () => {
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion(),
        scope: KILO_MCP_CATALOG_INVOKE_SCOPE,
        resources: [MCP_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => 'signed-invoke-token',
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({
      ok: true,
      accessToken: 'signed-invoke-token',
      scope: KILO_MCP_CATALOG_INVOKE_SCOPE,
    });
  });

  it('rejects RFC 10070 audience violation (token endpoint URL instead of issuer)', async () => {
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({ aud: `${UTS_ISSUER}/token` }),
        resources: [MCP_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => 'never',
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
  });

  it('rejects replayed client_assertion jti on second redemption', async () => {
    const { store } = fakeStore([policy()]);
    const jwt = await clientAssertion({ jti: 'unique-jti-replay-test' });
    const first = await exchangeClientCredentialsAssertion({
      store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: jwt,
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => 'first-token',
      fetchImpl: jwksFetch(),
    });
    expect(first.ok).toBe(true);

    const second = await exchangeClientCredentialsAssertion({
      store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: jwt,
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => 'second-token',
      fetchImpl: jwksFetch(),
    });
    expect(second).toMatchObject({ ok: false, status: 400, error: 'invalid_client' });
  });

  it('rejects ID-JAG typ assertions at client_credentials', async () => {
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({}, { typ: UTS_ID_JAG_JWT_TYPE }),
        resources: [MCP_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => 'never',
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
  });

  it('rejects shared secrets (client_secret or Basic auth) in handleClientCredentialsGrant', async () => {
    const deps = {
      config: { environment: 'production', endpoints: { issuer: UTS_ISSUER } },
    } as never;
    const withSecret = await handleClientCredentialsGrant(
      new Request(`${UTS_ISSUER}/token`, { method: 'POST' }),
      paramsOf(new URLSearchParams([['client_secret', 'nope']])),
      deps,
      async () => {
        throw new Error('unexpected store access');
      }
    );
    expect(withSecret.status).toBe(401);
    expect(await withSecret.json()).toMatchObject({ error: 'invalid_client' });

    const withBasic = await handleClientCredentialsGrant(
      new Request(`${UTS_ISSUER}/token`, {
        method: 'POST',
        headers: { Authorization: 'Basic Ym90OnNlY3JldA==' },
      }),
      paramsOf(new URLSearchParams()),
      deps,
      async () => {
        throw new Error('unexpected store access');
      }
    );
    expect(withBasic.status).toBe(401);
    expect(await withBasic.json()).toMatchObject({ error: 'invalid_client' });
  });

  it('rejects mismatched RFC 8707 resource vs scope', async () => {
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion(),
        scope: KILO_MCP_CATALOG_READ_SCOPE,
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => 'never',
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_target' });
  });
});
