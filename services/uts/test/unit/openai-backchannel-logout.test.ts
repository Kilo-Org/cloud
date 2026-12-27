import { createSign, generateKeyPairSync } from 'node:crypto';
import { OIDC_BACKCHANNEL_LOGOUT_EVENT, UTS_LOGOUT_TOKEN_JWT_TYPE } from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, type JWK, type JWTPayload, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { IdentityStoreError } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { FeedEntry } from '../../src/revocation/entries';
import {
  clearBackchannelJwksCache,
  handleOpenAiBackchannelLogout,
  OPENAI_BACKCHANNEL_LOGOUT_PATH,
  readConfiguredJwks,
  verifyLogoutToken,
  type BackchannelLogoutDeps,
  type BackchannelLogoutResult,
  type OpenAiBackchannelLogoutConfig,
  type VerifiedLogoutToken,
} from '../../src/signin/providers/backchannel-logout';
import { readOpenAiBackchannelConfig } from '../../src/signin/providers/config';

const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'oaiapp_test_client';
const JWKS_URL = 'https://auth.openai.com/.well-known/jwks.json';
const NOW = 1_800_000_000;

let primaryPrivateKey: CryptoKey;
let primaryJwk: JWK;
let rotatedPrivateKey: CryptoKey;
let rotatedJwk: JWK;
let strangerPrivateKey: CryptoKey;
let weakPrivateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
let weakJwk: JWK;
let es256PrivateKey: CryptoKey;
let es256Jwk: JWK;

const config: OpenAiBackchannelLogoutConfig = {
  clientId: CLIENT_ID,
  issuers: [ISSUER],
  jwksUrl: JWKS_URL,
};

beforeAll(async () => {
  const primary = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
  primaryPrivateKey = primary.privateKey;
  primaryJwk = {
    ...(await exportJWK(primary.publicKey)),
    kid: 'openai-k1',
    alg: 'RS256',
    use: 'sig',
  };

  const rotated = await generateKeyPair('RS256', { modulusLength: 2048, extractable: true });
  rotatedPrivateKey = rotated.privateKey;
  rotatedJwk = {
    ...(await exportJWK(rotated.publicKey)),
    kid: 'openai-k2',
    alg: 'RS256',
    use: 'sig',
  };

  const stranger = await generateKeyPair('RS256', { modulusLength: 2048 });
  strangerPrivateKey = stranger.privateKey;

  const weak = generateKeyPairSync('rsa', { modulusLength: 1024 });
  weakPrivateKey = weak.privateKey;
  weakJwk = { ...(await exportJWK(weak.publicKey)), kid: 'weak-k1', alg: 'RS256', use: 'sig' };

  const ec = await generateKeyPair('ES256', { extractable: true });
  es256PrivateKey = ec.privateKey;
  es256Jwk = { ...(await exportJWK(ec.publicKey)), kid: 'ec-k1', alg: 'ES256', use: 'sig' };
});

afterEach(() => {
  vi.restoreAllMocks();
  clearBackchannelJwksCache();
});

async function signLogoutToken(
  claims: JWTPayload = {},
  options: {
    alg?: string;
    typ?: string;
    kid?: string | null;
    key?: CryptoKey | ReturnType<typeof generateKeyPairSync>['privateKey'];
    omitClaims?: string[];
  } = {}
): Promise<string> {
  const payload: Record<string, unknown> = {
    iss: ISSUER,
    aud: CLIENT_ID,
    sub: 'openai-sub-1',
    iat: NOW - 10,
    exp: NOW + 110,
    jti: 'jti-1',
    events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} },
    ...claims,
  };
  for (const key of options.omitClaims ?? []) delete payload[key];
  const header: Record<string, unknown> = {
    alg: options.alg ?? 'RS256',
    typ: options.typ ?? UTS_LOGOUT_TOKEN_JWT_TYPE,
  };
  if (options.kid !== null) header.kid = options.kid ?? 'openai-k1';
  return new SignJWT(payload)
    .setProtectedHeader(header as { alg: string; typ?: string; kid?: string })
    .sign(options.key ?? primaryPrivateKey);
}

function postForm(
  body: string,
  options: {
    contentType?: string | null;
    ip?: string;
    method?: string;
  } = {}
): Request {
  const headers = new Headers();
  if (options.contentType !== null) {
    headers.set('Content-Type', options.contentType ?? 'application/x-www-form-urlencoded');
  }
  headers.set('CF-Connecting-IP', options.ip ?? '198.51.100.10');
  return new Request(`https://uts.kiloapps.io${OPENAI_BACKCHANNEL_LOGOUT_PATH}`, {
    method: options.method ?? 'POST',
    headers,
    body: options.method === 'GET' ? undefined : body,
  });
}

function storeError(failure: 'retryable' | 'permanent') {
  return new IdentityStoreError(failure, {
    sqlState: failure === 'retryable' ? '40001' : '22023',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

function makeDeps(overrides: Partial<BackchannelLogoutDeps> = {}) {
  const applied: VerifiedLogoutToken[] = [];
  const published: (readonly FeedEntry[])[] = [];
  let publishStatus: 'published' | 'unpublished' = 'published';
  let applyResult: BackchannelLogoutResult = {
    outcome: 'applied',
    scope: 'user',
    accounts: 1,
    browserSessions: 1,
    deviceGrants: 0,
    feedEntries: [
      {
        kind: 'session',
        id: 'sess-1',
        revokedBefore: null,
        revokedAt: NOW * 1000,
        expiresAt: (NOW + 1200) * 1000,
      },
    ],
  };

  const deps: BackchannelLogoutDeps = {
    config,
    refusals: new Map(),
    jwks: async () => [primaryJwk],
    nowSeconds: () => NOW,
    store: {
      apply: async token => {
        applied.push(token);
        return applyResult;
      },
      publish: async entries => {
        published.push(entries);
        return publishStatus;
      },
    },
    ...overrides,
  };

  return {
    deps,
    applied,
    published,
    setApplyResult: (next: BackchannelLogoutResult) => {
      applyResult = next;
    },
    setPublishStatus: (next: 'published' | 'unpublished') => {
      publishStatus = next;
    },
  };
}

describe('verifyLogoutToken', () => {
  it('verifies a valid user logout token (sub without sid)', async () => {
    const token = await signLogoutToken();
    const result = await verifyLogoutToken(token, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(result).toEqual({
      ok: true,
      token: {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: 'jti-1',
        exp: NOW + 110,
        sub: 'openai-sub-1',
      },
    });
  });

  it('verifies a valid session logout token with sid+sub and sid-only', async () => {
    const withSub = await signLogoutToken({ sid: 'sid-abc' });
    const res1 = await verifyLogoutToken(withSub, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(res1).toEqual({
      ok: true,
      token: {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: 'jti-1',
        exp: NOW + 110,
        sub: 'openai-sub-1',
        sid: 'sid-abc',
      },
    });

    const sidOnly = await signLogoutToken({ sid: 'sid-only' }, { omitClaims: ['sub'] });
    const res2 = await verifyLogoutToken(sidOnly, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(res2).toEqual({
      ok: true,
      token: {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: 'jti-1',
        exp: NOW + 110,
        sid: 'sid-only',
      },
    });
  });

  it('preserves test- prefix on sub verbatim without stripping', async () => {
    const token = await signLogoutToken({ sub: 'test-user-123' });
    const result = await verifyLogoutToken(token, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(result).toEqual({
      ok: true,
      token: expect.objectContaining({ sub: 'test-user-123' }),
    });
  });

  it('accepts a multi-audience aud array containing the configured client ID (OIDC BCL §2.4)', async () => {
    const token = await signLogoutToken({ aud: [CLIENT_ID, 'oaiapp_other'] });
    const result = await verifyLogoutToken(token, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(result).toEqual({
      ok: true,
      token: expect.objectContaining({ clientId: CLIENT_ID }),
    });
  });

  it('returns unavailable (503) instead of terminal invalid (400) when forced JWKS refresh is suppressed by cooldown', async () => {
    let fetchCount = 0;
    const fetcher = async () => {
      fetchCount++;
      return new Response(JSON.stringify({ keys: [primaryJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const loader = (url: string, force: boolean) => readConfiguredJwks(url, force, fetcher);

    // 1. Initial fetch populates cache (must NOT arm forced-refresh cooldown).
    const validToken = await signLogoutToken();
    expect(
      (await verifyLogoutToken(validToken, config, { jwks: loader, nowSeconds: () => NOW })).ok
    ).toBe(true);
    expect(fetchCount).toBe(1);

    // 2. First rotated-key miss immediately after initial fetch DOES trigger forced refresh -> unknown kid is terminal invalid (400).
    const unknownToken = await signLogoutToken({}, { kid: 'rotated-soon', key: rotatedPrivateKey });
    const firstMiss = await verifyLogoutToken(unknownToken, config, {
      jwks: loader,
      nowSeconds: () => NOW,
    });
    expect(firstMiss).toEqual({ ok: false, kind: 'invalid', reason: 'unknown_kid' });
    expect(fetchCount).toBe(2);

    // 3. Second miss inside 30s forced-refresh cooldown returns unavailable (503) without another fetch!
    const secondMiss = await verifyLogoutToken(unknownToken, config, {
      jwks: loader,
      nowSeconds: () => NOW,
    });
    expect(secondMiss).toEqual({
      ok: false,
      kind: 'unavailable',
      reason: 'jwks_refresh_cooldown',
      retryAfterSeconds: expect.any(Number),
    });
    expect(fetchCount).toBe(2);

    const { deps } = makeDeps({ jwks: loader });
    const res = await handleOpenAiBackchannelLogout(
      postForm(new URLSearchParams({ logout_token: unknownToken }).toString()),
      deps
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBeTruthy();
  });

  it('accepts clock tolerance boundaries (5s skew, 120s max lifetime, nbf within skew)', async () => {
    const edge1 = await signLogoutToken({ iat: NOW + 5, exp: NOW + 125, nbf: NOW + 5 });
    const r1 = await verifyLogoutToken(edge1, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(r1.ok).toBe(true);

    const edge2 = await signLogoutToken({ iat: NOW - 124, exp: NOW - 4 });
    const r2 = await verifyLogoutToken(edge2, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(r2.ok).toBe(true);
  });

  it('rejects a bad signature under a cached kid without refreshing or arming the cooldown', async () => {
    let fetchCount = 0;
    let keys = [primaryJwk];
    const loader = (url: string, force: boolean) =>
      readConfiguredJwks(url, force, async () => {
        fetchCount++;
        return Response.json({ keys });
      });
    const verify = (token: string) =>
      verifyLogoutToken(token, config, { jwks: loader, nowSeconds: () => NOW });
    expect((await verify(await signLogoutToken())).ok).toBe(true);

    const forged = await signLogoutToken({}, { key: strangerPrivateKey });
    for (let i = 0; i < 3; i++) {
      expect(await verify(forged)).toEqual({
        ok: false,
        kind: 'invalid',
        reason: 'signature_invalid',
      });
    }
    expect(fetchCount).toBe(1);

    // A genuine rotation right after the forgeries still refreshes at once.
    keys = [primaryJwk, rotatedJwk];
    const rotated = await signLogoutToken({}, { kid: 'openai-k2', key: rotatedPrivateKey });
    expect((await verify(rotated)).ok).toBe(true);
    expect(fetchCount).toBe(2);
  });

  it('refreshes JWKS once on key rotation (unknown kid)', async () => {
    const calls: boolean[] = [];
    const token = await signLogoutToken({}, { kid: 'openai-k2', key: rotatedPrivateKey });
    const result = await verifyLogoutToken(token, config, {
      jwks: async (_url, force) => {
        calls.push(force);
        return force ? [primaryJwk, rotatedJwk] : [primaryJwk];
      },
      nowSeconds: () => NOW,
    });
    expect(result.ok).toBe(true);
    expect(calls).toEqual([false, true]);
  });

  it('distinguishes JWKS fetch failure (unavailable) from unknown kid in fetched JWKS (invalid)', async () => {
    const token = await signLogoutToken({}, { kid: 'unknown-kid' });
    const unavail = await verifyLogoutToken(token, config, {
      jwks: async () => {
        throw new Error('network down');
      },
      nowSeconds: () => NOW,
    });
    expect(unavail).toEqual({ ok: false, kind: 'unavailable', reason: 'jwks_unavailable' });

    const invalid = await verifyLogoutToken(token, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(invalid).toEqual({ ok: false, kind: 'invalid', reason: 'unknown_kid' });
  });

  it('rejects JWKs containing private or symmetric key members', async () => {
    const token = await signLogoutToken();
    for (const member of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']) {
      const result = await verifyLogoutToken(token, config, {
        jwks: async () => [{ ...primaryJwk, [member]: 'AA' }],
        nowSeconds: () => NOW,
      });
      expect(result).toEqual({ ok: false, kind: 'invalid', reason: 'invalid_signing_key' });
    }
  });

  it('rejects weak RSA keys (<2048 bits), ambiguous kids, wrong signature, and non-RS256 headers', async () => {
    const headerB64 = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: UTS_LOGOUT_TOKEN_JWT_TYPE, kid: 'weak-k1' })
    ).toString('base64url');
    const payloadB64 = Buffer.from(
      JSON.stringify({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'openai-sub-1',
        iat: NOW - 10,
        exp: NOW + 110,
        jti: 'jti-weak',
        events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} },
      })
    ).toString('base64url');
    const signingInput = `${headerB64}.${payloadB64}`;
    const weakSig = createSign('RSA-SHA256')
      .update(signingInput)
      .sign(weakPrivateKey)
      .toString('base64url');
    const weakToken = `${signingInput}.${weakSig}`;
    const weakRes = await verifyLogoutToken(weakToken, config, {
      jwks: async () => [weakJwk],
      nowSeconds: () => NOW,
    });
    expect(weakRes).toEqual({ ok: false, kind: 'invalid', reason: 'invalid_signing_key' });

    const dupToken = await signLogoutToken();
    const dupRes = await verifyLogoutToken(dupToken, config, {
      jwks: async () => [primaryJwk, { ...primaryJwk }],
      nowSeconds: () => NOW,
    });
    expect(dupRes).toEqual({ ok: false, kind: 'invalid', reason: 'invalid_signing_key' });

    const strangerToken = await signLogoutToken({}, { key: strangerPrivateKey });
    const strangerRes = await verifyLogoutToken(strangerToken, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(strangerRes).toEqual({ ok: false, kind: 'invalid', reason: 'signature_invalid' });

    const esToken = await signLogoutToken({}, { alg: 'ES256', kid: 'ec-k1', key: es256PrivateKey });
    const esRes = await verifyLogoutToken(esToken, config, {
      jwks: async () => [es256Jwk],
      nowSeconds: () => NOW,
    });
    expect(esRes).toEqual({ ok: false, kind: 'invalid', reason: 'invalid_header' });

    const wrongTyp = await signLogoutToken({}, { typ: 'JWT' });
    const wrongTypRes = await verifyLogoutToken(wrongTyp, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(wrongTypRes).toEqual({ ok: false, kind: 'invalid', reason: 'invalid_header' });

    const noKid = await signLogoutToken({}, { kid: null });
    const noKidRes = await verifyLogoutToken(noKid, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(noKidRes).toEqual({ ok: false, kind: 'invalid', reason: 'invalid_header' });
  });

  it.each<[string, JWTPayload, string[]?]>([
    ['wrong issuer', { iss: 'https://evil.example.com' }],
    ['wrong audience', { aud: 'oaiapp_other' }],
    ['audience array missing client ID', { aud: ['oaiapp_other', 'oaiapp_third'] }],
    ['expired token beyond 5s tolerance', { iat: NOW - 100, exp: NOW - 6 }],
    ['lifetime > 120s', { iat: NOW, exp: NOW + 121 }],
    ['exp <= iat', { iat: NOW, exp: NOW }],
    ['future iat beyond 5s tolerance', { iat: NOW + 6, exp: NOW + 66 }],
    ['stale iat beyond 125s', { iat: NOW - 126, exp: NOW - 6 }],
    ['future nbf beyond 5s tolerance', { nbf: NOW + 6 }],
    ['nonce present', { nonce: 'abc' }],
    ['null nonce present', { nonce: null }],
    ['missing both sub and sid', {}, ['sub']],
    ['blank sub', { sub: '   ' }],
    ['NUL byte in sub', { sub: 'sub\u0000evil' }],
    ['blank sid', { sid: '' }, ['sub']],
    ['NUL byte in sid', { sid: 'sid\u0000evil' }, ['sub']],
    ['missing jti', {}, ['jti']],
    ['blank jti', { jti: '  ' }],
    ['NUL byte in jti', { jti: 'jti\u0000evil' }],
    ['missing events', {}, ['events']],
    [
      'non-empty backchannel logout event',
      { events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: { a: 1 } } },
    ],
    ['wrong event uri', { events: { 'http://schemas.openid.net/event/other': {} } }],
    ['events is array', { events: [] as unknown as Record<string, unknown> }],
  ])('rejects invalid claims: %s', async (_label, claims, omitClaims) => {
    const token = await signLogoutToken(claims, { omitClaims });
    const res = await verifyLogoutToken(token, config, {
      jwks: async () => [primaryJwk],
      nowSeconds: () => NOW,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.kind).toBe('invalid');
  });
});

describe('readConfiguredJwks', () => {
  it('caches JWKS, allows immediate forced refresh after initial fetch, and enforces cooldown on repeated forced refresh', async () => {
    let fetches = 0;
    const fetcher = async () => {
      fetches++;
      return new Response(JSON.stringify({ keys: [primaryJwk] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const first = await readConfiguredJwks(JWKS_URL, false, fetcher);
    const second = await readConfiguredJwks(JWKS_URL, false, fetcher);
    expect(first).toEqual({ keys: [primaryJwk], refreshed: true });
    expect(second).toEqual({ keys: [primaryJwk], refreshed: false });
    expect(fetches).toBe(1);

    // Forced refresh immediately after initial fetch is allowed (not blocked by initial fetch).
    const forced1 = await readConfiguredJwks(JWKS_URL, true, fetcher);
    expect(forced1).toEqual({ keys: [primaryJwk], refreshed: true });
    expect(fetches).toBe(2);

    // Second forced refresh within cooldown returns cached keys with refreshed: false.
    const forced2 = await readConfiguredJwks(JWKS_URL, true, fetcher);
    expect(forced2).toMatchObject({ keys: [primaryJwk], refreshed: false });
    expect(fetches).toBe(2);
  });

  it('throws JwksUnavailableError on non-200 or malformed JSON and applies 30s negative cache backoff', async () => {
    let fetches = 0;
    await expect(
      readConfiguredJwks(JWKS_URL, false, async () => {
        fetches++;
        return new Response('down', { status: 503 });
      })
    ).rejects.toThrow('jwks_status_503');
    expect(fetches).toBe(1);

    // Immediate retry hits negative cache without calling fetcher again.
    await expect(
      readConfiguredJwks(JWKS_URL, false, async () => {
        fetches++;
        return new Response(JSON.stringify({ keys: [primaryJwk] }), { status: 200 });
      })
    ).rejects.toThrow('jwks_negative_cache');
    expect(fetches).toBe(1);

    clearBackchannelJwksCache();
    await expect(
      readConfiguredJwks(JWKS_URL, false, async () => new Response('{bad', { status: 200 }))
    ).rejects.toThrow('jwks_invalid_json');
  });
});

describe('handleOpenAiBackchannelLogout', () => {
  it('returns 200 with Cache-Control: no-store for valid logout_token form POST', async () => {
    const { deps, applied, published } = makeDeps();
    const token = await signLogoutToken({ sub: 'openai-user-42', sid: 'sid-99', jti: 'jti-42' });
    const res = await handleOpenAiBackchannelLogout(
      postForm(new URLSearchParams({ logout_token: token }).toString(), {
        contentType: 'application/x-www-form-urlencoded; charset=utf-8',
      }),
      deps
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.text()).toBe('');
    expect(applied).toEqual([
      {
        issuer: ISSUER,
        clientId: CLIENT_ID,
        jti: 'jti-42',
        exp: NOW + 110,
        sub: 'openai-user-42',
        sid: 'sid-99',
      },
    ]);
    expect(published).toHaveLength(1);
  });

  it('returns 200 on replayed jti and re-publishes stored feed entries (503 if feed fails)', async () => {
    const { deps, published, setApplyResult, setPublishStatus } = makeDeps();
    setApplyResult({
      outcome: 'replayed',
      feedEntries: [
        {
          kind: 'session',
          id: 'sess-1',
          revokedBefore: null,
          revokedAt: NOW * 1000,
          expiresAt: (NOW + 1200) * 1000,
        },
      ],
    });
    const token = await signLogoutToken();

    setPublishStatus('unpublished');
    const failed = await handleOpenAiBackchannelLogout(
      postForm(new URLSearchParams({ logout_token: token }).toString()),
      deps
    );
    expect(failed.status).toBe(503);
    expect(failed.headers.get('Retry-After')).toBeTruthy();

    setPublishStatus('published');
    const ok = await handleOpenAiBackchannelLogout(
      postForm(new URLSearchParams({ logout_token: token }).toString()),
      deps
    );
    expect(ok.status).toBe(200);
    expect(published).toHaveLength(2);
  });

  it('returns 405 for non-POST requests', async () => {
    const { deps } = makeDeps();
    const res = await handleOpenAiBackchannelLogout(postForm('', { method: 'GET' }), deps);
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });

  it('rejects wrong content-type, missing/empty/duplicate logout_token, and oversized body with 400 and no diagnostics', async () => {
    const { deps, applied } = makeDeps();
    const token = await signLogoutToken();
    const cases = [
      postForm(JSON.stringify({ logout_token: token }), { contentType: 'application/json' }),
      postForm('', { contentType: null }),
      postForm('other=1'),
      postForm('logout_token='),
      postForm('logout_token=+++'),
      postForm(
        `logout_token=${encodeURIComponent(token)}&logout_token=${encodeURIComponent(token)}`
      ),
      postForm(`logout_token=${'a'.repeat(70_000)}`),
      postForm('logout_token=not-a-jwt'),
    ];
    for (const req of cases) {
      const res = await handleOpenAiBackchannelLogout(req, deps);
      expect(res.status).toBe(400);
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      const body = await res.json();
      expect(body).toEqual({ error: 'invalid_request' });
    }
    expect(applied).toHaveLength(0);
  });

  it('returns 503 on JWKS failure, unprovisioned store, retryable store failure, and feed failure; 500 on permanent store error', async () => {
    const token = await signLogoutToken();
    const body = new URLSearchParams({ logout_token: token }).toString();

    const jwksDown = makeDeps({
      jwks: async () => {
        throw new Error('timeout');
      },
    });
    expect((await handleOpenAiBackchannelLogout(postForm(body), jwksDown.deps)).status).toBe(503);

    const noStore = makeDeps({ store: null });
    expect((await handleOpenAiBackchannelLogout(postForm(body), noStore.deps)).status).toBe(503);

    const retryable = makeDeps({
      store: {
        apply: async () => {
          throw storeError('retryable');
        },
        publish: async () => 'published',
      },
    });
    expect((await handleOpenAiBackchannelLogout(postForm(body), retryable.deps)).status).toBe(503);

    const permanent = makeDeps({
      store: {
        apply: async () => {
          throw storeError('permanent');
        },
        publish: async () => 'published',
      },
    });
    expect((await handleOpenAiBackchannelLogout(postForm(body), permanent.deps)).status).toBe(500);

    const feedDown = makeDeps();
    feedDown.setPublishStatus('unpublished');
    expect((await handleOpenAiBackchannelLogout(postForm(body), feedDown.deps)).status).toBe(503);
  });

  it('rate limits refused 400 requests per anonymized writer without charging 503s or 200s', async () => {
    const { deps } = makeDeps();
    for (let i = 0; i < 30; i++) {
      const res = await handleOpenAiBackchannelLogout(
        postForm('logout_token=invalid', { ip: '203.0.113.5' }),
        deps
      );
      expect(res.status).toBe(400);
    }
    const throttled = await handleOpenAiBackchannelLogout(
      postForm('logout_token=invalid', { ip: '203.0.113.5' }),
      deps
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get('Retry-After')).toBeTruthy();

    // Another IP is unaffected.
    const otherIp = await handleOpenAiBackchannelLogout(
      postForm('logout_token=invalid', { ip: '203.0.113.6' }),
      deps
    );
    expect(otherIp.status).toBe(400);
  });
});

describe('refusal limit of forged tokens', () => {
  const post = (token: string, ip: string) =>
    postForm(new URLSearchParams({ logout_token: token }).toString(), { ip });

  function outcomesOf(info: { mock: { calls: unknown[][] } }): string[] {
    const Line = z.object({ outcome: z.string() });
    return info.mock.calls.map(([line]) => Line.parse(JSON.parse(String(line))).outcome);
  }

  it('charges an unknown kid inside the refresh cooldown and logs it apart from an outage', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    let fetchCount = 0;
    const { deps } = makeDeps({
      jwks: (url, force) =>
        readConfiguredJwks(url, force, async () => {
          fetchCount++;
          return Response.json({ keys: [primaryJwk] });
        }),
    });
    const forged = await signLogoutToken({}, { kid: 'forged-kid', key: strangerPrivateKey });
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) {
      const response = await handleOpenAiBackchannelLogout(post(forged, '203.0.113.7'), deps);
      statuses.push(response.status);
      if (response.status !== 400) expect(response.headers.get('Retry-After')).toBeTruthy();
    }
    // The first fetch and the one forced refresh each prove the kid unknown; the cooldown then
    // answers 503 until the 30 refusals are spent.
    expect(statuses).toEqual([400, 400, ...Array.from({ length: 28 }, () => 503), 429]);
    expect(fetchCount).toBe(2);
    const outcomes = outcomesOf(info);
    expect(outcomes.filter(outcome => outcome === 'jwks_refresh_cooldown')).toHaveLength(28);
    expect(outcomes).not.toContain('jwks_unavailable');

    // Another sender keeps its own budget, and a valid token still gets through.
    const genuine = await signLogoutToken();
    expect((await handleOpenAiBackchannelLogout(post(genuine, '203.0.113.8'), deps)).status).toBe(
      200
    );
  });

  it('asks an unknown kid to wait out the rest of the refresh cooldown', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    let clock = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const { deps } = makeDeps({
      jwks: (url, force) =>
        readConfiguredJwks(url, force, async () => Response.json({ keys: [primaryJwk] })),
    });
    const unknown = await signLogoutToken({}, { kid: 'openai-k2', key: rotatedPrivateKey });
    const send = () => handleOpenAiBackchannelLogout(post(unknown, '203.0.113.11'), deps);
    // The cold fetch, then the forced refresh that starts the cooldown.
    expect((await send()).status).toBe(400);
    expect((await send()).status).toBe(400);

    for (const [elapsed, wait] of [
      [0, '30'],
      [11_500, '19'],
      [18_400, '1'],
    ] as const) {
      clock += elapsed;
      const response = await send();
      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe(wait);
    }
    // After the wait it named, the refresh runs again.
    clock += 1_000;
    expect((await send()).status).toBe(400);
  });

  it('names the whole cooldown when the key loader does not know what is left', async () => {
    const token = await signLogoutToken({}, { kid: 'openai-k2', key: rotatedPrivateKey });
    const result = await verifyLogoutToken(token, config, {
      jwks: async () => ({ keys: [primaryJwk], refreshed: false }),
      nowSeconds: () => NOW,
    });
    expect(result).toMatchObject({ reason: 'jwks_refresh_cooldown', retryAfterSeconds: 30 });
  });

  it('never charges a rotated key whose forced refresh failed', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    let fetchCount = 0;
    let down = false;
    const { deps } = makeDeps({
      jwks: (url, force) =>
        readConfiguredJwks(url, force, async () => {
          fetchCount++;
          return down
            ? new Response('down', { status: 503 })
            : Response.json({ keys: [primaryJwk] });
        }),
    });
    const warm = await handleOpenAiBackchannelLogout(
      post(await signLogoutToken(), '203.0.113.10'),
      deps
    );
    expect(warm.status).toBe(200);

    down = true;
    info.mockClear();
    const rotated = await signLogoutToken({}, { kid: 'openai-k2', key: rotatedPrivateKey });
    for (let i = 0; i < 31; i++) {
      const response = await handleOpenAiBackchannelLogout(post(rotated, '203.0.113.10'), deps);
      expect(response.status).toBe(503);
    }
    // The warm fetch and one failed refresh; the negative cache answers the rest.
    expect(fetchCount).toBe(2);
    expect(deps.refusals.size).toBe(0);
    expect(new Set(outcomesOf(info))).toEqual(new Set(['jwks_unavailable']));
  });

  it('never charges a real JWKS outage', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const { deps } = makeDeps({
      jwks: async () => {
        throw new Error('network down');
      },
    });
    const token = await signLogoutToken();
    for (let i = 0; i < 31; i++) {
      const response = await handleOpenAiBackchannelLogout(post(token, '203.0.113.9'), deps);
      expect(response.status).toBe(503);
    }
    expect(deps.refusals.size).toBe(0);
    expect(new Set(outcomesOf(info))).toEqual(new Set(['jwks_unavailable']));
  });
});

describe('readOpenAiBackchannelConfig', () => {
  const prodConfig = { environment: 'production' } as UtsConfig;
  const devConfig = { environment: 'development' } as UtsConfig;

  it('returns off when SIGNIN_OPENAI_CLIENT_ID is absent', () => {
    expect(readOpenAiBackchannelConfig({}, prodConfig)).toEqual({ status: 'off' });
  });

  it('returns production OpenAI issuer and JWKS from plain vars alone', () => {
    expect(readOpenAiBackchannelConfig({ SIGNIN_OPENAI_CLIENT_ID: CLIENT_ID }, prodConfig)).toEqual(
      {
        status: 'on',
        clientId: CLIENT_ID,
        issuers: [ISSUER],
        jwksUrl: JWKS_URL,
      }
    );
  });

  it('applies SIGNIN_DEV_ENDPOINTS in development and flags misconfigured in production', () => {
    const devEndpoints = JSON.stringify({
      oidc: {
        openai: {
          issuers: ['http://127.0.0.1:9999'],
          authorization: 'http://127.0.0.1:9999/authorize',
          token: 'http://127.0.0.1:9999/token',
          jwks: 'http://127.0.0.1:9999/jwks.json',
        },
      },
    });
    expect(
      readOpenAiBackchannelConfig(
        { SIGNIN_OPENAI_CLIENT_ID: CLIENT_ID, SIGNIN_DEV_ENDPOINTS: devEndpoints },
        devConfig
      )
    ).toEqual({
      status: 'on',
      clientId: CLIENT_ID,
      issuers: ['http://127.0.0.1:9999'],
      jwksUrl: 'http://127.0.0.1:9999/jwks.json',
    });
    expect(
      readOpenAiBackchannelConfig(
        { SIGNIN_OPENAI_CLIENT_ID: CLIENT_ID, SIGNIN_DEV_ENDPOINTS: devEndpoints },
        prodConfig
      )
    ).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_DEV_ENDPOINTS'],
    });
  });
});
