import {
  UTS_ACCOUNT_AUDIENCE,
  UTS_DPOP_ALGORITHMS,
  UTS_JWT_TOKEN_TYPE_URN,
  resourceOfAudience,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DpopCheck } from '../../src/oauth/dpop';
import { authorizationServerMetadata } from '../../src/metadata/authorization-server';
import { paramsOf } from '../../src/oauth/params';
import { exchangeWorkloadOidcToken } from '../../src/oidc-exchange/endpoint';
import { handleIdJagGrant } from '../../src/oidc-exchange/http-handler';
import { exchangeIdJagAssertion } from '../../src/oidc-exchange/id-jag';
import { clearOidcJwksCache, type JwkKey } from '../../src/oidc-exchange/ssrf-jwks';
import { clearOidcPolicyTouchCache } from '../../src/oidc-exchange/store';
import {
  ASSERTION_REPLAY_CLOCK_MARGIN_SECONDS,
  OIDC_JWT_CLOCK_SKEW_SECONDS,
} from '../../src/oidc-exchange/verify-jwt';

const UTS_ISSUER = 'https://uts.kiloapps.io';
const IDP_ISSUER = 'https://idp.acme.example.com';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BOT = 'bot-sa-22222222-2222-4222-8222-222222222222';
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
publicJwk.kid = 'idp-1';
publicJwk.use = 'sig';

/** The client's DPoP key: the ID-JAG's `cnf.jkt` is its RFC 7638 thumbprint. */
const dpopKeys = await generateKeyPair('ES256', { extractable: true });
const { kty, crv, x, y } = await exportJWK(dpopKeys.publicKey);
const dpopJwk = { kty, crv, x, y };
const DPOP_JKT = await calculateJwkThumbprint(dpopJwk, 'sha256');
const VALID_DPOP: DpopCheck = {
  status: 'valid',
  proof: { jkt: Buffer.from(DPOP_JKT, 'base64url'), jti: 'dpop-proof-jti-0001', iat: 0 },
};

async function dpopProof(htu = `${UTS_ISSUER}/token`): Promise<string> {
  return await new SignJWT({
    jti: crypto.randomUUID(),
    htm: 'POST',
    htu,
    iat: Math.floor(Date.now() / 1000),
  })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk: dpopJwk })
    .sign(dpopKeys.privateKey);
}

async function idJag(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {}
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const protectedHeader = { alg: 'ES256', kid: 'idp-1', typ: 'oauth-id-jag+jwt', ...header };
  const payload = {
    iss: IDP_ISSUER,
    sub: '00u-alice',
    aud: UTS_ISSUER,
    client_id: BOT,
    cnf: { jkt: DPOP_JKT },
    resource: GATEWAY_RESOURCE,
    scope: 'kilo-gateway:inference',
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
    id: 'pol-idjag',
    orgId: ORG_ID,
    botUserId: BOT,
    name: 'acme okta',
    issuer: IDP_ISSUER,
    audience: null,
    subjectPattern: '00u-*',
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

/**
 * The identity store as the grant sees it: the trust-policy select and the combined CTE that
 * checks liveness, touches `last_used_at`, and consumes replay markers in `dpop_proofs`.
 */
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
  const reads = { selects: 0 };
  const recorded: Array<{ jkt: string; jti: string; expiresAt: string }> = [];
  const auditEvents: Array<{ type: string; data: { attributes: Record<string, unknown> } }> = [];
  const db = {
    select: () => ({
      from: () => ({
        where: async () => {
          reads.selects++;
          return rows;
        },
      }),
    }),
    execute: async (query: unknown) => {
      const { text, params } = queryParts(query);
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
      let dpopConsumed = true;
      let assertionConsumed = true;
      const uint8Indices: number[] = [];
      for (let i = 0; i < params.length; i++) {
        if (params[i] instanceof Uint8Array) uint8Indices.push(i);
      }
      let pairCursor = 0;
      if (text.includes('from dpop_consumed') && pairCursor < uint8Indices.length) {
        const idx = uint8Indices[pairCursor++];
        const key = `${base64Url(params[idx] as Uint8Array)}:${String(params[idx + 1])}`;
        if (proofs.has(key)) {
          dpopConsumed = false;
        } else {
          proofs.add(key);
        }
      }
      if (text.includes('from assertion_consumed') && pairCursor < uint8Indices.length) {
        const idx = uint8Indices[pairCursor++];
        if (!dpopConsumed) {
          assertionConsumed = false;
        } else {
          const jkt = base64Url(params[idx] as Uint8Array);
          const jti = String(params[idx + 1]);
          const expiresAt = params[idx + 2] as string;
          const key = `${jkt}:${jti}`;
          if (proofs.has(key)) {
            assertionConsumed = false;
          } else {
            proofs.add(key);
            recorded.push({ jkt, jti, expiresAt });
          }
        }
      }
      return {
        rows: [
          { active: true, dpop_consumed: dpopConsumed, assertion_consumed: assertionConsumed },
        ],
      };
    },
  };
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => work(db),
    transaction: async (work: (db: unknown) => Promise<unknown>) => work(db),
  } as never;
  return { store, reads, recorded, auditEvents };
}

function jwksFetcher() {
  const calls = { count: 0 };
  const fetcher = (async (url: string) => {
    calls.count++;
    return url.endsWith('/.well-known/openid-configuration')
      ? Response.json({ issuer: IDP_ISSUER, jwks_uri: `${IDP_ISSUER}/jwks` })
      : new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
  }) as typeof fetch;
  return { fetcher, calls };
}

async function exchange(
  assertion: string,
  options: {
    rows?: unknown[];
    clientId?: string;
    scope?: string;
    resources?: string[];
    dpop?: DpopCheck;
    proofs?: Set<string>;
  } = {}
) {
  const { store, reads, auditEvents } = fakeStore(options.rows ?? [policy()], options.proofs);
  const { fetcher, calls } = jwksFetcher();
  const minted: unknown[] = [];
  const result = await exchangeIdJagAssertion({
    store,
    utsIssuer: UTS_ISSUER,
    environment: 'production',
    request: {
      assertion,
      clientId: options.clientId ?? BOT,
      ...(options.scope === undefined ? {} : { scope: options.scope }),
      resources: options.resources ?? [],
      dpop: options.dpop ?? VALID_DPOP,
    },
    isServiceAccountActive: async () => 'active',
    signInferenceToken: async claims => {
      minted.push(claims);
      return { status: 'signed', token: 'minted-token' };
    },
    fetchImpl: fetcher,
  });
  return { result, minted, jwksFetches: calls.count, selects: reads.selects, auditEvents };
}

beforeEach(() => {
  clearOidcJwksCache();
  clearOidcPolicyTouchCache();
});

describe('ID-JAG JWT bearer grant', () => {
  it('mints the trusted service account inference token for a valid ID-JAG', async () => {
    const { result, minted } = await exchange(await idJag());
    expect(result).toEqual({
      ok: true,
      accessToken: 'minted-token',
      expiresIn: 300,
      scope: 'kilo-gateway:inference',
      orgId: ORG_ID,
      botUserId: BOT,
      policyId: 'pol-idjag',
    });
    expect(minted).toEqual([
      {
        jti: expect.any(String),
        sub: BOT,
        org: ORG_ID,
        aud: 'kilo-gateway',
        scope: 'kilo-gateway:inference',
        expiresInSeconds: 300,
        sid: 'pol-idjag',
      },
    ]);
  });

  it('refuses gateway inference when the trust policy only opts into an MCP scope', async () => {
    const assertion = await idJag({
      resource: GATEWAY_RESOURCE,
      scope: 'kilo-gateway:inference',
    });
    const result = await exchangeIdJagAssertion({
      store: fakeStore([policy({ extraClaims: { scope: 'kilo-mcp:catalog.read' } })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        assertion,
        clientId: BOT,
        resources: [GATEWAY_RESOURCE],
        dpop: VALID_DPOP,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetcher().fetcher,
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
  });

  it('refuses a workload OIDC exchange whose token scope matches an MCP-only policy pin but targets the gateway', async () => {
    let signCalls = 0;
    const token = await idJag({ scope: 'kilo-mcp:catalog.read' }, { typ: 'JWT' });
    const result = await exchangeWorkloadOidcToken({
      store: fakeStore([policy({ extraClaims: { scope: 'kilo-mcp:catalog.read' } })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        subjectToken: token,
        subjectTokenType: UTS_JWT_TOKEN_TYPE_URN,
        serviceAccountId: BOT,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => {
        signCalls++;
        return { status: 'signed', token: 'never' };
      },
      fetchImpl: jwksFetcher().fetcher,
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(signCalls).toBe(0);
  });

  it('refuses an ID-JAG from an issuer no trust policy of the client names, without a JWKS fetch', async () => {
    const { result, minted, jwksFetches } = await exchange(
      await idJag({ iss: 'https://evil.example.com' })
    );
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(minted).toEqual([]);
    expect(jwksFetches).toBe(0);
  });

  it('refuses a policy pinned to another audience, and a policy whose subject pattern does not match', async () => {
    const assertion = await idJag();
    const otherAudience = await exchange(assertion, {
      rows: [policy({ audience: 'https://other.example.com' })],
    });
    expect(otherAudience.result).toMatchObject({ ok: false, error: 'invalid_grant' });
    expect(otherAudience.jwksFetches).toBe(0);

    const otherSubject = await exchange(assertion, {
      rows: [policy({ subjectPattern: '00u-bob' })],
    });
    expect(otherSubject.result).toMatchObject({ ok: false, error: 'invalid_grant' });
    expect(otherSubject.minted).toEqual([]);
  });

  it.each([
    ['a plain JWT typ', { typ: 'JWT' }],
    ['no typ', { typ: undefined }],
    ['an access token typ', { typ: 'at+jwt' }],
  ])('refuses %s before any store read', async (_name, header) => {
    const { result, selects, jwksFetches } = await exchange(await idJag({}, header));
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(selects).toBe(0);
    expect(jwksFetches).toBe(0);
  });

  it.each([
    ['another audience', { aud: 'https://other.example.com' }],
    ['an extra audience', { aud: [UTS_ISSUER, 'https://other.example.com'] }],
    ['an expired assertion', { iat: 1_700_000_000, exp: 1_700_000_300 }],
    ['no iat', { iat: undefined }],
    ['no jti', { jti: undefined }],
    ['another client_id', { client_id: 'bot-sa-33333333-3333-4333-8333-333333333333' }],
    ['no resource', { resource: undefined }],
    ['an empty resource list', { resource: [] }],
    [
      'a resource other than the AI gateway',
      { resource: resourceOfAudience(UTS_ACCOUNT_AUDIENCE) },
    ],
    [
      'a resource list naming another service',
      { resource: [GATEWAY_RESOURCE, resourceOfAudience(UTS_ACCOUNT_AUDIENCE)] },
    ],
    ['a scope without gateway inference', { scope: 'openid' }],
    ['a numeric scope', { scope: 42 }],
    ['an object scope', { scope: { value: 'kilo-gateway:inference' } }],
    ['a scope list with a non-string', { scope: ['kilo-gateway:inference', 42] }],
  ])('refuses an ID-JAG with %s', async (_name, claims) => {
    const { result, minted } = await exchange(await idJag(claims));
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(minted).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['a whitespace-delimited scope', '  openid\tkilo-gateway:inference   '],
    ['an array scope', ['openid', 'kilo-gateway:inference']],
  ])('accepts an ID-JAG with %s', async (_name, scope) => {
    const { result } = await exchange(await idJag({ scope }));
    expect(result).toMatchObject({ ok: true, accessToken: 'minted-token' });
  });

  it('records the DPoP proof and refuses its replay with invalid_dpop_proof', async () => {
    const proofs = new Set<string>();
    const first = await exchange(await idJag(), { proofs });
    expect(first.result).toMatchObject({ ok: true });
    expect(proofs.size).toBe(2);
    expect([...proofs]).toContain(`${DPOP_JKT}:dpop-proof-jti-0001`);

    const replay = await exchange(await idJag(), { proofs });
    expect(replay.result).toMatchObject({ ok: false, status: 400, error: 'invalid_dpop_proof' });
    expect(replay.minted).toEqual([]);
  });

  it('retains the replay marker past exp by the shared assertion replay margin', async () => {
    const now = Math.floor(Date.now() / 1000);
    const exp = now + 300;
    const { store, recorded } = fakeStore([policy()]);
    const { fetcher } = jwksFetcher();
    const result = await exchangeIdJagAssertion({
      store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        assertion: await idJag({ iat: now, exp }),
        clientId: BOT,
        resources: [GATEWAY_RESOURCE],
        dpop: VALID_DPOP,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-token' }),
      fetchImpl: fetcher,
    });
    expect(result).toMatchObject({ ok: true });
    expect(recorded).toHaveLength(1);
    expect(Date.parse(recorded[0]!.expiresAt)).toBe(
      (Math.ceil(exp) + ASSERTION_REPLAY_CLOCK_MARGIN_SECONDS) * 1000
    );
  });

  it('refuses an ID-JAG outside the shared clock skew bound even within the old 60 s window', async () => {
    const now = Math.floor(Date.now() / 1000);
    const iat = now + 50;
    const exp = iat + 3600;
    const { result, minted } = await exchange(await idJag({ iat, exp }));
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(minted).toEqual([]);
    expect(exp).toBeGreaterThan(now + 3600 + OIDC_JWT_CLOCK_SKEW_SECONDS);
    expect(exp).toBeLessThan(now + 3600 + 60);
  });

  it('refuses a future-dated iat beyond clock skew and accepts the exact skew boundary', async () => {
    const now = 1_700_000_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now * 1000);
    try {
      const boundaryIat = now + OIDC_JWT_CLOCK_SKEW_SECONDS;
      const accepted = await exchange(await idJag({ iat: boundaryIat, exp: boundaryIat + 300 }));
      expect(accepted.result).toMatchObject({ ok: true, accessToken: 'minted-token' });

      const futureIat = now + OIDC_JWT_CLOCK_SKEW_SECONDS + 1;
      const refused = await exchange(await idJag({ iat: futureIat, exp: futureIat + 300 }));
      expect(refused.result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
      expect(refused.minted).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('audits a valid ID-JAG as issued and its replay as denied with grantType jwt_bearer', async () => {
    const { store, auditEvents } = fakeStore([policy()]);
    const assertion = await idJag();
    const exchangeIdJag = () =>
      exchangeIdJagAssertion({
        store,
        utsIssuer: UTS_ISSUER,
        environment: 'production',
        request: {
          assertion,
          clientId: BOT,
          resources: [],
          dpop: VALID_DPOP,
        },
        isServiceAccountActive: async () => 'active',
        signInferenceToken: async () => ({ status: 'signed', token: 'minted-token' }),
        fetchImpl: jwksFetcher().fetcher,
      });
    expect((await exchangeIdJag()).ok).toBe(true);
    expect((await exchangeIdJag()).ok).toBe(false);
    expect(auditEvents.map(event => [event.type, event.data.attributes['grantType']])).toEqual([
      ['ai.kilo.uts.token.issued', 'jwt_bearer'],
      ['ai.kilo.uts.token.denied', 'jwt_bearer'],
    ]);
  });

  it('accepts a resource parameter the ID-JAG names', async () => {
    const { result } = await exchange(await idJag(), { resources: [GATEWAY_RESOURCE] });
    expect(result).toMatchObject({ ok: true, accessToken: 'minted-token' });
  });

  it('refuses a resource parameter the ID-JAG does not name with invalid_target', async () => {
    const { result, selects, minted } = await exchange(await idJag(), {
      resources: ['https://ai-gateway.kilo.ai'],
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_target' });
    expect(selects).toBe(0);
    expect(minted).toEqual([]);
  });

  it('accepts the array form of resource', async () => {
    const { result } = await exchange(await idJag({ resource: [GATEWAY_RESOURCE] }));
    expect(result).toMatchObject({ ok: true, accessToken: 'minted-token' });
  });

  it('refuses an ID-JAG without cnf as an unauthenticated client before any store read', async () => {
    const { result, selects, jwksFetches } = await exchange(await idJag({ cnf: undefined }));
    expect(result).toMatchObject({ ok: false, status: 401, error: 'invalid_client' });
    expect(selects).toBe(0);
    expect(jwksFetches).toBe(0);
  });

  it('refuses a cnf method other than jkt', async () => {
    const { result, selects } = await exchange(
      await idJag({ cnf: { 'x5t#S256': 'bwcK0esc3ACC3DB2Y5_lESsXE8o9ltc05O89jdN-dg2' } })
    );
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(selects).toBe(0);
  });

  it.each([
    ['a missing DPoP proof', { status: 'missing' }],
    ['an invalid DPoP proof', { status: 'invalid', reason: 'htu' }],
  ] satisfies [string, DpopCheck][])('refuses %s with invalid_dpop_proof', async (_name, dpop) => {
    const { result, selects, minted } = await exchange(await idJag(), { dpop });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_dpop_proof' });
    expect(selects).toBe(0);
    expect(minted).toEqual([]);
  });

  it('refuses a DPoP proof under a key other than cnf.jkt', async () => {
    const { result, selects } = await exchange(await idJag(), {
      dpop: {
        status: 'valid',
        proof: { jkt: new Uint8Array(32).fill(7), jti: 'dpop-proof-jti-0002', iat: 0 },
      },
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(selects).toBe(0);
  });

  it('refuses a tampered ID-JAG signature', async () => {
    const [header, , signature] = (await idJag()).split('.');
    const forged = `${header}.${json64({
      iss: IDP_ISSUER,
      sub: '00u-mallory',
      aud: UTS_ISSUER,
      client_id: BOT,
      cnf: { jkt: DPOP_JKT },
      resource: GATEWAY_RESOURCE,
      jti: 'forged',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    })}.${signature}`;
    const { result, minted } = await exchange(forged);
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(minted).toEqual([]);
  });

  it('refuses a client that is not a managed service account and a scope beyond gateway inference', async () => {
    const assertion = await idJag();
    expect((await exchange(assertion, { clientId: 'kilo-cli' })).result).toMatchObject({
      ok: false,
      error: 'invalid_grant',
    });
    expect((await exchange(assertion, { scope: 'uts:account' })).result).toMatchObject({
      ok: false,
      error: 'invalid_scope',
    });
  });
});

describe('ID-JAG token response', () => {
  const deps = {
    config: { endpoints: { issuer: UTS_ISSUER }, environment: 'production' },
    sign: async () => ({ status: 'signed', tokens: ['minted-token'] }),
    ports: {
      orgs: async () => ({ outcome: 'ok', organizations: [{ id: ORG_ID }] }),
    },
  } as never;

  it('answers an ID-JAG without cnf with 401 invalid_client and a DPoP challenge', async () => {
    const { store, reads } = fakeStore([policy()]);
    const response = await handleIdJagGrant(
      new Request(`${UTS_ISSUER}/token`, {
        method: 'POST',
        headers: { DPoP: await dpopProof() },
      }),
      paramsOf(
        new URLSearchParams([
          ['assertion', await idJag({ cnf: undefined })],
          ['client_id', BOT],
        ])
      ),
      deps,
      async work => work(store)
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: 'invalid_client',
      error_description: 'the ID-JAG carries no cnf claim and the client is not authenticated',
    });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Pragma')).toBe('no-cache');
    expect(response.headers.get('WWW-Authenticate')).toBe(
      `DPoP realm="uts", error="invalid_client", algs="${UTS_DPOP_ALGORITHMS.join(' ')}"`
    );
    expect(reads.selects).toBe(0);
  });

  it('refuses replaying the same ID-JAG jti even with a fresh DPoP proof, and enforces strict DPoP nonces', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = jwksFetcher().fetcher;
    try {
      const proofs = new Set<string>();
      const { store } = fakeStore([policy()], proofs);
      const sameAssertion = await idJag({ jti: 'id-jag-replay-jti-0001' });

      const first = await handleIdJagGrant(
        new Request(`${UTS_ISSUER}/token`, {
          method: 'POST',
          headers: { DPoP: await dpopProof() },
        }),
        paramsOf(
          new URLSearchParams([
            ['assertion', sameAssertion],
            ['client_id', BOT],
          ])
        ),
        deps,
        async work => work(store)
      );
      expect(first.status).toBe(200);

      // Replaying the exact same ID-JAG with a brand-new DPoP proof must fail with 400 invalid_grant.
      const replay = await handleIdJagGrant(
        new Request(`${UTS_ISSUER}/token`, {
          method: 'POST',
          headers: { DPoP: await dpopProof() },
        }),
        paramsOf(
          new URLSearchParams([
            ['assertion', sameAssertion],
            ['client_id', BOT],
          ])
        ),
        deps,
        async work => work(store)
      );
      expect(replay.status).toBe(400);
      expect(await replay.json()).toMatchObject({ error: 'invalid_grant' });

      // Strict DPoP nonce mode challenges a missing nonce with `use_dpop_nonce` + `DPoP-Nonce`.
      const nonceKey = await crypto.subtle.importKey(
        'raw',
        new Uint8Array(32).fill(7),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign']
      );
      const strictDeps = {
        ...(deps as Record<string, unknown>),
        dpopNonce: async () => ({ status: 'on', key: nonceKey, strict: true }),
      } as never;
      const challenge = await handleIdJagGrant(
        new Request(`${UTS_ISSUER}/token`, {
          method: 'POST',
          headers: { DPoP: await dpopProof() },
        }),
        paramsOf(
          new URLSearchParams([
            ['assertion', await idJag()],
            ['client_id', BOT],
          ])
        ),
        strictDeps,
        async work => work(store)
      );
      expect(challenge.status).toBe(400);
      expect(await challenge.json()).toMatchObject({ error: 'use_dpop_nonce' });
      expect(challenge.headers.get('DPoP-Nonce')).toMatch(/^\d+\.[A-Za-z0-9_-]{43}$/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('answers an access token without a refresh token or issued_token_type', async () => {
    const { store } = fakeStore([policy()]);
    const { fetcher } = jwksFetcher();
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      const response = await handleIdJagGrant(
        new Request(`${UTS_ISSUER}/token`, {
          method: 'POST',
          headers: { DPoP: await dpopProof() },
        }),
        paramsOf(
          new URLSearchParams([
            ['grant_type', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
            ['assertion', await idJag()],
            ['client_id', BOT],
          ])
        ),
        deps,
        async work => work(store)
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        access_token: 'minted-token',
        token_type: 'Bearer',
        expires_in: 300,
        scope: 'kilo-gateway:inference',
      });
    } finally {
      globalThis.fetch = realFetch;
    }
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
    const { fetcher } = jwksFetcher();
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      const fencedProofs = new Set<string>();
      const fencedResponse = await handleIdJagGrant(
        new Request(`${UTS_ISSUER}/token`, {
          method: 'POST',
          headers: { DPoP: await dpopProof() },
        }),
        paramsOf(
          new URLSearchParams([
            ['assertion', await idJag()],
            ['client_id', BOT],
          ])
        ),
        depsFor(42),
        async work =>
          work(fakeStore([policy()], fencedProofs, { latestSubjectOperationVersion: 43 }).store)
      );
      expect(fencedResponse.status).toBe(503);
      expect(await fencedResponse.json()).toMatchObject({ error: 'temporarily_unavailable' });
      expect(signs).toEqual([]);
      expect(fencedProofs.size).toBe(0);

      const matchingProofs = new Set<string>();
      const matchingResponse = await handleIdJagGrant(
        new Request(`${UTS_ISSUER}/token`, {
          method: 'POST',
          headers: { DPoP: await dpopProof() },
        }),
        paramsOf(
          new URLSearchParams([
            ['assertion', await idJag()],
            ['client_id', BOT],
          ])
        ),
        depsFor(43),
        async work =>
          work(fakeStore([policy()], matchingProofs, { latestSubjectOperationVersion: 43 }).store)
      );
      expect(matchingResponse.status).toBe(200);
      expect(signs).toHaveLength(1);
      expect(matchingProofs.size).toBe(2);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it.each([
    ['without a DPoP header', null],
    ['with a proof for another URL', 'https://evil.example.com/token'],
  ])(
    'answers invalid_dpop_proof with a DPoP challenge %s, before any trust-policy read',
    async (_name, htu) => {
      const { store, reads } = fakeStore([policy()]);
      const response = await handleIdJagGrant(
        new Request(`${UTS_ISSUER}/token`, {
          method: 'POST',
          headers: htu === null ? {} : { DPoP: await dpopProof(htu) },
        }),
        paramsOf(
          new URLSearchParams([
            ['assertion', await idJag()],
            ['client_id', BOT],
          ])
        ),
        deps,
        async work => work(store)
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_dpop_proof' });
      expect(response.headers.get('WWW-Authenticate')).toContain('invalid_dpop_proof');
      expect(reads.selects).toBe(0);
    }
  );

  it('refuses a resource parameter outside the AI gateway with invalid_target before any store access', async () => {
    let storeCalls = 0;
    const response = await handleIdJagGrant(
      new Request(`${UTS_ISSUER}/token`, {
        method: 'POST',
        headers: { DPoP: await dpopProof() },
      }),
      paramsOf(
        new URLSearchParams([
          ['assertion', await idJag()],
          ['client_id', BOT],
          ['resource', resourceOfAudience(UTS_ACCOUNT_AUDIENCE)],
        ])
      ),
      deps,
      async () => {
        storeCalls++;
        throw new Error('unexpected store access');
      }
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_target' });
    expect(storeCalls).toBe(0);
  });

  it.each([
    ['no assertion', [['client_id', BOT]]],
    ['no client_id', [['assertion', 'a.b.c']]],
    [
      'a repeated scope',
      [
        ['assertion', 'a.b.c'],
        ['client_id', BOT],
        ['scope', 'kilo-gateway:inference'],
        ['scope', 'kilo-gateway:inference'],
      ],
    ],
  ])('refuses %s with invalid_request before any store access', async (_name, form) => {
    let storeCalls = 0;
    const response = await handleIdJagGrant(
      new Request(`${UTS_ISSUER}/token`, { method: 'POST' }),
      paramsOf(new URLSearchParams(form)),
      deps,
      async () => {
        storeCalls++;
        throw new Error('unexpected store access');
      }
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    expect(storeCalls).toBe(0);
  });

  it('holds no store connection across discovery, JWKS, membership status, or signing', async () => {
    const { store } = fakeStore([policy()]);
    const { fetcher: baseFetcher } = jwksFetcher();
    let active = 0;
    const activeDuringExternal: number[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      activeDuringExternal.push(active);
      return baseFetcher(input);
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
      config: { endpoints: { issuer: UTS_ISSUER }, environment: 'production' },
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
      const response = await handleIdJagGrant(
        new Request(`${UTS_ISSUER}/token`, {
          method: 'POST',
          headers: { DPoP: await dpopProof() },
        }),
        paramsOf(
          new URLSearchParams([
            ['assertion', await idJag()],
            ['client_id', BOT],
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

describe('RFC 8414 discovery of the ID-JAG grant', () => {
  const metadataWith = (workloadOidc: unknown, webClientReady = false) =>
    authorizationServerMetadata(
      {
        endpoints: { issuer: UTS_ISSUER, jwksUri: `${UTS_ISSUER}/.well-known/jwks.json` },
      } as never,
      { kind: 'ready', deps: { scopes: () => null, workloadOidc } as never },
      { webClientReady, deviceServed: false, parServed: false }
    );

  it('mints a kilo-mcp token with policy sid only when both policy and ID-JAG explicitly authorize the MCP scope (SEP-990)', async () => {
    let signedClaims: Record<string, unknown> | undefined;
    const mcpResource = 'https://mcp.kiloapps.io/mcp';
    const result = await exchangeIdJagAssertion({
      store: fakeStore([policy({ extraClaims: { scope: 'kilo-mcp:catalog.read' } })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        assertion: await idJag({
          resource: mcpResource,
          scope: 'kilo-mcp:catalog.read',
        }),
        clientId: BOT,
        scope: 'kilo-mcp:catalog.read',
        resources: [mcpResource],
        dpop: VALID_DPOP,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async claims => {
        signedClaims = claims;
        return { status: 'signed', token: 'signed-mcp-idjag-token' };
      },
      fetchImpl: jwksFetcher().fetcher,
    });
    expect(result).toMatchObject({
      ok: true,
      accessToken: 'signed-mcp-idjag-token',
      scope: 'kilo-mcp:catalog.read',
      policyId: 'pol-idjag',
    });
    expect(signedClaims).toMatchObject({
      sub: BOT,
      org: ORG_ID,
      aud: 'kilo-mcp',
      scope: 'kilo-mcp:catalog.read',
      sid: 'pol-idjag',
    });

    // Existing inference-only policy (no extraClaims.scope) must NOT mint MCP tokens
    const noOptIn = await exchangeIdJagAssertion({
      store: fakeStore([policy({ extraClaims: {} })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        assertion: await idJag({
          resource: mcpResource,
          scope: 'kilo-mcp:catalog.invoke',
        }),
        clientId: BOT,
        scope: 'kilo-mcp:catalog.invoke',
        resources: [mcpResource],
        dpop: VALID_DPOP,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetcher().fetcher,
    });
    expect(noOptIn).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });

    // ID-JAG omitting scope claim must NOT mint MCP invoke even when policy opted in
    const omittedScope = await exchangeIdJagAssertion({
      store: fakeStore([policy({ extraClaims: { scope: 'kilo-mcp:catalog.invoke' } })]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        assertion: await idJag({
          resource: mcpResource,
          scope: undefined,
        }),
        clientId: BOT,
        scope: 'kilo-mcp:catalog.invoke',
        resources: [mcpResource],
        dpop: VALID_DPOP,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetcher().fetcher,
    });
    expect(omittedScope).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
  });

  it('refuses an ID-JAG with an excessive lifetime (>1h) before writing to the replay ledger', async () => {
    const now = Math.floor(Date.now() / 1000);
    const proofs = new Set<string>();
    const { store } = fakeStore([policy()], proofs);
    const result = await exchangeIdJagAssertion({
      store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        assertion: await idJag({ iat: now, exp: now + 86_400 }),
        clientId: BOT,
        resources: [GATEWAY_RESOURCE],
        dpop: VALID_DPOP,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetcher().fetcher,
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(proofs.size).toBe(0);
  });

  it('refuses an ID-JAG whose scope and RFC 8707 resource disagree', async () => {
    const result = await exchangeIdJagAssertion({
      store: fakeStore([policy()]).store,
      utsIssuer: UTS_ISSUER,
      environment: 'production',
      request: {
        assertion: await idJag({
          resource: GATEWAY_RESOURCE,
          scope: 'kilo-mcp:catalog.read',
        }),
        clientId: BOT,
        scope: 'kilo-mcp:catalog.read',
        resources: [GATEWAY_RESOURCE],
        dpop: VALID_DPOP,
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      fetchImpl: jwksFetcher().fetcher,
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_target' });
  });

  // `/token` still serves IdP-federated `client_credentials` to direct callers; a client that reads
  // its grants from discovery no longer finds it.
  it('lists the JWT bearer grant but not client_credentials where the trust-policy store is wired', () => {
    expect(metadataWith(async () => undefined).grant_types_supported).toEqual([
      'authorization_code',
      'refresh_token',
      'urn:ietf:params:oauth:grant-type:token-exchange',
      'urn:ietf:params:oauth:grant-type:jwt-bearer',
    ]);
    expect(metadataWith(undefined).grant_types_supported).not.toContain(
      'urn:ietf:params:oauth:grant-type:jwt-bearer'
    );
    const wired = metadataWith(async () => undefined);
    expect(wired.token_endpoint_auth_methods_supported).not.toContain('private_key_jwt');
    expect(wired).not.toHaveProperty('token_endpoint_auth_signing_alg_values_supported');
    const withWebClient = metadataWith(async () => undefined, true);
    expect(withWebClient.token_endpoint_auth_methods_supported).toContain('private_key_jwt');
    expect(withWebClient.token_endpoint_auth_signing_alg_values_supported).toEqual([
      'EdDSA',
      'ES384',
    ]);
  });
});
