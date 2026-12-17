import { afterEach, describe, expect, it } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { IdentityStore } from '../../src/db/client';
import {
  isValidOidcSubjectPattern,
  matchOidcExtraClaims,
  matchOidcSubject,
} from '../../src/oidc-exchange/match';
import {
  clearOidcJwksCache,
  fetchIssuerJwks,
  isAllowedOidcHttpsUrl,
  isAllowedOidcJwksUrl,
  type JwkKey,
} from '../../src/oidc-exchange/ssrf-jwks';
import { listOidcPoliciesForOrg } from '../../src/oidc-exchange/store';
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

function capturingOidcStore(rows: Record<string, unknown>[]) {
  const dialect = new PgDialect();
  const compiled = { sql: '', params: [] as unknown[] };
  const store = {
    async drizzle<Result>(work: (db: unknown) => PromiseLike<Result>): Promise<Result> {
      let condition: SQL | undefined;
      const query = {
        select: () => query,
        from: () => query,
        where(where: SQL) {
          condition = where;
          return query;
        },
        orderBy(order: SQL) {
          if (condition === undefined) throw new Error('expected a WHERE clause');
          const whereQuery = dialect.sqlToQuery(condition);
          const orderQuery = dialect.sqlToQuery(order);
          compiled.sql = `${whereQuery.sql} ORDER BY ${orderQuery.sql}`;
          compiled.params = [...whereQuery.params, ...orderQuery.params];
          return Promise.resolve(rows);
        },
      };
      return work({ select: () => query });
    },
  };
  return { store: store as unknown as IdentityStore, compiled };
}

function oidcPolicyRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'policy-1',
    orgId: 'org-1',
    botUserId: 'bot-sa-1',
    name: 'CI',
    issuer: 'https://issuer.example.com',
    audience: 'https://uts.example.com',
    subjectPattern: 'repo:acme/*',
    extraClaims: { repository_id: '123' },
    maxTtlSeconds: 600,
    createdBy: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    revokedAt: null,
    revokedBy: null,
    lastUsedAt: null,
    status: 'active',
    ...overrides,
  };
}

describe('OIDC trust policy listing SQL', () => {
  it('filters active policies for an org in SQL without a bot filter when botUserId is absent', async () => {
    const { store, compiled } = capturingOidcStore([oidcPolicyRow()]);
    const policies = await listOidcPoliciesForOrg(store, 'org-1');
    expect(compiled.sql).toMatch(/"oidc_trust_policies"\."org_id" = \$\d+/);
    expect(compiled.sql).toMatch(/"oidc_trust_policies"\."status" = 'active'/);
    expect(compiled.sql).not.toContain('bot_user_id');
    expect(compiled.sql).toMatch(/ORDER BY "uts"\."oidc_trust_policies"\."created_at" desc/);
    expect(compiled.params).toEqual(['org-1']);
    expect(policies).toHaveLength(1);
    expect(policies[0]).toMatchObject({
      id: 'policy-1',
      orgId: 'org-1',
      status: 'active',
    });
    expect(policies[0]?.extraClaims).toEqual({ repository_id: '123' });
  });

  it('adds the bot_user_id predicate when botUserId is present and omits it when empty', async () => {
    const withBot = capturingOidcStore([]);
    await listOidcPoliciesForOrg(withBot.store, 'org-1', 'bot-sa-1');
    expect(withBot.compiled.sql).toMatch(/"oidc_trust_policies"\."org_id" = \$\d+/);
    expect(withBot.compiled.sql).toMatch(/"oidc_trust_policies"\."status" = 'active'/);
    expect(withBot.compiled.sql).toMatch(/"oidc_trust_policies"\."bot_user_id" = \$\d+/);
    expect(withBot.compiled.sql).toMatch(
      /ORDER BY "uts"\."oidc_trust_policies"\."created_at" desc/
    );
    expect(withBot.compiled.params).toEqual(['org-1', 'bot-sa-1']);

    const emptyBot = capturingOidcStore([]);
    await listOidcPoliciesForOrg(emptyBot.store, 'org-1', '');
    expect(emptyBot.compiled.sql).not.toContain('bot_user_id');
    expect(emptyBot.compiled.params).toEqual(['org-1']);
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
