import {
  KILO_API_MCP_READ_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
  UTS_CLIENT_AUTHENTICATION_JWT_TYPE,
  UTS_ID_JAG_JWT_TYPE,
  UTS_JWT_TOKEN_TYPE_URN,
  WORKLOAD_OIDC_CLIENT_ID,
  resourceOfAudience,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { paramsOf } from '../../src/oauth/params';
import { exchangeClientCredentialsAssertion } from '../../src/oidc-exchange/client-credentials';
import { exchangeWorkloadOidcToken } from '../../src/oidc-exchange/endpoint';
import { handleClientCredentialsGrant } from '../../src/oidc-exchange/http-handler';
import { clearOidcJwksCache, type JwkKey } from '../../src/oidc-exchange/ssrf-jwks';
import { OIDC_JWT_CLOCK_SKEW_SECONDS } from '../../src/oidc-exchange/verify-jwt';
import {
  clearOidcPolicyTouchCache,
  exchangeWorkloadOidcDelegated,
} from '../../src/oidc-exchange/store';

const UTS_ISSUER = 'https://uts.kiloapps.io';
const IDP_ISSUER = 'https://idp.acme.example.com';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BOT = 'bot-sa-22222222-2222-4222-8222-222222222222';
const BOT_2 = 'bot-sa-33333333-3333-4333-8333-333333333333';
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
  const protectedHeader = {
    alg: 'ES256',
    kid: 'sa-1',
    typ: UTS_CLIENT_AUTHENTICATION_JWT_TYPE,
    ...header,
  };
  const payload = {
    iss: IDP_ISSUER,
    sub: BOT,
    aud: UTS_ISSUER,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 300,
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

interface RecordedProof {
  jkt: Uint8Array;
  jti: string;
  expiresAt: string;
}

function queryParts(query: unknown): { text: string; params: unknown[] } {
  const texts: string[] = [];
  const params: unknown[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      params.push(node);
      return;
    }
    if (typeof node === 'number' || typeof node === 'boolean' || node instanceof Uint8Array) {
      params.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      if ('queryChunks' in obj) {
        walk(obj.queryChunks);
        return;
      }
      if (Array.isArray(obj.value) && obj.value.every(part => typeof part === 'string')) {
        texts.push(obj.value.join(''));
        return;
      }
      if ('value' in obj) {
        params.push(obj.value);
      }
    }
  };
  walk(query);
  return { text: texts.join(''), params };
}

function fakeStore(
  rows: unknown[],
  proofs = new Set<string>(),
  options: {
    authorityFenced?: boolean;
    subjectRevoked?: boolean;
    /** Simulated newest `uts.subject_operations.source_version` for the subject. */
    latestSubjectOperationVersion?: number;
  } = {}
) {
  const recorded: RecordedProof[] = [];
  const auditTypes: string[] = [];
  const auditEvents: Array<{ type: string; data: { attributes: Record<string, unknown> } }> = [];
  const db = {
    select: () => ({
      from: () => ({
        where: async () => rows,
      }),
    }),
    execute: async (query: unknown) => {
      const { text, params } = queryParts(query);
      const auditType = params.find(
        (param): param is string => typeof param === 'string' && param.startsWith('ai.kilo.uts.')
      );
      if (auditType !== undefined) auditTypes.push(auditType);
      const eventJson = params.find(
        (param): param is string => typeof param === 'string' && param.startsWith('{"specversion"')
      );
      if (eventJson !== undefined) auditEvents.push(JSON.parse(eventJson));
      if (text.includes('pg_advisory_xact_lock_shared')) return { rows: [] };
      if (text.includes('authority_fenced')) {
        const authorityVersionParam = params.find(
          param => typeof param === 'string' && /^\d+$/.test(param)
        );
        const newerSubjectOperation =
          options.latestSubjectOperationVersion !== undefined &&
          authorityVersionParam !== undefined &&
          options.latestSubjectOperationVersion > Number(authorityVersionParam);
        return {
          rows: [
            {
              authority_fenced: options.authorityFenced === true || newerSubjectOperation,
              subject_revoked: options.subjectRevoked === true,
            },
          ],
        };
      }
      if (rows.length === 0) {
        return { rows: [{ active: false, dpop_consumed: false, assertion_consumed: false }] };
      }
      let assertionConsumed = true;
      if (text.includes('from assertion_consumed')) {
        const jktIndex = params.findIndex(param => param instanceof Uint8Array);
        const jkt = params[jktIndex] as Uint8Array;
        const jti = params[jktIndex + 1] as string;
        const expiresAt = params[jktIndex + 2] as string;
        const key = `${base64Url(jkt)}:${jti}`;
        if (proofs.has(key)) {
          assertionConsumed = false;
        } else {
          proofs.add(key);
          recorded.push({ jkt, jti, expiresAt });
        }
      }
      return {
        rows: [{ active: true, dpop_consumed: true, assertion_consumed: assertionConsumed }],
      };
    },
  };
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => work(db),
    transaction: async (work: (db: unknown) => Promise<unknown>) => work(db),
  };
  return { store: store as never, proofs, recorded, auditTypes, auditEvents };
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
    clearOidcPolicyTouchCache();
  });

  it('mints kilo-mcp:catalog.read with policy sid when policy opts into multiple scopes, and retains jti past exp + 30s', async () => {
    let signedClaims: Record<string, unknown> | undefined;
    const now = Math.floor(Date.now() / 1000);
    const exp = now + 300;
    const { store, recorded } = fakeStore([
      policy({
        extraClaims: { scope: `${KILO_MCP_CATALOG_READ_SCOPE} ${KILO_MCP_CATALOG_INVOKE_SCOPE}` },
      }),
    ]);
    const result = await exchangeClientCredentialsAssertion({
      store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({
          iat: now,
          exp,
          scope: `${KILO_MCP_CATALOG_READ_SCOPE} offline_access`,
        }),
        resources: [MCP_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async claims => {
        signedClaims = claims;
        return { status: 'signed', token: 'signed-mcp-cc-token' };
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
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.jti.length).toBe(64);
    expect(Date.parse(recorded[0]!.expiresAt)).toBe((exp + OIDC_JWT_CLOCK_SKEW_SECONDS + 5) * 1000);
  });

  it('refuses gateway inference when the trust policy only opts into an MCP scope', async () => {
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy({ extraClaims: { scope: KILO_MCP_CATALOG_READ_SCOPE } })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({ scope: 'kilo-gateway:inference' }),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });
  });

  it('refuses gateway inference when the MCP-only policy pin matches the assertion scope', async () => {
    let signCalls = 0;
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy({ extraClaims: { scope: KILO_MCP_CATALOG_READ_SCOPE } })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({ scope: KILO_MCP_CATALOG_READ_SCOPE }),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => {
        signCalls++;
        return { status: 'signed', token: 'never' };
      },
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });
    expect(signCalls).toBe(0);
  });

  it('includes the trust-policy sid on gateway inference tokens', async () => {
    let signedClaims: Record<string, unknown> | undefined;
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion(),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async claims => {
        signedClaims = claims;
        return { status: 'signed', token: 'signed-gateway-token' };
      },
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({
      ok: true,
      accessToken: 'signed-gateway-token',
      scope: 'kilo-gateway:inference',
      policyId: 'pol-cc-1',
    });
    expect(signedClaims).toMatchObject({
      sub: BOT,
      org: ORG_ID,
      aud: 'kilo-gateway',
      scope: 'kilo-gateway:inference',
      sid: 'pol-cc-1',
    });
  });

  it('returns 503 when subject authority is fenced and 401 when revoked, consuming no replay marker', async () => {
    const policies = [policy()];
    const fencedProofs = new Set<string>();
    const fenced = await exchangeClientCredentialsAssertion({
      store: fakeStore(policies, fencedProofs, { authorityFenced: true }).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion(),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(fenced).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
    });
    expect(fencedProofs.size).toBe(0);

    const revokedProofs = new Set<string>();
    const revoked = await exchangeClientCredentialsAssertion({
      store: fakeStore(policies, revokedProofs, { subjectRevoked: true }).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion(),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(revoked).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });
    expect(revokedProofs.size).toBe(0);
  });

  it('propagates a versioned membership answer through the handler and fences newer subject operations', async () => {
    const signs: unknown[] = [];
    const depsFor = (authorityVersion: number) =>
      ({
        config: { endpoints: { issuer: UTS_ISSUER }, environment: 'production' },
        sign: async (_grantId: string, claims: unknown[]) => {
          signs.push(...claims);
          return { status: 'signed', tokens: ['minted-token'] };
        },
        ports: {
          orgs: async () => ({
            outcome: 'ok',
            organizations: [{ id: ORG_ID }],
            authority_version: authorityVersion,
          }),
        },
      }) as never;
    const realFetch = globalThis.fetch;
    globalThis.fetch = jwksFetch();
    try {
      const fencedProofs = new Set<string>();
      const fenced = await handleClientCredentialsGrant(
        new Request(`${UTS_ISSUER}/token`, { method: 'POST' }),
        paramsOf(
          new URLSearchParams([
            ['client_assertion_type', UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER],
            ['client_assertion', await clientAssertion()],
          ])
        ),
        depsFor(42),
        async work =>
          work(fakeStore([policy()], fencedProofs, { latestSubjectOperationVersion: 43 }).store)
      );
      expect(fenced.status).toBe(503);
      expect(await fenced.json()).toMatchObject({ error: 'temporarily_unavailable' });
      expect(signs).toEqual([]);
      expect(fencedProofs.size).toBe(0);

      const matchingProofs = new Set<string>();
      const matching = await handleClientCredentialsGrant(
        new Request(`${UTS_ISSUER}/token`, { method: 'POST' }),
        paramsOf(
          new URLSearchParams([
            ['client_assertion_type', UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER],
            ['client_assertion', await clientAssertion()],
          ])
        ),
        depsFor(43),
        async work =>
          work(fakeStore([policy()], matchingProofs, { latestSubjectOperationVersion: 43 }).store)
      );
      expect(matching.status).toBe(200);
      expect(signs).toHaveLength(1);
      expect(matchingProofs.size).toBe(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('refuses MCP scopes on existing inference-only trust policies without explicit opt-in', async () => {
    const result = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy({ extraClaims: {} })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({ scope: KILO_MCP_CATALOG_INVOKE_SCOPE }),
        scope: KILO_MCP_CATALOG_INVOKE_SCOPE,
        resources: [MCP_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(result).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });
  });

  it('handles short (4-char) and long (200-char) jtis cleanly by storing a 64-char SHA-256 hex digest', async () => {
    const { store, recorded } = fakeStore([policy()]);
    for (const jti of ['abcd', 'x'.repeat(200)]) {
      const res = await exchangeClientCredentialsAssertion({
        store,
        utsIssuer: UTS_ISSUER,
        environment: 'production',
        request: {
          clientId: BOT,
          clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
          clientAssertion: await clientAssertion({ jti }),
          resources: [GATEWAY_RESOURCE],
        },
        isServiceAccountActive: async () => 'active',
        signInferenceToken: async () => ({ status: 'signed', token: 'ok-token' }),
        fetchImpl: jwksFetch(),
      });
      expect(res.ok).toBe(true);
    }
    expect(recorded).toHaveLength(2);
    expect(recorded.every(r => r.jti.length === 64)).toBe(true);
  });

  it('enforces sub === client_id, blocks jti replay, returns uniform 401 on missing policy, and blocks RFC 8693 reuse', async () => {
    // RFC 7523 §3: sub must equal client_id
    const mismatchSub = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy({ subjectPattern: '*' })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({ sub: BOT_2 }),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(mismatchSub).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });

    // Uniform 401 invalid_client when no policy matches (never leaks 400 vs 401 oracle)
    const noPolicy = await exchangeClientCredentialsAssertion({
      store: fakeStore([]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion(),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(noPolicy).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });

    const proofs = new Set<string>();
    const jwt = await clientAssertion({ jti: 'shared-assertion-jti', sub: BOT });
    const first = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()], proofs).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: jwt,
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'first-token' }),
      fetchImpl: jwksFetch(),
    });
    expect(first.ok).toBe(true);

    const replay = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()], proofs).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: jwt,
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'second-token' }),
      fetchImpl: jwksFetch(),
    });
    expect(replay).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });

    // Same assertion presented to RFC 8693 workload exchange must be refused by typ check.
    const rfc8693 = await exchangeWorkloadOidcToken({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        subjectToken: jwt,
        subjectTokenType: UTS_JWT_TOKEN_TYPE_URN,
        serviceAccountId: BOT,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(rfc8693).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
  });

  it.each([BOT, 'http://idp.acme.example.com'])(
    'names the unsupported self-issued profile for a non-HTTPS iss %s before any store access',
    async iss => {
      const result = await exchangeClientCredentialsAssertion({
        withStore: async () => {
          throw new Error('unexpected store access');
        },
        utsIssuer: UTS_ISSUER,
        environment: 'production',
        request: {
          clientId: BOT,
          clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
          clientAssertion: await clientAssertion({ iss }),
          resources: [],
        },
        isServiceAccountActive: async () => 'active',
        signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      });
      expect(result).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });
      expect(result).toHaveProperty(
        'description',
        expect.stringContaining('self-issued client assertions are not supported')
      );
    }
  );

  it('answers 503 with Retry-After while the signer is unavailable, 500 when it is misconfigured, and audits neither as issued', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = jwksFetch();
    try {
      const grant = async (outcome: { status: string }) => {
        const fake = fakeStore([policy()]);
        const response = await handleClientCredentialsGrant(
          new Request(`${UTS_ISSUER}/token`, { method: 'POST' }),
          paramsOf(
            new URLSearchParams([
              ['client_assertion_type', UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER],
              ['client_assertion', await clientAssertion()],
            ])
          ),
          {
            config: { endpoints: { issuer: UTS_ISSUER }, environment: 'production' },
            sign: async () => outcome,
            ports: { orgs: async () => ({ outcome: 'ok', organizations: [{ id: ORG_ID }] }) },
          } as never,
          async work => work(fake.store)
        );
        return { response, ...fake };
      };

      const unavailable = await grant({ status: 'unavailable' });
      expect(unavailable.response.status).toBe(503);
      expect(unavailable.response.headers.get('Retry-After')).toBe('2');
      expect(await unavailable.response.json()).toEqual({
        error: 'temporarily_unavailable',
        error_description: expect.stringContaining('generate a new one before retrying'),
      });
      expect(unavailable.proofs.size).toBe(1);
      expect(unavailable.auditTypes).toEqual([]);

      const misconfigured = await grant({ status: 'misconfigured' });
      expect(misconfigured.response.status).toBe(500);
      expect(misconfigured.response.headers.get('Retry-After')).toBeNull();
      expect(await misconfigured.response.json()).toMatchObject({ error: 'server_error' });
      expect(misconfigured.auditTypes).toEqual([]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('audits an accepted assertion as issued and its replay as denied', async () => {
    const { store, auditTypes, auditEvents } = fakeStore([policy()]);
    const assertion = await clientAssertion();
    const exchange = () =>
      exchangeClientCredentialsAssertion({
        store,
        utsIssuer: UTS_ISSUER,
        environment: 'production',
        request: {
          clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
          clientAssertion: assertion,
          resources: [],
        },
        isServiceAccountActive: async () => 'active',
        signInferenceToken: async () => ({ status: 'signed', token: 'ok-token' }),
        fetchImpl: jwksFetch(),
      });
    expect((await exchange()).ok).toBe(true);
    expect((await exchange()).ok).toBe(false);
    expect(auditTypes).toEqual(['ai.kilo.uts.token.issued', 'ai.kilo.uts.token.denied']);
    expect(auditEvents.map(event => [event.type, event.data.attributes['grantType']])).toEqual([
      ['ai.kilo.uts.token.issued', 'client_credentials'],
      ['ai.kilo.uts.token.denied', 'client_credentials'],
    ]);
  });

  it('rejects RFC 10070 violations: wrong typ or token endpoint URL as aud', async () => {
    const wrongTyp = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({}, { typ: 'JWT' }),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(wrongTyp).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });

    const tokenUrlAud = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({ aud: `${UTS_ISSUER}/token` }),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(tokenUrlAud).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });

    const now = Math.floor(Date.now() / 1000);
    const futureIat = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({ iat: now + 600, exp: now + 900 }),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(futureIat).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });

    // Customer-defined extraClaims.scope on gateway target must remain strictly fail-closed:
    // tokens omitting scope or carrying a non-matching array scope must be rejected.
    const missingScopeOnGateway = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy({ extraClaims: { scope: 'ci:deploy' } })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion(),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(missingScopeOnGateway).toMatchObject({
      ok: false,
      status: 401,
      error: 'invalid_client',
    });

    const wrongArrayScopeOnGateway = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy({ extraClaims: { scope: 'ci:deploy' } })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({ scope: ['ci:read'] }),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(wrongArrayScopeOnGateway).toMatchObject({
      ok: false,
      status: 401,
      error: 'invalid_client',
    });
  });

  it('rejects future iat and out-of-range client assertion lifetimes with the expected description', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<{ claims: { iat: number; exp: number }; description: string }> = [
      {
        claims: { iat: now + 60, exp: now + 360 },
        description: 'client_assertion iat must not be in the future beyond clock skew',
      },
      {
        claims: { iat: now, exp: now },
        description: 'client_assertion lifetime must not exceed 300 seconds',
      },
      {
        claims: { iat: now, exp: now + 301 },
        description: 'client_assertion lifetime must not exceed 300 seconds',
      },
    ];
    for (const { claims, description } of cases) {
      const result = await exchangeClientCredentialsAssertion({
        store: fakeStore([policy()]).store,
        utsIssuer: UTS_ISSUER,
        environment: 'production',
        request: {
          clientId: BOT,
          clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
          clientAssertion: await clientAssertion(claims),
          resources: [GATEWAY_RESOURCE],
        },
        isServiceAccountActive: async () => 'active',
        signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
        fetchImpl: jwksFetch(),
      });
      expect(result).toMatchObject({
        ok: false,
        status: 401,
        error: 'invalid_client',
        description,
      });
    }
  });

  it('rejects ID-JAG typ and shared secrets (client_secret / Basic auth)', async () => {
    const idJagAttempt = await exchangeClientCredentialsAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        clientId: BOT,
        clientAssertionType: UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
        clientAssertion: await clientAssertion({}, { typ: UTS_ID_JAG_JWT_TYPE }),
        resources: [GATEWAY_RESOURCE],
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetch(),
    });
    expect(idJagAttempt).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });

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
    expect(withSecret.headers.get('WWW-Authenticate')).toBe('Bearer realm="uts"');
    expect(withSecret.headers.get('Cache-Control')).toBe('no-store');
    expect(withSecret.headers.get('Pragma')).toBe('no-cache');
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
    expect(withBasic.headers.get('WWW-Authenticate')).toBe('Basic realm="uts"');
    expect(await withBasic.json()).toMatchObject({ error: 'invalid_client' });
  });

  it('includes a Bearer challenge on 401 assertion verification failures', async () => {
    const deps = {
      config: { environment: 'production', endpoints: { issuer: UTS_ISSUER } },
    } as never;
    let storeCalls = 0;
    const response = await handleClientCredentialsGrant(
      new Request(`${UTS_ISSUER}/token`, { method: 'POST' }),
      paramsOf(
        new URLSearchParams([
          ['client_assertion_type', UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER],
          ['client_assertion', 'not-a-jwt'],
        ])
      ),
      deps,
      async () => {
        storeCalls++;
        throw new Error('unexpected store access');
      }
    );
    expect(storeCalls).toBe(0);
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'invalid_client' });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Pragma')).toBe('no-cache');
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer realm="uts"');
  });

  it.each([
    ['missing client_assertion_type', [['client_assertion', 'not-a-jwt']]],
    ['missing client_assertion', [['client_assertion_type', UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER]]],
    [
      'a repeated scope',
      [
        ['client_assertion_type', UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER],
        ['client_assertion', 'not-a-jwt'],
        ['scope', 'kilo-gateway:inference'],
        ['scope', 'kilo-gateway:inference'],
      ],
    ],
  ])('refuses %s before any store access', async (_name, form) => {
    const deps = {
      config: { environment: 'production', endpoints: { issuer: UTS_ISSUER } },
    } as never;
    let storeCalls = 0;
    const response = await handleClientCredentialsGrant(
      new Request(`${UTS_ISSUER}/token`, { method: 'POST' }),
      paramsOf(new URLSearchParams(form)),
      deps,
      async () => {
        storeCalls++;
        throw new Error('unexpected store access');
      }
    );
    expect(response.status).toBe(400);
    expect(storeCalls).toBe(0);
  });

  it('holds no store connection across discovery, JWKS, membership status, or signing', async () => {
    const { store } = fakeStore([policy()]);
    const baseFetcher = jwksFetch();
    let active = 0;
    const activeDuringExternal: number[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      activeDuringExternal.push(active);
      return baseFetcher(input, init);
    }) as typeof fetch;
    let storePhases = 0;
    const withStore = async (work: (argument: never) => Promise<unknown>) => {
      storePhases++;
      active++;
      try {
        return await work(store);
      } finally {
        active--;
      }
    };
    const trackedDeps = {
      config: { environment: 'production', endpoints: { issuer: UTS_ISSUER } },
      sign: async () => {
        activeDuringExternal.push(active);
        return { status: 'signed' as const, tokens: ['minted-token'] };
      },
      ports: {
        orgs: async () => {
          activeDuringExternal.push(active);
          return { outcome: 'ok' as const, organizations: [{ id: ORG_ID }] };
        },
      },
    } as never;
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      const response = await handleClientCredentialsGrant(
        new Request(`${UTS_ISSUER}/token`, { method: 'POST' }),
        paramsOf(
          new URLSearchParams([
            ['client_assertion_type', UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER],
            ['client_assertion', await clientAssertion()],
          ])
        ),
        trackedDeps,
        withStore as never
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ access_token: 'minted-token' });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(storePhases).toBe(3);
    expect(activeDuringExternal.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...activeDuringExternal)).toBe(0);
  });
});

describe('Audited workload-oidc delegated broker exchange', () => {
  function fakeDelegationTx(options: {
    policyRows: Array<{ id: string; extraClaims: Record<string, string> }>;
    revokedRows?: Array<{ id: string }>;
    authorityFenced?: boolean;
  }) {
    const executedSql: string[] = [];
    const policyLockModes: string[] = [];
    let selectCall = 0;
    const store = {
      transaction: async <T>(work: (tx: unknown) => Promise<T>): Promise<T> =>
        work({
          execute: async (query: unknown) => {
            const collect = (node: unknown, depth = 0): string[] => {
              if (depth > 8 || node === null || node === undefined) return [];
              if (typeof node === 'string' || typeof node === 'number') return [String(node)];
              if (Array.isArray(node)) return node.flatMap(item => collect(item, depth + 1));
              if (typeof node === 'object') {
                const obj = node as Record<string, unknown>;
                const nameSymbol = Object.getOwnPropertySymbols(obj).find(
                  symbol => symbol.description === 'drizzle:Name'
                );
                if (nameSymbol) {
                  return [String((obj as Record<PropertyKey, unknown>)[nameSymbol])];
                }
                const out: string[] = [];
                if ('queryChunks' in obj) out.push(...collect(obj['queryChunks'], depth + 1));
                if ('value' in obj) out.push(...collect(obj['value'], depth + 1));
                return out;
              }
              return [];
            };
            const text = collect(query).join(' ');
            executedSql.push(text);
            if (text.includes('authority_fenced')) {
              return { rows: [{ authority_fenced: options.authorityFenced === true }] };
            }
            if (text.includes('subject_cutoff')) {
              return { rows: [{ revoked: (options.revokedRows?.length ?? 0) > 0 }] };
            }
            return { rows: [] };
          },
          select: () => ({
            from: () => ({
              where: () => {
                selectCall += 1;
                if (selectCall === 1) {
                  return {
                    for: async (mode: string) => {
                      policyLockModes.push(mode);
                      return options.policyRows;
                    },
                  };
                }
                return { limit: async () => options.revokedRows ?? [] };
              },
            }),
          }),
          insert: () => ({
            values: async (row: unknown) => {
              executedSql.push(JSON.stringify(row));
            },
          }),
        }),
    };
    return { store: store as never, executedSql, policyLockModes };
  }

  const baseInput = {
    environment: 'production',
    policyId: 'pol-cc-1',
    orgId: ORG_ID,
    botUserId: BOT,
    clientId: WORKLOAD_OIDC_CLIENT_ID,
    subjectScope: KILO_MCP_CATALOG_READ_SCOPE,
    subjectIssuedAt: new Date(),
    subjectTokenId: 'tok-1',
    subjectKid: 'kid-1',
    scope: KILO_API_MCP_READ_SCOPE,
    actor: 'kilo-mcp',
    lifetimeSeconds: 180,
    serviceAccountActive: true,
  };

  it('issues a delegated token and audits token.exchanged when policy opted in and not revoked', async () => {
    const { store, executedSql, policyLockModes } = fakeDelegationTx({
      policyRows: [{ id: 'pol-cc-1', extraClaims: { scope: KILO_MCP_CATALOG_READ_SCOPE } }],
    });
    const res = await exchangeWorkloadOidcDelegated(store, { ...baseInput, authorityVersion: 12 });
    expect(res.outcome).toBe('issued');
    expect(executedSql.some(s => s.includes('ai.kilo.uts.token.exchanged'))).toBe(true);
    const fenceSql = executedSql.find(s => s.includes('authority_fenced'));
    expect(fenceSql).toContain('authority_holds');
    expect(fenceSql).toContain('subject_operations');
    expect(fenceSql).toContain('12');
    expect(policyLockModes).toEqual(['share']);
    const revocationSql = executedSql.find(s => s.includes('subject_cutoff'));
    expect(revocationSql).toContain('uts.revocations');
    expect(revocationSql).toContain('uts.accounts AS subject_cutoff');
    expect(revocationSql).toContain('subject_cutoff.revoked_before >=');
  });

  it('fences a prepared authority hold or newer subject operation', async () => {
    const fenced = fakeDelegationTx({
      policyRows: [{ id: 'pol-cc-1', extraClaims: { scope: KILO_MCP_CATALOG_READ_SCOPE } }],
      authorityFenced: true,
    });
    await expect(
      exchangeWorkloadOidcDelegated(fenced.store, { ...baseInput, authorityVersion: 12 })
    ).rejects.toMatchObject({ failure: 'retryable' });
    expect(fenced.executedSql.some(s => s.includes('token.exchanged'))).toBe(false);

    const held = fakeDelegationTx({
      policyRows: [{ id: 'pol-cc-1', extraClaims: { scope: KILO_MCP_CATALOG_READ_SCOPE } }],
      authorityFenced: true,
    });
    await expect(exchangeWorkloadOidcDelegated(held.store, baseInput)).rejects.toMatchObject({
      failure: 'retryable',
    });
    const holdSql = held.executedSql.find(s => s.includes('authority_fenced'));
    expect(holdSql).toContain('authority_holds');
    expect(holdSql).not.toContain('subject_operations');
  });

  it('refuses and audits exchange_refused when policy is revoked, subject/kid is revoked, or service account is inactive', async () => {
    const revokedPolicy = fakeDelegationTx({ policyRows: [] });
    expect(await exchangeWorkloadOidcDelegated(revokedPolicy.store, baseInput)).toEqual({
      outcome: 'invalid_grant',
    });
    expect(
      revokedPolicy.executedSql.some(s => s.includes('ai.kilo.uts.token.exchange_refused'))
    ).toBe(true);

    const revokedSubject = fakeDelegationTx({
      policyRows: [{ id: 'pol-cc-1', extraClaims: { scope: KILO_MCP_CATALOG_READ_SCOPE } }],
      revokedRows: [{ id: 'rev-1' }],
    });
    expect(await exchangeWorkloadOidcDelegated(revokedSubject.store, baseInput)).toEqual({
      outcome: 'invalid_grant',
    });

    const inactiveBot = fakeDelegationTx({
      policyRows: [{ id: 'pol-cc-1', extraClaims: { scope: KILO_MCP_CATALOG_READ_SCOPE } }],
    });
    expect(
      await exchangeWorkloadOidcDelegated(inactiveBot.store, {
        ...baseInput,
        serviceAccountActive: false,
      })
    ).toEqual({ outcome: 'invalid_grant' });

    const notOptedIn = fakeDelegationTx({
      policyRows: [{ id: 'pol-cc-1', extraClaims: {} }],
    });
    expect(await exchangeWorkloadOidcDelegated(notOptedIn.store, baseInput)).toEqual({
      outcome: 'invalid_scope',
    });
  });
});
