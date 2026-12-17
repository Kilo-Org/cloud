import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore } from '../../src/db/client';
import {
  OIDC_POLICY_TOUCH_INTERVAL_MS,
  OIDC_POLICY_TOUCH_MEMORY,
  isOidcPolicyTouchDue,
  revokeOidcTrustPolicy,
  touchOidcPolicyLastUsed,
} from '../../src/oidc-exchange/store';
import {
  isValidOidcSubjectPattern,
  matchOidcExtraClaims,
  matchOidcSubject,
} from '../../src/oidc-exchange/match';
import { exchangeWorkloadOidcToken } from '../../src/oidc-exchange/endpoint';
import {
  clearOidcJwksCache,
  fetchIssuerJwks,
  isAllowedOidcHttpsUrl,
  isAllowedOidcJwksUrl,
  type JwkKey,
} from '../../src/oidc-exchange/ssrf-jwks';
import {
  decodeUnverifiedOidcIssuer,
  verifyExternalOidcJwt,
} from '../../src/oidc-exchange/verify-jwt';

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function jsonToBase64Url(value: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

describe('OIDC subject glob and extra claims matching', () => {
  it('matches exact subjects and bounded wildcards without backtracking', () => {
    expect(
      matchOidcSubject('repo:acme/app:ref:refs/heads/main', 'repo:acme/app:ref:refs/heads/main')
    ).toBe(true);
    expect(
      matchOidcSubject('repo:acme/*:ref:refs/heads/main', 'repo:acme/evals:ref:refs/heads/main')
    ).toBe(true);
    expect(
      matchOidcSubject('repo:acme/*:ref:refs/heads/main', 'repo:other/evals:ref:refs/heads/main')
    ).toBe(false);
    expect(matchOidcSubject('a*b*c*d*e', 'a111b222c333d444e')).toBe(true);
  });

  it('rejects patterns with leading wildcards, >4 wildcards, control chars, or oversized subjects', () => {
    expect(isValidOidcSubjectPattern('*')).toBe(false);
    expect(isValidOidcSubjectPattern('*acme')).toBe(false);
    expect(matchOidcSubject('*acme', 'my-acme')).toBe(false);
    expect(isValidOidcSubjectPattern('a*b*c*d*e*f')).toBe(false);
    expect(matchOidcSubject('a*b*c*d*e*f', 'abcdef')).toBe(false);
    expect(isValidOidcSubjectPattern('repo:acme\nmain')).toBe(false);
    expect(isValidOidcSubjectPattern('')).toBe(false);
    expect(matchOidcSubject('a*c', 'a*xc')).toBe(true);
    expect(matchOidcSubject('repo:acme/*', `repo:acme/${'x'.repeat(1025)}`)).toBe(false);
  });

  it('matches exact string, numeric, and boolean extra claims while rejecting objects', () => {
    expect(
      matchOidcExtraClaims(
        { environment: 'prod', repository_owner_id: '123' },
        { environment: 'prod', repository_owner_id: '123' }
      )
    ).toBe(true);
    expect(matchOidcExtraClaims({ repository_owner_id: '123' }, { repository_owner_id: 123 })).toBe(
      true
    );
    expect(matchOidcExtraClaims({ meta: '[object Object]' }, { meta: { a: 1 } })).toBe(false);
    expect(matchOidcExtraClaims(null, { anything: 'ok' })).toBe(true);
  });
});

describe('SSRF-safe OIDC URL validation and JWKS fetching', () => {
  afterEach(() => clearOidcJwksCache());

  it('accepts public HTTPS URLs and rejects private/IP/http/credential/internal URLs', () => {
    expect(isAllowedOidcHttpsUrl('https://token.actions.githubusercontent.com')).not.toBeNull();
    expect(isAllowedOidcHttpsUrl('http://token.actions.githubusercontent.com')).toBeNull();
    expect(isAllowedOidcHttpsUrl('https://169.254.169.254/latest/meta-data')).toBeNull();
    expect(isAllowedOidcHttpsUrl('https://127.0.0.1/jwks')).toBeNull();
    expect(isAllowedOidcHttpsUrl('https://[::1]/jwks')).toBeNull();
    expect(isAllowedOidcHttpsUrl('https://localhost/jwks')).toBeNull();
    expect(isAllowedOidcHttpsUrl('https://metadata.google.internal')).toBeNull();
    expect(isAllowedOidcHttpsUrl('https://user:pass@example.com')).toBeNull();
    expect(isAllowedOidcHttpsUrl('https://example.com:8443')).toBeNull();
  });

  it('fetches discovery + JWKS and caches per issuer', async () => {
    let calls = 0;
    const fetcher = (async (url: string | URL | Request) => {
      calls += 1;
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const first = await fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 1_000 });
    expect(first.keys).toHaveLength(1);
    expect(calls).toBe(2);

    const second = await fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 2_000 });
    expect(second.keys).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('rejects a discovery document pointing jwks_uri to an internal/IP host', async () => {
    const fetcher = (async () =>
      new Response(JSON.stringify({ jwks_uri: 'https://169.254.169.254/jwks' }), {
        status: 200,
      })) as typeof fetch;

    await expect(fetchIssuerJwks('https://evil.example.com', { fetcher })).rejects.toThrow(
      /public HTTPS URL/
    );
  });

  it('refuses HTTP 3xx redirects on discovery or JWKS fetch', async () => {
    const fetcher = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data' },
      })) as typeof fetch;

    await expect(fetchIssuerJwks('https://redirect.example.com', { fetcher })).rejects.toThrow(
      /refused redirect HTTP 302/
    );
  });
});

describe('External OIDC JWT verification (ES256)', () => {
  it('verifies a valid ES256 JWT and rejects wrong audience, expired token, or tampered payload', async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = 'test-es256';
    publicJwk.use = 'sig';

    const now = 1_800_000_000;
    const header = { alg: 'ES256', kid: 'test-es256', typ: 'JWT' };
    const payload = {
      iss: 'https://token.actions.githubusercontent.com',
      sub: 'repo:acme/evals:ref:refs/heads/main',
      aud: 'https://auth.kilo.ai',
      exp: now + 300,
      iat: now,
    };

    const signingInput = `${jsonToBase64Url(header)}.${jsonToBase64Url(payload)}`;
    const sigBuffer = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    const jwt = `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;

    const verified = await verifyExternalOidcJwt(
      jwt,
      { keys: [publicJwk] },
      {
        issuer: 'https://token.actions.githubusercontent.com',
        audience: 'https://auth.kilo.ai',
        nowSeconds: now,
      }
    );
    expect(verified?.payload.sub).toBe('repo:acme/evals:ref:refs/heads/main');

    // Wrong audience
    expect(
      await verifyExternalOidcJwt(
        jwt,
        { keys: [publicJwk] },
        {
          issuer: 'https://token.actions.githubusercontent.com',
          audience: 'https://wrong.example.com',
          nowSeconds: now,
        }
      )
    ).toBeNull();

    // Expired
    expect(
      await verifyExternalOidcJwt(
        jwt,
        { keys: [publicJwk] },
        {
          issuer: 'https://token.actions.githubusercontent.com',
          audience: 'https://auth.kilo.ai',
          nowSeconds: now + 400,
        }
      )
    ).toBeNull();

    // Tampered payload
    const tamperedPayload = jsonToBase64Url({
      ...payload,
      sub: 'repo:attacker/repo:ref:refs/heads/main',
    });
    const tamperedJwt = `${jsonToBase64Url(header)}.${tamperedPayload}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;
    expect(
      await verifyExternalOidcJwt(
        tamperedJwt,
        { keys: [publicJwk] },
        {
          issuer: 'https://token.actions.githubusercontent.com',
          audience: 'https://auth.kilo.ai',
          nowSeconds: now,
        }
      )
    ).toBeNull();
  });

  it('allows query parameters on jwks_uri while rejecting them on issuer URLs', () => {
    const queryJwks = 'https://login.microsoftonline.com/common/discovery/v2.0/keys?appid=123';
    expect(isAllowedOidcHttpsUrl(queryJwks)).toBeNull();
    expect(isAllowedOidcJwksUrl(queryJwks)).not.toBeNull();
    expect(isAllowedOidcJwksUrl('https://169.254.169.254/keys?v=1')).toBeNull();
  });

  it('decodes unverified iss safely when JWT payload contains non-ASCII UTF-8 characters', () => {
    const token = `${jsonToBase64Url({ alg: 'RS256', typ: 'JWT' })}.${jsonToBase64Url({
      iss: 'https://accounts.google.com/',
      name: 'Café 🚀 日本語',
    })}.sig`;
    expect(decodeUnverifiedOidcIssuer(token)).toBe('https://accounts.google.com');
  });

  it('matches nested dot-path, boolean, numeric, and array claims safely', () => {
    const payload = {
      email_verified: true,
      project_number: 42,
      groups: ['devs', 'admins'],
      google: { compute_engine: { project_id: 'prod-123' } },
      'kubernetes.io/serviceaccount/namespace': 'payments',
    };
    expect(
      matchOidcExtraClaims(
        {
          email_verified: 'true',
          project_number: '42',
          groups: 'admins',
          'google.compute_engine.project_id': 'prod-123',
          'kubernetes.io/serviceaccount/namespace': 'payments',
        },
        payload
      )
    ).toBe(true);
    expect(matchOidcExtraClaims({ groups: 'root' }, payload)).toBe(false);
    const protoClaims = Object.fromEntries([['__proto__', 'polluted']]);
    const payloadWithOwnProto = Object.fromEntries([['__proto__', 'polluted']]);
    expect(matchOidcExtraClaims(protoClaims, payloadWithOwnProto)).toBe(false);
    expect(matchOidcExtraClaims({ toString: String(Object.prototype.toString) }, payload)).toBe(
      false
    );
    expect(matchOidcExtraClaims({ 'google.constructor': String(Object) }, payload)).toBe(false);
  });

  it('verifies ES384-signed OIDC JWTs', async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = 'es384-1';
    publicJwk.use = 'sig';
    publicJwk.alg = 'ES384';

    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'ES384', typ: 'JWT', kid: 'es384-1' };
    const payload = {
      iss: 'https://vault.example.com/v1/identity/oidc',
      sub: 'worker-prod',
      aud: 'https://uts.kiloapps.io',
      iat: now,
      exp: now + 300,
    };
    const signingInput = `${jsonToBase64Url(header)}.${jsonToBase64Url(payload)}`;
    const sigBuffer = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-384' },
      keyPair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    const jwt = `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;

    const verified = await verifyExternalOidcJwt(
      jwt,
      { keys: [publicJwk] },
      {
        issuer: 'https://vault.example.com/v1/identity/oidc',
        audience: 'https://uts.kiloapps.io',
        nowSeconds: now,
      }
    );
    expect(verified).not.toBeNull();
    expect(verified?.header.alg).toBe('ES384');
    expect(verified?.payload.sub).toBe('worker-prod');
  });
});

const BASE_TIME = Date.parse('2026-12-17T12:00:00.000Z');
let policyCounter = 0;
function uniquePolicyId(): string {
  policyCounter += 1;
  return `00000000-0000-4000-8000-${String(policyCounter).padStart(12, '0')}`;
}

type CompiledUpdate = { sql: string; params: unknown[]; setSql: string };
type FakeResult = Record<string, unknown>[] | Promise<Record<string, unknown>[]>;

function createFakeStore() {
  const dialect = new PgDialect();
  const updates: CompiledUpdate[] = [];
  const selects: CompiledUpdate[] = [];
  const fake = {
    updates,
    selects,
    updateResult: (() => [{ id: 'policy' }]) as () => FakeResult,
    selectResult: ((_sql?: string) => [{ id: 'policy' }]) as (sql?: string) => FakeResult,
    store: undefined as unknown as IdentityStore,
  };

  const runUpdate = async (setValues: Record<string, unknown>, condition: SQL) => {
    const compiledWhere = dialect.sqlToQuery(condition);
    const setValue = setValues.lastUsedAt;
    const setSql =
      setValue !== null && typeof setValue === 'object'
        ? dialect.sqlToQuery(setValue as SQL).sql
        : String(setValue);
    updates.push({ sql: compiledWhere.sql, params: compiledWhere.params, setSql });
    return fake.updateResult();
  };

  const runSelect = async (condition: SQL) => {
    const compiled = dialect.sqlToQuery(condition);
    selects.push({ sql: compiled.sql, params: compiled.params, setSql: '' });
    return fake.selectResult(compiled.sql);
  };

  const db = {
    update(_table: unknown) {
      let setValues: Record<string, unknown> = {};
      let condition: SQL | undefined;
      const builder = {
        set(values: Record<string, unknown>) {
          setValues = values;
          return builder;
        },
        where(where: SQL) {
          condition = where;
          return builder;
        },
        returning() {
          return runUpdate(setValues, condition as SQL);
        },
      };
      return builder;
    },
    select(_fields: unknown) {
      let condition: SQL | undefined;
      const builder = {
        from(_table: unknown) {
          return builder;
        },
        where(where: SQL) {
          condition = where;
          return builder;
        },
        then(
          onFulfilled?: (value: Record<string, unknown>[]) => unknown,
          onRejected?: (reason: unknown) => unknown
        ) {
          return runSelect(condition as SQL).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };

  fake.store = {
    drizzle: async <Result>(work: (client: typeof db) => PromiseLike<Result>) => work(db),
    transaction: async <Result>(work: (client: typeof db) => PromiseLike<Result>) => work(db),
  } as unknown as IdentityStore;
  return fake;
}

describe('OIDC trust policy last_used_at throttling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearOidcJwksCache();
  });

  it('updates last_used_at with a conditional one-hour SQL predicate on first use', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const policyId = uniquePolicyId();

    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);

    expect(fake.updates).toHaveLength(1);
    expect(fake.selects).toHaveLength(0);
    const update = fake.updates[0];
    expect(update.sql.toLowerCase()).toContain("interval '1 hour'");
    expect(update.sql.toLowerCase()).toContain('is null');
    expect(update.sql).toContain('last_used_at');
    expect(update.sql).toContain('status');
    expect(update.setSql).toContain('now()');
  });

  it('skips the UPDATE within the hour and re-verifies active status with a SELECT', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const policyId = uniquePolicyId();

    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);
    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);

    expect(fake.updates).toHaveLength(1);
    expect(fake.selects).toHaveLength(1);
    expect(fake.selects[0].sql).toContain('status');
  });

  it('skips the UPDATE when the caller supplies a recent lastUsedAt', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    fake.updateResult = () => [];
    const policyId = uniquePolicyId();

    await expect(
      touchOidcPolicyLastUsed(fake.store, policyId, new Date(BASE_TIME).toISOString())
    ).resolves.toBe(true);

    expect(fake.updates).toHaveLength(0);
    expect(fake.selects).toHaveLength(1);
  });

  it('updates when the supplied lastUsedAt is stale or unparseable', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const staleId = uniquePolicyId();
    const malformedId = uniquePolicyId();

    await expect(
      touchOidcPolicyLastUsed(
        fake.store,
        staleId,
        new Date(BASE_TIME - OIDC_POLICY_TOUCH_INTERVAL_MS - 1).toISOString()
      )
    ).resolves.toBe(true);
    await expect(touchOidcPolicyLastUsed(fake.store, malformedId, 'not-a-timestamp')).resolves.toBe(
      true
    );

    expect(fake.updates).toHaveLength(2);
    expect(fake.selects).toHaveLength(0);
    expect(isOidcPolicyTouchDue(null, BASE_TIME)).toBe(true);
    expect(isOidcPolicyTouchDue(new Date(BASE_TIME - 1_000).toISOString(), BASE_TIME)).toBe(false);
  });

  it('updates again once an hour has elapsed since the cached touch', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const policyId = uniquePolicyId();

    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);
    nowSpy.mockReturnValue(BASE_TIME + OIDC_POLICY_TOUCH_INTERVAL_MS + 1);
    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);

    expect(fake.updates).toHaveLength(2);
    expect(fake.selects).toHaveLength(0);
  });

  it('does not extend the throttle window when the supplied lastUsedAt is mid-window', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const policyId = uniquePolicyId();
    const usedAt = new Date(
      BASE_TIME - OIDC_POLICY_TOUCH_INTERVAL_MS + 5 * 60 * 1000
    ).toISOString();

    await expect(touchOidcPolicyLastUsed(fake.store, policyId, usedAt)).resolves.toBe(true);
    expect(fake.updates).toHaveLength(0);
    expect(fake.selects).toHaveLength(1);

    nowSpy.mockReturnValue(BASE_TIME + 6 * 60 * 1000);
    await expect(touchOidcPolicyLastUsed(fake.store, policyId, usedAt)).resolves.toBe(true);
    expect(fake.updates).toHaveLength(1);
    expect(fake.selects).toHaveLength(1);
  });

  it('returns false when an uncached conditional UPDATE affects zero rows for a revoked policy', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    fake.updateResult = () => [];
    fake.selectResult = () => [];
    const policyId = uniquePolicyId();

    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(false);
    expect(fake.updates).toHaveLength(1);
    expect(fake.selects).toHaveLength(1);
  });

  it('falls back to a SELECT when the conditional UPDATE affects zero rows', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    fake.updateResult = () => [];
    const policyId = uniquePolicyId();

    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);

    expect(fake.updates).toHaveLength(1);
    expect(fake.selects).toHaveLength(1);
    expect(fake.selects[0].sql).toContain('status');
  });

  it('returns false on revocation and invalidates the cached touch', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const policyId = uniquePolicyId();
    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);

    fake.updateResult = () => [];
    fake.selectResult = () => [];
    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(false);
    expect(fake.updates).toHaveLength(1);

    fake.updateResult = () => [{ id: policyId }];
    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);
    expect(fake.updates).toHaveLength(2);
  });

  it('invalidates the cache when revokeOidcTrustPolicy succeeds', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const policyId = uniquePolicyId();

    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);
    await expect(revokeOidcTrustPolicy(fake.store, 'org-1', policyId, 'user-1')).resolves.toBe(
      true
    );
    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);

    expect(fake.updates).toHaveLength(3);
    expect(fake.selects).toHaveLength(0);
  });

  it('bounds its memory and evicts the oldest entry', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const ids = Array.from({ length: OIDC_POLICY_TOUCH_MEMORY + 1 }, () => uniquePolicyId());

    for (const id of ids) {
      await expect(touchOidcPolicyLastUsed(fake.store, id)).resolves.toBe(true);
    }
    expect(fake.updates).toHaveLength(OIDC_POLICY_TOUCH_MEMORY + 1);

    await expect(touchOidcPolicyLastUsed(fake.store, ids[0])).resolves.toBe(true);
    expect(fake.updates).toHaveLength(OIDC_POLICY_TOUCH_MEMORY + 2);
  });

  it('rolls back the cache reservation when the UPDATE fails', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(BASE_TIME);
    const fake = createFakeStore();
    const policyId = uniquePolicyId();
    fake.updateResult = () => {
      throw new Error('database unavailable');
    };

    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).rejects.toThrow(
      'database unavailable'
    );

    fake.updateResult = () => [{ id: policyId }];
    await expect(touchOidcPolicyLastUsed(fake.store, policyId)).resolves.toBe(true);
    expect(fake.updates).toHaveLength(2);
  });

  it('uses the matched policy lastUsedAt in exchangeWorkloadOidcToken and rejects revoked policies', async () => {
    const fake = createFakeStore();
    const policyId = uniquePolicyId();
    const issuer = `https://issuer-${policyId}.example.com`;
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = `kid-${policyId}`;
    publicJwk.use = 'sig';

    const nowSeconds = Math.floor(Date.now() / 1000);
    const header = { alg: 'ES256', kid: publicJwk.kid, typ: 'JWT' };
    const payload = {
      iss: issuer,
      sub: 'repo:acme/app:ref:refs/heads/main',
      aud: 'https://uts.kiloapps.io',
      iat: nowSeconds,
      exp: nowSeconds + 300,
    };
    const signingInput = `${jsonToBase64Url(header)}.${jsonToBase64Url(payload)}`;
    const sigBuffer = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    const subjectToken = `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;

    const policyRow = {
      id: policyId,
      orgId: 'org-1',
      botUserId: 'bot-sa-1',
      name: 'test policy',
      issuer,
      audience: null,
      subjectPattern: 'repo:acme/*',
      extraClaims: {},
      maxTtlSeconds: 300,
      status: 'active',
      createdBy: 'user-1',
      createdAt: new Date(BASE_TIME).toISOString(),
      lastUsedAt: new Date().toISOString(),
      revokedAt: null,
    };
    fake.selectResult = () => [policyRow];

    const fetcher = (async (url: string | URL | Request) => {
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: `${issuer}/jwks.json` }), { status: 200 });
      }
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }) as typeof fetch;

    const params = {
      store: fake.store,
      utsIssuer: 'https://uts.kiloapps.io',
      request: {
        subjectToken,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
        serviceAccountId: 'bot-sa-1',
      },
      signInferenceToken: async () => 'inference-token',
      isServiceAccountActive: async () => true,
      fetchImpl: fetcher,
    };

    const result = await exchangeWorkloadOidcToken(params);
    expect(result.ok).toBe(true);
    expect(fake.updates).toHaveLength(0);
    expect(fake.selects).toHaveLength(2);

    fake.selectResult = sql => (sql?.includes('bot_user_id') ? [policyRow] : []);
    const revoked = await exchangeWorkloadOidcToken(params);
    expect(revoked).toMatchObject({
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'OIDC trust policy is no longer active',
    });
  });
});
