import type * as StsContracts from '@kilocode/sts-contracts';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  UTS_MULTI_TENANT_OIDC_PINNING,
} from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { drizzle } from 'drizzle-orm/node-postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import {
  type StoredOidcTrustPolicy,
  clearOidcPolicyTouchCache,
  listOidcPoliciesForOrg,
  prepareOidcTrustPolicyInput,
  revokeOidcTrustPolicy,
  touchOidcPolicyAndConsumeReplay,
  touchOidcPolicyLastUsed,
  validateMultiTenantSubjectPinning,
} from '../../src/oidc-exchange/store';
import {
  isValidOidcSubjectPattern,
  matchOidcExtraClaims,
  matchOidcSubject,
} from '../../src/oidc-exchange/match';
import {
  clearOidcJwksCache,
  fetchIssuerJwksWithStatus,
  isAllowedOidcHttpsUrl,
  isAllowedOidcJwksUrl,
  type JwkKey,
} from '../../src/oidc-exchange/ssrf-jwks';
import {
  WORKLOAD_OIDC_ALLOWED_SCOPE,
  WORKLOAD_OIDC_AUDIENCE,
  exchangeWorkloadOidcToken,
  mintForTrustPolicies,
  policyAllowsWorkloadScope,
} from '../../src/oidc-exchange/endpoint';
import { handleWorkloadOidcGrant } from '../../src/oidc-exchange/http-handler';
import { parseOidcScopeClaim } from '../../src/oidc-exchange/scopes';
import { paramsOf } from '../../src/oauth/params';
import { parseTraceContext, runWithTraceContext } from '../../src/trace';
import {
  decodeUnverifiedOidcIssuer,
  verifyExternalOidcJwt,
  verifyExternalOidcJwtDetailed,
} from '../../src/oidc-exchange/verify-jwt';

const scopeLifetimeOverrides = vi.hoisted(() => new Map<string, number>());

// Distinct per-scope lifetimes prove mintForTrustPolicies reads the shared scope registry instead
// of keeping its own hardcoded workload OIDC maximum lifetime.
vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return {
    ...actual,
    utsScopeEntry: (scope: string) => {
      const entry = actual.utsScopeEntry(scope);
      if (!entry) return entry;
      const maxLifetimeSeconds = scopeLifetimeOverrides.get(scope);
      return maxLifetimeSeconds === undefined ? entry : { ...entry, maxLifetimeSeconds };
    },
  };
});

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

describe('GitHub Actions subject pinning', () => {
  const issuer = 'https://token.actions.githubusercontent.com';
  const claims = { repository_owner_id: '1234', repository_id: '5678' };

  it.each([
    'repo:acme/app:ref:refs/heads/main',
    'repo:acme/app:*',
    'repo:acme@1234/app@5678:ref:refs/heads/main',
    'repo:acme@1234/app@5678:*',
    'repo:acme@1234/app:ref:refs/heads/main',
    'repo:acme/app@5678:ref:refs/heads/main',
  ])('accepts %s', subject => {
    expect(validateMultiTenantSubjectPinning(issuer, subject, claims)).toBe(true);
  });

  it.each([
    ['another owner id', 'repo:acme@9999/app@5678:*'],
    ['another repository id', 'repo:acme@1234/app@9999:*'],
    ['swapped ids', 'repo:acme@5678/app@1234:*'],
    ['an owner id prefix', 'repo:acme@123/app@5678:*'],
    ['a wildcard repository', 'repo:acme/*:ref:refs/heads/main'],
    ['a wildcard owner id', 'repo:acme@*/app@5678:*'],
    ['a wildcard repository id', 'repo:acme@1234/app@*:*'],
    ['a wildcard after an id', 'repo:acme@1234*/app@5678:*'],
    ['an empty id', 'repo:acme@/app@5678:*'],
    ['a non-numeric id', 'repo:acme@acme/app@5678:*'],
    ['no context separator', 'repo:acme@1234/app@5678*'],
  ])('refuses %s', (_name, subject) => {
    expect(validateMultiTenantSubjectPinning(issuer, subject, claims)).toBe(false);
  });

  it('still requires both pinned claims next to an immutable subject', () => {
    const subject = 'repo:acme@1234/app@5678:*';
    expect(validateMultiTenantSubjectPinning(issuer, subject, {})).toBe(false);
    expect(validateMultiTenantSubjectPinning(issuer, subject, { repository_id: '5678' })).toBe(
      false
    );
  });

  it('prepares an immutable subject and refuses mismatched ids', () => {
    const input = {
      orgId: '11111111-1111-4111-8111-111111111111',
      botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
      name: 'ci',
      issuer,
      subjectPattern: 'repo:acme@1234/app@5678:ref:refs/heads/main',
      extraClaims: claims,
      createdBy: 'u1',
    };
    expect(prepareOidcTrustPolicyInput(input)).toMatchObject({
      issuer,
      subjectPattern: input.subjectPattern,
    });
    expect(() =>
      prepareOidcTrustPolicyInput({
        ...input,
        extraClaims: { ...claims, repository_owner_id: '9999' },
      })
    ).toThrow(/tenant-pinned subject pattern/);
  });
});

describe('shared multi-tenant OIDC issuer pinning contract', () => {
  const subjects = {
    github: 'repo:acme/app:ref:refs/heads/main',
    gitlab: 'project_path:acme/app:ref_type:branch:ref:main',
    google: '109876543210987654321',
    terraform: 'organization:acme:project:app:workspace:prod:run_phase:apply',
  } as const;

  it.each(Object.entries(UTS_MULTI_TENANT_OIDC_PINNING))(
    'enforces %s issuer and required claims',
    (key, pinning) => {
      const subject = subjects[key as keyof typeof subjects];
      const requiredClaims = [
        ...(pinning.requiredNumericClaims ?? []),
        ...(pinning.requiredNonEmptyClaims ?? []),
      ];
      const claims = Object.fromEntries(requiredClaims.map(claim => [claim, '12345']));
      expect(validateMultiTenantSubjectPinning(pinning.issuer, subject, claims)).toBe(true);
      for (const claim of requiredClaims) {
        const missing = { ...claims };
        delete missing[claim];
        expect(validateMultiTenantSubjectPinning(pinning.issuer, subject, missing)).toBe(false);
        expect(
          validateMultiTenantSubjectPinning(pinning.issuer, subject, { ...claims, [claim]: '' })
        ).toBe(false);
      }
    }
  );
});

describe('SSRF-safe OIDC URL validation and JWKS fetching', () => {
  afterEach(() => {
    vi.useRealTimers();
    clearOidcJwksCache();
    vi.restoreAllMocks();
  });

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

  it.each([
    'https://idp.example.com?',
    'https://idp.example.com#',
    'https://idp.example.com?#',
    'https://idp.example.com/issuer?',
    'https://idp.example.com/issuer#',
    'https://idp.example.com/issuer?#',
  ])('rejects issuer URL with bare query or fragment marker %s', issuer => {
    expect(isAllowedOidcHttpsUrl(issuer)).toBeNull();
  });

  it.each([
    'https://idp.example.com#',
    'https://idp.example.com?#',
    'https://idp.example.com/jwks#',
    'https://idp.example.com/jwks?v=1#',
    'https://idp.example.com/jwks?v=1?#',
  ])('rejects jwks_uri with a bare fragment marker %s', jwksUri => {
    expect(isAllowedOidcJwksUrl(jwksUri)).toBeNull();
  });

  it('accepts valid issuer and jwks_uri URLs without bare delimiters', () => {
    expect(isAllowedOidcHttpsUrl('https://idp.example.com')).not.toBeNull();
    expect(isAllowedOidcHttpsUrl('https://idp.example.com/issuer/')).not.toBeNull();
    expect(isAllowedOidcJwksUrl('https://idp.example.com/jwks?v=1')).not.toBeNull();
  });

  it.each(['https://idp.example.com?', 'https://idp.example.com#', 'https://idp.example.com?#'])(
    'rejects issuer %s before fetching discovery',
    async issuer => {
      let calls = 0;
      const fetcher = (async () => {
        calls += 1;
        return Response.json({});
      }) as typeof fetch;
      await expect(fetchIssuerJwksWithStatus(issuer, { fetcher })).rejects.toThrow(
        /public HTTPS URL/
      );
      expect(calls).toBe(0);
    }
  );

  it('fetches discovery + JWKS and caches per issuer', async () => {
    let calls = 0;
    const fetcher = (async (url: string | URL | Request) => {
      calls += 1;
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return Response.json({
          issuer: 'https://idp.example.com',
          jwks_uri: 'https://idp.example.com/jwks.json',
        });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const fetchAt = (now: number) =>
      fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => now });
    const first = await fetchAt(1_000);
    expect(first.jwks.keys).toHaveLength(1);
    expect(calls).toBe(2);

    const second = await fetchAt(2_000);
    expect(second.jwks.keys).toHaveLength(1);
    expect(second.issuer).toBe('https://idp.example.com');
    expect(calls).toBe(2);
  });

  const discoveryFetcher = (issuer: unknown) => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      return url.includes('/.well-known/')
        ? Response.json({ issuer, jwks_uri: 'https://idp.example.com/jwks' })
        : Response.json({ keys: [{ kty: 'RSA', kid: 'k1' }] });
    }) as typeof fetch;
    return { fetcher, urls };
  };

  it.each([
    ['a missing issuer', undefined, /missing issuer/],
    ['a non-string issuer', 42, /missing issuer/],
    ['another host', 'https://evil.example.com', /does not match/],
    ['another path', 'https://idp.example.com/other', /does not match/],
    ['a bare query marker', 'https://idp.example.com/tenant?', /does not match/],
    ['a bare fragment marker', 'https://idp.example.com/tenant#', /does not match/],
    ['another path case', 'https://idp.example.com/TENANT', /does not match/],
    ['another scheme', 'http://idp.example.com/tenant', /does not match/],
  ])('refuses a discovery document with %s before fetching keys', async (_name, issuer, error) => {
    for (const metadata of ['openid-configuration', 'ssf-configuration'] as const) {
      const { fetcher, urls } = discoveryFetcher(issuer);
      await expect(
        fetchIssuerJwksWithStatus('https://idp.example.com/tenant', { fetcher, metadata })
      ).rejects.toThrow(error);
      expect(urls).toHaveLength(1);
    }
  });

  it.each([
    'https://idp.example.com/tenant',
    'https://idp.example.com/tenant/',
    'https://IDP.example.com/tenant',
    'https://idp.example.com:443/tenant',
  ])('accepts and preserves the declared issuer %s', async issuer => {
    const { fetcher } = discoveryFetcher(issuer);
    const result = await fetchIssuerJwksWithStatus('https://idp.example.com/tenant', { fetcher });
    expect(result.issuer).toBe(issuer);
  });

  it('rejects a discovery document pointing jwks_uri to an internal/IP host', async () => {
    const fetcher = (async () =>
      Response.json({
        issuer: 'https://evil.example.com',
        jwks_uri: 'https://169.254.169.254/jwks',
      })) as typeof fetch;

    await expect(
      fetchIssuerJwksWithStatus('https://evil.example.com', { fetcher })
    ).rejects.toThrow(/public HTTPS URL/);
  });

  it('refuses HTTP 3xx redirects on discovery or JWKS fetch', async () => {
    const fetcher = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data' },
      })) as typeof fetch;

    await expect(
      fetchIssuerJwksWithStatus('https://redirect.example.com', { fetcher })
    ).rejects.toThrow(/refused redirect HTTP 302/);
  });

  it('does not let a failed discovery fetch overwrite a concurrent successful discovery', async () => {
    const now = 10_000;
    const firstDiscovery = Promise.withResolvers<Response>();
    const firstStarted = Promise.withResolvers<void>();
    const first = fetchIssuerJwksWithStatus('https://idp.example.com', {
      now: () => now,
      fetcher: (async () => {
        firstStarted.resolve();
        return await firstDiscovery.promise;
      }) as typeof fetch,
    });
    await firstStarted.promise;
    // Clear the in-flight leader so this request observes the update race directly.
    clearOidcJwksCache();

    const secondFetcher = (async (url: string | URL | Request) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      return target.includes('/.well-known/')
        ? Response.json({
            issuer: 'https://idp.example.com',
            jwks_uri: 'https://idp.example.com/jwks.json',
          })
        : Response.json({ keys: [{ kty: 'RSA', kid: 'k1' }] });
    }) as typeof fetch;
    await expect(
      fetchIssuerJwksWithStatus('https://idp.example.com', {
        now: () => now,
        fetcher: secondFetcher,
      })
    ).resolves.toMatchObject({ issuer: 'https://idp.example.com' });

    firstDiscovery.reject(new Error('discovery down'));
    await expect(first).rejects.toThrow('discovery down');

    const unexpected = vi.fn(async () => {
      throw new Error('unexpected fetch');
    });
    await expect(
      fetchIssuerJwksWithStatus('https://idp.example.com', {
        now: () => now,
        fetcher: unexpected as unknown as typeof fetch,
      })
    ).resolves.toMatchObject({ issuer: 'https://idp.example.com' });
    expect(unexpected).not.toHaveBeenCalled();
  });

  it('keeps freshly fetched discovery metadata valid when the JWKS refresh fails', async () => {
    const key = { kty: 'RSA', kid: 'k1' };
    let now = 1_000;
    let failJwks = false;
    const urls: string[] = [];
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      urls.push(url);
      if (url.includes('/.well-known/')) {
        return Response.json({
          issuer: 'https://idp.example.com',
          jwks_uri: 'https://idp.example.com/jwks.json',
        });
      }
      if (failJwks) return new Response('down', { status: 503 });
      return Response.json({ keys: [key] });
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => now });
    now += 5 * 60 * 1000 + 1_000;
    failJwks = true;
    await expect(
      fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => now })
    ).rejects.toThrow();
    const discoveryCalls = () =>
      urls.filter(url => url.includes('/.well-known/openid-configuration')).length;
    expect(discoveryCalls()).toBe(1);

    now += 31_000;
    failJwks = false;
    const refreshed = await fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => now,
    });
    expect(refreshed.jwks.keys).toEqual([key]);
    expect(refreshed.refreshed).toBe(true);
    expect(discoveryCalls()).toBe(1);
  });

  it('coalesces concurrent issuer cache misses into a single discovery and JWKS fetch', async () => {
    const key = { kty: 'RSA', kid: 'k1' };
    const discoveryStarted = Promise.withResolvers<void>();
    const releaseDiscovery = Promise.withResolvers<void>();
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const fetcher = (async (url: string | URL | Request) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        discoveryStarted.resolve();
        await releaseDiscovery.promise;
        return Response.json({
          issuer: 'https://idp.example.com',
          jwks_uri: 'https://idp.example.com/jwks.json',
        });
      }
      jwksCalls += 1;
      return Response.json({ keys: [key] });
    }) as typeof fetch;

    const leader = fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => 1_000,
    });
    await discoveryStarted.promise;
    const followers = Array.from({ length: 4 }, () =>
      fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => 1_000 })
    );
    releaseDiscovery.resolve();

    const results = await Promise.all([leader, ...followers]);
    for (const result of results) {
      expect(result.jwks.keys).toEqual([key]);
      expect(result.refreshed).toBe(true);
    }
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(1);
  });

  it('coalesces concurrent forced refreshes and preserves the post-completion cooldown', async () => {
    const initialKey = { kty: 'RSA', kid: 'k1' };
    const rotatedKeys = [initialKey, { kty: 'RSA', kid: 'k2' }];
    const now = 1_000;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    let blockRefresh = false;
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const fetcher = (async (url: string | URL | Request) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (blockRefresh) {
          refreshStarted.resolve();
          await releaseRefresh.promise;
        }
        return Response.json({
          issuer: 'https://idp.example.com',
          jwks_uri: 'https://idp.example.com/jwks.json',
        });
      }
      jwksCalls += 1;
      return Response.json({ keys: blockRefresh ? rotatedKeys : [initialKey] });
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => now });
    expect([discoveryCalls, jwksCalls]).toEqual([1, 1]);

    blockRefresh = true;
    const leader = fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      forceRefresh: true,
      now: () => now,
    });
    await refreshStarted.promise;
    const waiters = Array.from({ length: 4 }, () =>
      fetchIssuerJwksWithStatus('https://idp.example.com', {
        fetcher,
        forceRefresh: true,
        now: () => now,
      })
    );
    releaseRefresh.resolve();

    const results = await Promise.all([leader, ...waiters]);
    for (const result of results) {
      expect(result.jwks.keys).toEqual(rotatedKeys);
      expect(result.refreshed).toBe(true);
    }
    expect([discoveryCalls, jwksCalls]).toEqual([2, 2]);

    const afterCooldown = await fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      forceRefresh: true,
      now: () => now,
    });
    expect(afterCooldown.jwks.keys).toEqual(rotatedKeys);
    expect(afterCooldown.refreshed).toBe(false);
    expect([discoveryCalls, jwksCalls]).toEqual([2, 2]);
  });

  it('takes over a stalled discovery leader and preserves the new slot when the stale leader settles', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    // The stale leader fails at fake time 111_000, arming a negative cache until 141_000.
    // Takeover callers run on a cache clock past that window so they still exercise coalescing.
    const cacheNow = 200_000;
    const key = { kty: 'RSA', kid: 'k1' };
    const staleStarted = Promise.withResolvers<void>();
    const staleDiscovery = Promise.withResolvers<Response>();
    const takeoverStarted = Promise.withResolvers<void>();
    const takeoverDiscovery = Promise.withResolvers<Response>();
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          staleStarted.resolve();
          return await staleDiscovery.promise;
        }
        if (discoveryCalls === 2) {
          takeoverStarted.resolve();
          return await takeoverDiscovery.promise;
        }
        throw new Error('unexpected discovery refetch');
      }
      jwksCalls += 1;
      return Response.json({ keys: [key] });
    }) as typeof fetch;

    const staleLeader = fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher });
    await staleStarted.promise;
    await vi.advanceTimersByTimeAsync(500);
    const takeoverLeader = fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => cacheNow,
    });
    // The follower takes over once the leader is eleven seconds old, before its own join deadline.
    await vi.advanceTimersByTimeAsync(10_499);
    expect(discoveryCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(discoveryCalls).toBe(2);
    await takeoverStarted.promise;

    type FollowerState = {
      settled: 'resolved' | 'rejected' | null;
      result: Awaited<ReturnType<typeof fetchIssuerJwksWithStatus>> | null;
      error?: unknown;
    };
    const trackFollower = () => {
      const state: FollowerState = { settled: null, result: null };
      const promise = fetchIssuerJwksWithStatus('https://idp.example.com', {
        fetcher,
        now: () => cacheNow,
      });
      const settlement = promise.then(
        result => {
          state.settled = 'resolved';
          state.result = result;
        },
        error => {
          state.settled = 'rejected';
          state.error = error;
        }
      );
      return { state, settlement };
    };

    const waitingFollower = trackFollower();

    staleDiscovery.reject(new Error('stale discovery failed'));
    await expect(staleLeader).rejects.toThrow('stale discovery failed');

    // A follower that starts after the stale leader settles must still coalesce behind the
    // takeover leader instead of issuing another discovery request.
    const subsequentFollower = trackFollower();
    await vi.advanceTimersByTimeAsync(10);
    expect(discoveryCalls).toBe(2);
    expect(waitingFollower.state.settled).toBeNull();
    expect(subsequentFollower.state.settled).toBeNull();

    takeoverDiscovery.resolve(
      Response.json({
        issuer: 'https://idp.example.com',
        jwks_uri: 'https://idp.example.com/jwks.json',
      })
    );
    const takeoverResult = await takeoverLeader;
    for (
      let poll = 0;
      poll < 5 &&
      (waitingFollower.state.settled === null || subsequentFollower.state.settled === null);
      poll += 1
    ) {
      await vi.advanceTimersByTimeAsync(10);
    }
    await Promise.all([waitingFollower.settlement, subsequentFollower.settlement]);

    expect(takeoverResult.jwks.keys).toEqual([key]);
    expect(takeoverResult.refreshed).toBe(true);
    for (const follower of [waitingFollower, subsequentFollower]) {
      expect(follower.state.settled).toBe('resolved');
      expect(follower.state.error).toBeUndefined();
      expect(follower.state.result?.jwks.keys).toEqual([key]);
      expect(follower.state.result?.refreshed).toBe(true);
    }
    expect(discoveryCalls).toBe(2);
    expect(jwksCalls).toBe(1);
  });

  it('coalesces concurrent JWKS-only refreshes using cached discovery metadata', async () => {
    const initialKey = { kty: 'RSA', kid: 'k1' };
    const rotatedKey = { kty: 'RSA', kid: 'k2' };
    let now = 1_000;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        return Response.json({
          issuer: 'https://idp.example.com',
          jwks_uri: 'https://idp.example.com/jwks.json',
        });
      }
      jwksCalls += 1;
      if (jwksCalls === 1) return Response.json({ keys: [initialKey] });
      if (jwksCalls === 2) {
        refreshStarted.resolve();
        await releaseRefresh.promise;
      }
      return Response.json({ keys: [rotatedKey] });
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => now });
    expect([discoveryCalls, jwksCalls]).toEqual([1, 1]);

    // Expire the five-minute key set while keeping the one-hour discovery metadata valid.
    now += 5 * 60 * 1000 + 1;
    const leader = fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => now,
    });
    await refreshStarted.promise;
    expect(discoveryCalls).toBe(1);
    const followers = Array.from({ length: 4 }, () =>
      fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => now })
    );
    await Promise.resolve();
    releaseRefresh.resolve();

    const results = await Promise.all([leader, ...followers]);
    for (const result of results) {
      expect(result.jwks.keys).toEqual([rotatedKey]);
      expect(result.refreshed).toBe(true);
    }
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(2);
  });

  it('keeps slow full discovery and JWKS refreshes coalesced past upstream fetch timeouts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const key = { kty: 'RSA', kid: 'k1' };
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const discoveryStarted = Promise.withResolvers<void>();
    const jwksStarted = Promise.withResolvers<void>();
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        discoveryStarted.resolve();
        await new Promise<void>(resolve => setTimeout(resolve, 3_000));
        return Response.json({
          issuer: 'https://idp.example.com',
          jwks_uri: 'https://idp.example.com/jwks.json',
        });
      }
      jwksCalls += 1;
      jwksStarted.resolve();
      await new Promise<void>(resolve => setTimeout(resolve, 3_000));
      return Response.json({ keys: [key] });
    }) as typeof fetch;

    const leader = fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => 1_000,
    });
    await discoveryStarted.promise;
    const followers = Array.from({ length: 4 }, () =>
      fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => 1_000 })
    );

    await vi.advanceTimersByTimeAsync(2_000);
    expect([discoveryCalls, jwksCalls]).toEqual([1, 0]);
    await vi.advanceTimersByTimeAsync(1_000);
    await jwksStarted.promise;
    await vi.advanceTimersByTimeAsync(2_000);
    expect([discoveryCalls, jwksCalls]).toEqual([1, 1]);
    await vi.advanceTimersByTimeAsync(1_020);

    const results = await Promise.all([leader, ...followers]);
    for (const result of results) {
      expect(result.jwks.keys).toEqual([key]);
      expect(result.refreshed).toBe(true);
    }
    expect([discoveryCalls, jwksCalls]).toEqual([1, 1]);
  });

  it('keeps slow JWKS-only refreshes coalesced with cached discovery metadata past fetch timeout', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const initialKey = { kty: 'RSA', kid: 'k1' };
    const rotatedKey = { kty: 'RSA', kid: 'k2' };
    let cacheNow = 1_000;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    let slowRefresh = false;
    const refreshStarted = Promise.withResolvers<void>();
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        return Response.json({
          issuer: 'https://idp.example.com',
          jwks_uri: 'https://idp.example.com/jwks.json',
        });
      }
      jwksCalls += 1;
      if (!slowRefresh) return Response.json({ keys: [initialKey] });
      refreshStarted.resolve();
      await new Promise<void>(resolve => setTimeout(resolve, 4_000));
      return Response.json({ keys: [rotatedKey] });
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => cacheNow,
    });
    expect([discoveryCalls, jwksCalls]).toEqual([1, 1]);
    discoveryCalls = 0;
    jwksCalls = 0;

    cacheNow += 5 * 60 * 1000 + 1;
    slowRefresh = true;
    const leader = fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => cacheNow,
    });
    await refreshStarted.promise;
    const followers = Array.from({ length: 4 }, () =>
      fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => cacheNow })
    );

    await vi.advanceTimersByTimeAsync(2_000);
    expect([discoveryCalls, jwksCalls]).toEqual([0, 1]);
    await vi.advanceTimersByTimeAsync(2_020);

    const results = await Promise.all([leader, ...followers]);
    for (const result of results) {
      expect(result.jwks.keys).toEqual([rotatedKey]);
      expect(result.refreshed).toBe(true);
    }
    expect([discoveryCalls, jwksCalls]).toEqual([0, 1]);
  });

  it('allows one full-discovery takeover for a stalled leader and fails excess waiters fast', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const key = { kty: 'RSA', kid: 'k1' };
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const staleStarted = Promise.withResolvers<void>();
    const takeoverStarted = Promise.withResolvers<void>();
    const takeoverDiscovery = Promise.withResolvers<Response>();
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          staleStarted.resolve();
          return await new Promise<Response>(() => undefined);
        }
        if (discoveryCalls === 2) {
          takeoverStarted.resolve();
          return await takeoverDiscovery.promise;
        }
        throw new Error('unexpected discovery refetch');
      }
      jwksCalls += 1;
      return Response.json({ keys: [key] });
    }) as typeof fetch;

    const stalledLeader = fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher });
    await staleStarted.promise;
    void stalledLeader.catch(() => undefined);

    type WaiterState = {
      settled: 'resolved' | 'rejected' | null;
      result: Awaited<ReturnType<typeof fetchIssuerJwksWithStatus>> | null;
      error?: unknown;
    };
    const track = () => {
      const state: WaiterState = { settled: null, result: null };
      const promise = fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher });
      const settlement = promise.then(
        result => {
          state.settled = 'resolved';
          state.result = result;
        },
        error => {
          state.settled = 'rejected';
          state.error = error;
        }
      );
      return { state, settlement };
    };
    const waiters = Array.from({ length: 4 }, track);

    await vi.advanceTimersByTimeAsync(10_999);
    expect(discoveryCalls).toBe(1);
    expect(waiters.every(waiter => waiter.state.settled === null)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await takeoverStarted.promise;
    await vi.advanceTimersByTimeAsync(10);

    expect(discoveryCalls).toBe(2);
    const pending = waiters.filter(waiter => waiter.state.settled === null);
    const rejected = waiters.filter(waiter => waiter.state.settled === 'rejected');
    expect(pending).toHaveLength(1);
    expect(rejected).toHaveLength(3);
    for (const waiter of rejected) {
      expect(waiter.state.error).toBeInstanceOf(Error);
      expect((waiter.state.error as Error).message).toContain('in-flight refresh timed out');
    }
    const takeover = pending[0];

    takeoverDiscovery.resolve(
      Response.json({
        issuer: 'https://idp.example.com',
        jwks_uri: 'https://idp.example.com/jwks.json',
      })
    );
    await vi.advanceTimersByTimeAsync(20);
    await takeover.settlement;
    expect(takeover.state.settled).toBe('resolved');
    expect(takeover.state.result?.jwks.keys).toEqual([key]);
    expect(takeover.state.result?.refreshed).toBe(true);
    expect([discoveryCalls, jwksCalls]).toEqual([2, 1]);

    const subsequent = await fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher });
    expect(subsequent.jwks.keys).toEqual([key]);
    expect(subsequent.refreshed).toBe(false);
    expect([discoveryCalls, jwksCalls]).toEqual([2, 1]);
  });

  it('allows one JWKS-only takeover for a stalled leader while remaining waiters stay coalesced', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const initialKey = { kty: 'RSA', kid: 'k1' };
    const rotatedKey = { kty: 'RSA', kid: 'k2' };
    let cacheNow = 1_000;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    let stalled = false;
    const stalledStarted = Promise.withResolvers<void>();
    const takeoverStarted = Promise.withResolvers<void>();
    const takeoverJwks = Promise.withResolvers<Response>();
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        return Response.json({
          issuer: 'https://idp.example.com',
          jwks_uri: 'https://idp.example.com/jwks.json',
        });
      }
      jwksCalls += 1;
      if (!stalled) return Response.json({ keys: [initialKey] });
      if (jwksCalls === 2) {
        stalledStarted.resolve();
        return await new Promise<Response>(() => undefined);
      }
      takeoverStarted.resolve();
      return await takeoverJwks.promise;
    }) as typeof fetch;

    await fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => cacheNow,
    });
    expect([discoveryCalls, jwksCalls]).toEqual([1, 1]);
    cacheNow += 5 * 60 * 1000 + 1;
    stalled = true;

    const stalledLeader = fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => cacheNow,
    });
    await stalledStarted.promise;
    void stalledLeader.catch(() => undefined);

    type WaiterState = {
      settled: 'resolved' | 'rejected' | null;
      result: Awaited<ReturnType<typeof fetchIssuerJwksWithStatus>> | null;
      error?: unknown;
    };
    const track = () => {
      const state: WaiterState = { settled: null, result: null };
      const promise = fetchIssuerJwksWithStatus('https://idp.example.com', {
        fetcher,
        now: () => cacheNow,
      });
      const settlement = promise.then(
        result => {
          state.settled = 'resolved';
          state.result = result;
        },
        error => {
          state.settled = 'rejected';
          state.error = error;
        }
      );
      return { state, settlement };
    };
    const waiters = Array.from({ length: 3 }, track);

    await vi.advanceTimersByTimeAsync(5_999);
    expect(jwksCalls).toBe(2);
    expect(waiters.every(waiter => waiter.state.settled === null)).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    await takeoverStarted.promise;
    expect([discoveryCalls, jwksCalls]).toEqual([1, 3]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(jwksCalls).toBe(3);
    expect(waiters.every(waiter => waiter.state.settled === null)).toBe(true);

    takeoverJwks.resolve(Response.json({ keys: [rotatedKey] }));
    await vi.advanceTimersByTimeAsync(20);
    await Promise.all(waiters.map(waiter => waiter.settlement));
    for (const waiter of waiters) {
      expect(waiter.state.settled).toBe('resolved');
      expect(waiter.state.result?.jwks.keys).toEqual([rotatedKey]);
      expect(waiter.state.result?.refreshed).toBe(true);
    }
    expect([discoveryCalls, jwksCalls]).toEqual([1, 3]);
  });

  it('makes concurrent discovery followers observe the leader negative cache', async () => {
    const logicalNow = 1_000;
    const discoveryStarted = Promise.withResolvers<void>();
    const failDiscovery = Promise.withResolvers<Response>();
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          discoveryStarted.resolve();
          return await failDiscovery.promise;
        }
        throw new Error('unexpected discovery refetch');
      }
      jwksCalls += 1;
      return Response.json({ keys: [{ kty: 'RSA', kid: 'k1' }] });
    }) as typeof fetch;

    const leader = fetchIssuerJwksWithStatus('https://idp.example.com', {
      fetcher,
      now: () => logicalNow,
    });
    await discoveryStarted.promise;
    const followerAssertions = Array.from({ length: 3 }, () =>
      expect(
        fetchIssuerJwksWithStatus('https://idp.example.com', { fetcher, now: () => logicalNow })
      ).rejects.toThrow('OIDC issuer temporarily unavailable (cached failure)')
    );
    failDiscovery.reject(new Error('discovery unavailable'));
    await expect(leader).rejects.toThrow('discovery unavailable');
    await Promise.all(followerAssertions);
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(0);
  });

  it('evicts least-recently-used discovery metadata instead of a hot issuer', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const now = 1_000;
    const sharedJwksUri = 'https://shared-idp.example.com/jwks';
    const issuerOf = (index: number) => `https://idp-${index}.example.com`;
    let discoveryCalls = 0;
    const fetcher = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        const issuer = new URL(url).origin;
        return Response.json({ issuer, jwks_uri: sharedJwksUri });
      }
      return Response.json({ keys: [{ kty: 'RSA', kid: 'k1' }] });
    }) as typeof fetch;

    const hot = issuerOf(0);
    await fetchIssuerJwksWithStatus(hot, { fetcher, now: () => now });
    for (let index = 1; index <= 255; index++) {
      await fetchIssuerJwksWithStatus(issuerOf(index), { fetcher, now: () => now });
    }
    // Touch the first issuer so LRU keeps it while FIFO would evict it next.
    await fetchIssuerJwksWithStatus(hot, { fetcher, now: () => now });
    await fetchIssuerJwksWithStatus(issuerOf(256), { fetcher, now: () => now });
    expect(discoveryCalls).toBe(257);

    const unexpected = vi.fn(async () => {
      throw new Error('unexpected fetch');
    });
    const result = await fetchIssuerJwksWithStatus(hot, {
      fetcher: unexpected as unknown as typeof fetch,
      now: () => now,
    });
    expect(result.issuer).toBe(hot);
    expect(unexpected).not.toHaveBeenCalled();
  });
});

describe('External OIDC JWT algorithms and issuer spelling', () => {
  const issuer = 'https://idp.example.com';
  const audience = 'https://uts.kiloapps.io';

  async function signedWith(alg: string, iss = issuer) {
    const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
    const key = { ...(await exportJWK(publicKey)), kid: 'k1', use: 'sig', alg } as JwkKey;
    const token = await new SignJWT({})
      .setProtectedHeader({ alg, kid: 'k1' })
      .setIssuer(iss)
      .setSubject('svc-1')
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    return { token, jwks: { keys: [key] } };
  }

  function legacyEvents(log: { mock: { calls: unknown[][] } }): unknown[] {
    return log.mock.calls
      .map(([line]) => JSON.parse(String(line)) as { event?: string })
      .filter(entry => entry.event === 'uts.oidc.legacy_alg_used');
  }

  afterEach(() => vi.restoreAllMocks());

  it.each(['RS256', 'ES256', 'EdDSA'])('logs a verified %s token as legacy', async alg => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { token, jwks } = await signedWith(alg);
    expect((await verifyExternalOidcJwtDetailed(token, jwks, { issuer, audience })).ok).toBe(true);
    expect(legacyEvents(log)).toEqual([
      { event: 'uts.oidc.legacy_alg_used', direction: 'inbound', alg },
    ]);
  });

  it.each([
    'https://tenant-a.example.com/oidc?tenant=alpha',
    'https://tenant-b.example.com/nested/issuer?tenant=beta',
  ])(
    'logs identical bounded legacy events across distinct tenant issuer %s',
    async configuredIssuer => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { token, jwks } = await signedWith('ES256', configuredIssuer);
      const outcome = await verifyExternalOidcJwtDetailed(token, jwks, {
        issuer: configuredIssuer,
        audience,
      });
      expect(outcome.ok).toBe(true);
      const events = legacyEvents(log);
      expect(events).toEqual([
        { event: 'uts.oidc.legacy_alg_used', direction: 'inbound', alg: 'ES256' },
      ]);
      expect(events).not.toContainEqual(expect.objectContaining({ issuer: configuredIssuer }));
      expect(log.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain(
        configuredIssuer
      );
    }
  );

  it.each(['ML-DSA-87', 'ES384', 'RS384'])('accepts a %s token without the event', async alg => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { token, jwks } = await signedWith(alg);
    const outcome = await verifyExternalOidcJwtDetailed(token, jwks, { issuer, audience });
    expect(outcome).toMatchObject({ ok: true, jwt: { header: { alg } } });
    expect(legacyEvents(log)).toEqual([]);
  });

  it('logs nothing for a token that does not verify', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { token } = await signedWith('ES256');
    const { jwks } = await signedWith('ES256');
    expect((await verifyExternalOidcJwtDetailed(token, jwks, { issuer, audience })).ok).toBe(false);
    expect(legacyEvents(log)).toEqual([]);
  });

  it.each(['https://IDP.example.com', 'https://idp.example.com:443'])(
    'accepts iss %s only when the discovery document declares that spelling',
    async declaredIssuer => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { token, jwks } = await signedWith('ES384', declaredIssuer);
      expect(decodeUnverifiedOidcIssuer(token)).toBe(issuer);
      const verify = (expected: { declaredIssuer?: string }) =>
        verifyExternalOidcJwtDetailed(token, jwks, { issuer, audience, ...expected });
      expect((await verify({ declaredIssuer })).ok).toBe(true);
      expect((await verify({ declaredIssuer: issuer })).ok).toBe(false);
      expect((await verify({})).ok).toBe(false);
    }
  );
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

  it('marks only key-mismatch and signature errors as JWKS-refreshable', async () => {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = 'kid-1';
    publicJwk.use = 'sig';

    const now = 1_800_000_000;
    const sign = async (header: object, payload: object) => {
      const input = `${jsonToBase64Url(header)}.${jsonToBase64Url(payload)}`;
      const sig = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keyPair.privateKey,
        new TextEncoder().encode(input)
      );
      return `${input}.${bytesToBase64Url(new Uint8Array(sig))}`;
    };

    const expiredJwt = await sign(
      { alg: 'ES256', kid: 'kid-1', typ: 'JWT' },
      {
        iss: 'https://issuer.example.com',
        sub: 'svc-1',
        aud: 'https://uts.kiloapps.io',
        iat: now - 600,
        exp: now - 100,
      }
    );
    expect(
      await verifyExternalOidcJwtDetailed(
        expiredJwt,
        { keys: [publicJwk] },
        {
          issuer: 'https://issuer.example.com',
          audience: 'https://uts.kiloapps.io',
          nowSeconds: now,
        }
      )
    ).toEqual({ ok: false, refreshable: false });

    const wrongAudJwt = await sign(
      { alg: 'ES256', kid: 'kid-1', typ: 'JWT' },
      {
        iss: 'https://issuer.example.com',
        sub: 'svc-1',
        aud: 'https://other.example.com',
        iat: now,
        exp: now + 300,
      }
    );
    expect(
      await verifyExternalOidcJwtDetailed(
        wrongAudJwt,
        { keys: [publicJwk] },
        {
          issuer: 'https://issuer.example.com',
          audience: 'https://uts.kiloapps.io',
          nowSeconds: now,
        }
      )
    ).toEqual({ ok: false, refreshable: false });

    const unknownKidJwt = await sign(
      { alg: 'ES256', kid: 'kid-rotated', typ: 'JWT' },
      {
        iss: 'https://issuer.example.com',
        sub: 'svc-1',
        aud: 'https://uts.kiloapps.io',
        iat: now,
        exp: now + 300,
      }
    );
    expect(
      await verifyExternalOidcJwtDetailed(
        unknownKidJwt,
        { keys: [publicJwk] },
        {
          issuer: 'https://issuer.example.com',
          audience: 'https://uts.kiloapps.io',
          nowSeconds: now,
        }
      )
    ).toEqual({ ok: false, refreshable: true });
  });

  it('avoids redundant JWKS refreshes across policies, checks SA after JWKS, and maps unavailable to 503', async () => {
    clearOidcJwksCache();
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = 'k1';
    publicJwk.use = 'sig';

    const issuer = 'https://oidc-perf.example.com';
    const now = Math.floor(Date.now() / 1000);
    const makeJwt = async (aud: string, exp = now + 300) => {
      const input = `${jsonToBase64Url({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${jsonToBase64Url({
        iss: issuer,
        sub: 'repo:acme/app:main',
        aud,
        iat: now,
        exp,
      })}`;
      const sig = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keyPair.privateKey,
        new TextEncoder().encode(input)
      );
      return `${input}.${bytesToBase64Url(new Uint8Array(sig))}`;
    };

    const orgId = '11111111-1111-4111-8111-111111111111';
    const botUserId = 'bot-sa-22222222-2222-4222-8222-222222222222';
    const policyRows = [
      {
        id: 'pol-1',
        orgId,
        botUserId,
        name: 'other-aud',
        issuer,
        audience: 'https://different-aud.example.com',
        subjectPattern: 'repo:acme/*',
        extraClaims: {},
        maxTtlSeconds: 300,
        status: 'active',
        createdBy: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
        revokedAt: null,
        lastUsedAt: null,
      },
      {
        id: 'pol-2',
        orgId,
        botUserId,
        name: 'matching-aud',
        issuer,
        audience: 'https://uts.kiloapps.io',
        subjectPattern: 'repo:acme/*',
        extraClaims: {},
        maxTtlSeconds: 300,
        status: 'active',
        createdBy: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
        revokedAt: null,
        lastUsedAt: null,
      },
    ];

    const fakeDb = {
      select: () => ({ from: () => ({ where: async () => policyRows }) }),
      execute: async () => ({
        rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }],
      }),
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ id: 'pol-2' }] }),
        }),
      }),
    };
    const fakeStore = {
      drizzle: async (fn: (db: unknown) => Promise<unknown>) => fn(fakeDb),
      transaction: async (fn: (db: unknown) => Promise<unknown>) => fn(fakeDb),
    } as never;

    let fetchCount = 0;
    const jwksStarted = Promise.withResolvers<void>();
    const jwksGate = Promise.withResolvers<void>();
    const activeCalls: string[] = [];
    const fetcher = (async (url: string) => {
      fetchCount++;
      if (url.endsWith('/.well-known/openid-configuration')) {
        jwksStarted.resolve();
        await jwksGate.promise;
        return Response.json({ issuer, jwks_uri: `${issuer}/jwks` });
      }
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }) as typeof fetch;

    const validJwt = await makeJwt('https://uts.kiloapps.io');
    const pendingExchange = exchangeWorkloadOidcToken({
      store: fakeStore,
      utsIssuer: 'https://uts.kiloapps.io',
      environment: 'production',
      request: {
        subjectToken: validJwt,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
        serviceAccountId: botUserId,
      },
      isServiceAccountActive: async (org, bot) => {
        activeCalls.push(`${org}:${bot}`);
        return 'active';
      },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      fetchImpl: fetcher,
    });

    await jwksStarted.promise;
    // The service-account check is not speculative: it waits until JWKS verification matches.
    expect(activeCalls).toEqual([]);
    jwksGate.resolve();

    const minted = await pendingExchange;
    expect(minted).toMatchObject({ ok: true, accessToken: 'minted-jwt', policyId: 'pol-2' });
    expect(activeCalls).toEqual([`${orgId}:${botUserId}`]);
    // Exactly 2 fetches (discovery + JWKS), NOT 4 (wrong audience on pol-1 must NOT force-refresh).
    expect(fetchCount).toBe(2);

    // Expired JWT on warm cache triggers 0 additional fetches and never runs the SA check.
    const expiredJwt = await makeJwt('https://uts.kiloapps.io', now - 600);
    const expiredRes = await exchangeWorkloadOidcToken({
      store: fakeStore,
      utsIssuer: 'https://uts.kiloapps.io',
      environment: 'production',
      request: {
        subjectToken: expiredJwt,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
        serviceAccountId: botUserId,
      },
      isServiceAccountActive: async () => {
        throw new Error('upstream down');
      },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      fetchImpl: fetcher,
    });
    expect(expiredRes).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(fetchCount).toBe(2);

    // When Web is unavailable on a valid JWT, return retryable 503 instead of 400 invalid_grant.
    const unavailableRes = await exchangeWorkloadOidcToken({
      store: fakeStore,
      utsIssuer: 'https://uts.kiloapps.io',
      environment: 'production',
      request: {
        subjectToken: validJwt,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
        serviceAccountId: botUserId,
      },
      isServiceAccountActive: async () => 'unavailable',
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      fetchImpl: fetcher,
    });
    expect(unavailableRes).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
    });
  });

  it('requires iat on an id_token subject and accepts a plain jwt subject without iat', async () => {
    clearOidcJwksCache();
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = 'k1';
    publicJwk.use = 'sig';

    const issuer = 'https://oidc-iat.example.com';
    const utsIssuer = 'https://uts.kiloapps.io';
    const now = Math.floor(Date.now() / 1000);
    const input = `${jsonToBase64Url({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${jsonToBase64Url({
      iss: issuer,
      sub: 'repo:acme/app:main',
      aud: utsIssuer,
      exp: now + 300,
    })}`;
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.privateKey,
      new TextEncoder().encode(input)
    );
    const jwtWithoutIat = `${input}.${bytesToBase64Url(new Uint8Array(sig))}`;

    expect(
      await verifyExternalOidcJwtDetailed(
        jwtWithoutIat,
        { keys: [publicJwk] },
        { issuer, audience: utsIssuer, nowSeconds: now, requireIat: true }
      )
    ).toEqual({ ok: false, refreshable: false });
    expect(
      (
        await verifyExternalOidcJwtDetailed(
          jwtWithoutIat,
          { keys: [publicJwk] },
          { issuer, audience: utsIssuer, nowSeconds: now }
        )
      ).ok
    ).toBe(true);

    const orgId = '11111111-1111-4111-8111-111111111111';
    const botUserId = 'bot-sa-22222222-2222-4222-8222-222222222222';
    const policyRows = [
      {
        id: 'pol-1',
        orgId,
        botUserId,
        name: 'iat',
        issuer,
        audience: utsIssuer,
        subjectPattern: 'repo:acme/*',
        extraClaims: {},
        maxTtlSeconds: 300,
        status: 'active',
        createdBy: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
        revokedAt: null,
        lastUsedAt: null,
      },
    ];
    const fakeDb = {
      select: () => ({ from: () => ({ where: async () => policyRows }) }),
      execute: async () => ({
        rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }],
      }),
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ id: 'pol-1' }] }),
        }),
      }),
    };
    const fakeStore = {
      drizzle: async (fn: (db: unknown) => Promise<unknown>) => fn(fakeDb),
      transaction: async (fn: (db: unknown) => Promise<unknown>) => fn(fakeDb),
    } as never;
    const fetcher = (async (url: string) =>
      url.endsWith('/.well-known/openid-configuration')
        ? Response.json({ issuer, jwks_uri: `${issuer}/jwks` })
        : new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 })) as typeof fetch;
    const exchange = (subjectTokenType: string) =>
      exchangeWorkloadOidcToken({
        store: fakeStore,
        utsIssuer,
        environment: 'production',
        request: { subjectToken: jwtWithoutIat, subjectTokenType, serviceAccountId: botUserId },
        isServiceAccountActive: async () => 'active',
        signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
        fetchImpl: fetcher,
      });

    expect(await exchange('urn:ietf:params:oauth:token-type:id_token')).toMatchObject({
      ok: false,
      status: 400,
      error: 'invalid_grant',
    });
    expect(await exchange('urn:ietf:params:oauth:token-type:jwt')).toMatchObject({
      ok: true,
      accessToken: 'minted-jwt',
      policyId: 'pol-1',
    });
  });
});

describe('mintForTrustPolicies OIDC verification memoization', () => {
  const orgId = '11111111-1111-4111-8111-111111111111';
  const botUserId = 'bot-sa-22222222-2222-4222-8222-222222222222';
  const utsIssuer = 'https://uts.kiloapps.io';

  function makePolicy(
    overrides: Partial<StoredOidcTrustPolicy> & { id: string; issuer: string }
  ): StoredOidcTrustPolicy {
    return {
      orgId,
      botUserId,
      name: overrides.id,
      audience: null,
      subjectPattern: 'repo:acme/*',
      extraClaims: {},
      maxTtlSeconds: 300,
      status: 'active',
      createdBy: 'u1',
      createdAt: new Date(0).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      ...overrides,
    };
  }

  function fakeMintStore() {
    const db = {
      execute: async () => ({
        rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }],
      }),
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ id: 'ok' }] }),
        }),
      }),
    };
    return {
      drizzle: async (fn: (db: unknown) => Promise<unknown>) => fn(db),
      transaction: async (fn: (db: unknown) => Promise<unknown>) => fn(db),
    } as never;
  }

  async function generateSigningKey(kid: string) {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = kid;
    publicJwk.use = 'sig';
    return { keyPair, publicJwk };
  }

  async function signJwt(params: {
    keyPair: CryptoKeyPair;
    kid: string;
    issuer: string;
    subject: string;
    audience: string;
    now: number;
    ttlSeconds?: number;
    extraClaims?: Record<string, unknown>;
  }) {
    const input = `${jsonToBase64Url({
      alg: 'ES256',
      kid: params.kid,
      typ: 'JWT',
    })}.${jsonToBase64Url({
      iss: params.issuer,
      sub: params.subject,
      aud: params.audience,
      iat: params.now,
      exp: params.now + (params.ttlSeconds ?? 300),
      ...params.extraClaims,
    })}`;
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      params.keyPair.privateKey,
      new TextEncoder().encode(input)
    );
    return `${input}.${bytesToBase64Url(new Uint8Array(sig))}`;
  }

  function fetcherForJwks(
    issuer: string,
    keys: () => JwkKey[],
    onFetch?: () => void,
    declaredIssuer: () => string = () => issuer
  ) {
    let calls = 0;
    const fetcher = (async (url: string | URL | Request) => {
      calls++;
      onFetch?.();
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer: declaredIssuer(), jwks_uri: `${issuer}/jwks` });
      }
      return new Response(JSON.stringify({ keys: keys() }), { status: 200 });
    }) as typeof fetch;
    return { fetcher, getCalls: () => calls };
  }

  afterEach(() => {
    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
    vi.restoreAllMocks();
  });

  it('verifies and fetches JWKS once across policies sharing an issuer and audience', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-memo.example.com';
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    const { fetcher, getCalls } = fetcherForJwks(issuer, () => [publicJwk]);
    const verifySpy = vi.spyOn(crypto.subtle, 'verify');

    const result = await mintForTrustPolicies({
      store: fakeMintStore(),
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [
        makePolicy({ id: 'pol-a1', issuer, subjectPattern: 'repo:other/*' }),
        makePolicy({ id: 'pol-a2', issuer, extraClaims: { environment: 'prod' } }),
        makePolicy({ id: 'pol-a3', issuer }),
      ],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: true, policyId: 'pol-a3' });
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(getCalls()).toBe(2);
  });

  it.each<[string, unknown]>([
    ['whitespace-delimited', '  openid\tkilo-mcp:catalog.read   '],
    ['an array', ['openid', 'kilo-mcp:catalog.read']],
  ])(
    'accepts a token scope claim with %s against a matching Kilo policy pin',
    async (_name, claim) => {
      clearOidcJwksCache();
      const issuer = 'https://oidc-scope-claim.example.com';
      const { keyPair, publicJwk } = await generateSigningKey('k1');
      const now = Math.floor(Date.now() / 1000);
      const token = await signJwt({
        keyPair,
        kid: 'k1',
        issuer,
        subject: 'repo:acme/app:main',
        audience: utsIssuer,
        now,
        extraClaims: { scope: claim },
      });
      const { fetcher } = fetcherForJwks(issuer, () => [publicJwk]);

      const result = await mintForTrustPolicies({
        store: fakeMintStore(),
        utsIssuer,
        token,
        serviceAccountId: botUserId,
        policies: [
          makePolicy({
            id: 'pol-scope-claim',
            issuer,
            extraClaims: { scope: 'openid\tkilo-mcp:catalog.read' },
          }),
        ],
        environment: 'production',
        grantType: 'token_exchange',
        verify: { requireIat: true },
        targetScope: KILO_MCP_CATALOG_READ_SCOPE,
        signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
        isServiceAccountActive: async () => 'active',
        fetchImpl: fetcher,
      });

      expect(result).toMatchObject({ ok: true, scope: KILO_MCP_CATALOG_READ_SCOPE });
    }
  );

  it('rejects a mixed-type scope claim array against a matching Kilo policy pin', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-mixed-scope-claim.example.com';
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
      extraClaims: { scope: ['openid', KILO_MCP_CATALOG_READ_SCOPE, 123] },
    });
    const { fetcher } = fetcherForJwks(issuer, () => [publicJwk]);

    const result = await mintForTrustPolicies({
      store: fakeMintStore(),
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [
        makePolicy({
          id: 'pol-mixed-scope-claim',
          issuer,
          extraClaims: { scope: `openid ${KILO_MCP_CATALOG_READ_SCOPE}` },
        }),
      ],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      targetScope: KILO_MCP_CATALOG_READ_SCOPE,
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: false });
  });

  it('verifies each distinct expected audience independently', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-aud.example.com';
    const audienceA = 'https://aud-a.example.com';
    const audienceB = 'https://aud-b.example.com';
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: audienceA,
      now,
      ttlSeconds: 3600,
    });
    let clockOffset = 0;
    const realNow = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset);
    // Expire the module-level JWKS cache while the first fetch is in flight so only the
    // request-scoped jwksByIssuer memo can serve the second audience without a refetch.
    const { fetcher, getCalls } = fetcherForJwks(
      issuer,
      () => [publicJwk],
      () => {
        clockOffset = 6 * 60 * 1000;
      }
    );
    const verifySpy = vi.spyOn(crypto.subtle, 'verify');

    const result = await mintForTrustPolicies({
      store: fakeMintStore(),
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [
        makePolicy({ id: 'pol-aud-wrong', issuer, audience: audienceB }),
        makePolicy({ id: 'pol-aud-right', issuer, audience: audienceA }),
      ],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: true, policyId: 'pol-aud-right' });
    expect(verifySpy).toHaveBeenCalledTimes(2);
    expect(getCalls()).toBe(2);
  });

  it('memoizes a non-refreshable verification failure across policies sharing an issuer and audience', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-expired.example.com';
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000) - 3600;
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    const { fetcher, getCalls } = fetcherForJwks(issuer, () => [publicJwk]);
    const verifySpy = vi.spyOn(crypto.subtle, 'verify');

    const result = await mintForTrustPolicies({
      store: fakeMintStore(),
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [
        makePolicy({ id: 'pol-exp-1', issuer, subjectPattern: 'repo:other/*' }),
        makePolicy({ id: 'pol-exp-2', issuer }),
      ],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(getCalls()).toBe(2);
  });

  it('retries once with a force refresh on key rotation and reuses the verified outcome', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-refresh.example.com';
    // Same kid on both keys so the initial attempt performs a signature verification that fails
    // and is classified as refreshable, rather than rejecting on an unknown kid.
    const oldKey = await generateSigningKey('rot-1');
    const rotatedKey = await generateSigningKey('rot-1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair: rotatedKey.keyPair,
      kid: 'rot-1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    let jwksRequests = 0;
    const { fetcher, getCalls } = fetcherForJwks(issuer, () => {
      jwksRequests++;
      return [jwksRequests === 1 ? oldKey.publicJwk : rotatedKey.publicJwk];
    });
    const verifySpy = vi.spyOn(crypto.subtle, 'verify');

    const result = await mintForTrustPolicies({
      store: fakeMintStore(),
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [
        makePolicy({ id: 'pol-rot-1', issuer, subjectPattern: 'repo:other/*' }),
        makePolicy({ id: 'pol-rot-2', issuer }),
      ],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: true, policyId: 'pol-rot-2' });
    // One failed verification, one retry against the refreshed JWKS, and no third verification.
    expect(verifySpy).toHaveBeenCalledTimes(2);
    // Initial discovery + JWKS, then force-refreshed discovery + JWKS.
    expect(getCalls()).toBe(4);
  });

  it('logs a structured warning when a forced JWKS refresh fails and preserves the verification failure', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-refresh-fail.example.com';
    const oldKey = await generateSigningKey('refresh-fail-1');
    const rotatedKey = await generateSigningKey('refresh-fail-1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair: rotatedKey.keyPair,
      kid: 'refresh-fail-1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    let jwksRequests = 0;
    const fetcher = (async (url: string | URL | Request) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer, jwks_uri: `${issuer}/jwks` });
      }
      jwksRequests++;
      if (jwksRequests === 1) {
        return new Response(JSON.stringify({ keys: [oldKey.publicJwk] }), { status: 200 });
      }
      return new Response('unavailable', { status: 500 });
    }) as typeof fetch;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await mintForTrustPolicies({
      store: fakeMintStore(),
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [makePolicy({ id: 'pol-refresh-fail', issuer })],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(jwksRequests).toBe(2);
    const warnings = warnSpy.mock.calls.map(([line]) => String(line));
    expect(warnings).toHaveLength(1);
    const warning = JSON.parse(warnings[0] ?? '{}') as Record<string, unknown>;
    expect(warning).toMatchObject({
      event: 'uts.oidc.jwks_refresh_failed',
      issuer,
      grantType: 'token_exchange',
    });
    expect(warning.error).toContain('HTTP 500');
    expect(warnings[0]).not.toContain(token);
  });

  it.each(['https://OIDC-DECLARED.example.com', 'https://oidc-declared.example.com:443'])(
    'mints a token whose iss matches the discovery-declared spelling %s without refreshing JWKS',
    async declaredIssuer => {
      clearOidcJwksCache();
      const issuer = 'https://oidc-declared.example.com';
      const { keyPair, publicJwk } = await generateSigningKey('decl-1');
      const now = Math.floor(Date.now() / 1000);
      const token = await signJwt({
        keyPair,
        kid: 'decl-1',
        issuer: declaredIssuer,
        subject: 'repo:acme/app:main',
        audience: utsIssuer,
        now,
      });
      const { fetcher, getCalls } = fetcherForJwks(
        issuer,
        () => [publicJwk],
        undefined,
        () => declaredIssuer
      );

      const result = await mintForTrustPolicies({
        store: fakeMintStore(),
        utsIssuer,
        token,
        serviceAccountId: botUserId,
        policies: [makePolicy({ id: 'pol-declared', issuer })],
        environment: 'production',
        grantType: 'token_exchange',
        verify: { requireIat: true },
        signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
        isServiceAccountActive: async () => 'active',
        fetchImpl: fetcher,
      });

      expect(result).toMatchObject({ ok: true, policyId: 'pol-declared' });
      // Discovery + JWKS only: the declared issuer spelling verifies without a force refresh.
      expect(getCalls()).toBe(2);
    }
  );

  it('uses the force-refreshed discovery-declared issuer spelling after a key rotation retry', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-refresh-declared.example.com';
    const initialDeclaredIssuer = 'https://oidc-refresh-declared.example.com';
    const refreshedDeclaredIssuer = 'https://OIDC-REFRESH-DECLARED.example.com:443';
    const oldKey = await generateSigningKey('rot-decl-1');
    const rotatedKey = await generateSigningKey('rot-decl-1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair: rotatedKey.keyPair,
      kid: 'rot-decl-1',
      issuer: refreshedDeclaredIssuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    let fetches = 0;
    const { fetcher, getCalls } = fetcherForJwks(
      issuer,
      () => (++fetches === 1 ? [oldKey.publicJwk] : [rotatedKey.publicJwk]),
      undefined,
      () => (fetches === 0 ? initialDeclaredIssuer : refreshedDeclaredIssuer)
    );

    const result = await mintForTrustPolicies({
      store: fakeMintStore(),
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [makePolicy({ id: 'pol-refresh-declared', issuer })],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: true, policyId: 'pol-refresh-declared' });
    // Initial discovery + JWKS, then force-refreshed discovery + JWKS.
    expect(getCalls()).toBe(4);
  });

  it('memoizes an unavailable issuer across policies in the same request', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-down.example.com';
    let calls = 0;
    let clockOffset = 0;
    const realNow = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset);
    const fetcher = (async () => {
      calls++;
      // Advance past the negative-cache TTL so a repeated fetchIssuerJwks call would hit the
      // network again; request-scoped memoization must prevent that.
      clockOffset = 60_000;
      return new Response('unavailable', { status: 500 });
    }) as typeof fetch;

    const result = await mintForTrustPolicies({
      store: fakeMintStore(),
      utsIssuer,
      token: 'unverified-token-for-unavailable-issuer',
      serviceAccountId: botUserId,
      policies: [
        makePolicy({ id: 'pol-down-1', issuer }),
        makePolicy({ id: 'pol-down-2', issuer }),
      ],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
    });
    expect(calls).toBe(1);
  });

  it.each([
    ['default', undefined, 400, 'invalid_grant'],
    ['custom', { status: 401, error: 'invalid_client' }, 401, 'invalid_client'],
  ] as const)(
    'returns the configured %s authFailure for scope-disallowed policies on an unavailable issuer',
    async (_name, authFailure, status, error) => {
      clearOidcJwksCache();
      const issuer = 'https://oidc-down-scope-disallowed.example.com';
      let calls = 0;
      let clockOffset = 0;
      const realNow = Date.now;
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset);
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      let storeCalls = 0;
      let signs = 0;
      const store = {
        drizzle: async () => {
          storeCalls++;
          throw new Error('unexpected store access');
        },
        transaction: async () => {
          storeCalls++;
          throw new Error('unexpected store access');
        },
      } as never;
      const fetcher = (async () => {
        calls++;
        // Advance past the negative-cache TTL so a repeated fetchIssuerJwks call would hit the
        // network again; request-scoped memoization must prevent that.
        clockOffset = 60_000;
        return new Response('unavailable', { status: 500 });
      }) as typeof fetch;

      const result = await mintForTrustPolicies({
        store,
        utsIssuer,
        token: 'unverified-token-for-unavailable-issuer',
        serviceAccountId: botUserId,
        policies: [
          makePolicy({
            id: 'pol-scope-down-1',
            issuer,
            extraClaims: { scope: 'kilo-mcp:catalog.read' },
          }),
          makePolicy({
            id: 'pol-scope-down-2',
            issuer,
            extraClaims: { scope: 'kilo-mcp:catalog.read' },
          }),
        ],
        environment: 'production',
        grantType: 'token_exchange',
        verify: { requireIat: true },
        ...(authFailure ? { authFailure } : {}),
        signInferenceToken: async () => {
          signs++;
          return { status: 'signed', token: 'minted-jwt' };
        },
        isServiceAccountActive: async () => 'active',
        fetchImpl: fetcher,
      });

      expect(result).toMatchObject({ ok: false, status, error });
      expect(calls).toBe(1);
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(storeCalls).toBe(0);
      expect(signs).toBe(0);
    }
  );

  it('still audits a verified refusal when a scope-disallowed policy issuer is unavailable', async () => {
    clearOidcJwksCache();
    const availableIssuer = 'https://oidc-available-audit.example.com';
    const unavailableIssuer = 'https://oidc-down-audit.example.com';
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer: availableIssuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    const audits: { type: string; data: { attributes: Record<string, unknown> } }[] = [];
    const db = {
      execute: async (query: { queryChunks: unknown[] }) => {
        const envelope = query.queryChunks.find(
          (chunk): chunk is string =>
            typeof chunk === 'string' && chunk.startsWith('{"specversion"')
        );
        if (envelope !== undefined) {
          audits.push(JSON.parse(envelope) as (typeof audits)[number]);
          return { rows: [] };
        }
        return { rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }] };
      },
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ id: 'unused' }] }),
        }),
      }),
    };
    const run = async (work: (store: unknown) => Promise<unknown>) => work(db);
    const { fetcher: availableFetcher } = fetcherForJwks(availableIssuer, () => [publicJwk]);
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (target.startsWith(unavailableIssuer)) {
        return new Response('unavailable', { status: 500 });
      }
      return availableFetcher(url, init);
    }) as typeof fetch;
    let signs = 0;

    const result = await mintForTrustPolicies({
      store: { drizzle: run, transaction: run } as never,
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [
        makePolicy({
          id: 'pol-scope-down',
          issuer: unavailableIssuer,
          extraClaims: { scope: 'kilo-mcp:catalog.read' },
        }),
        makePolicy({
          id: 'pol-refuse',
          issuer: availableIssuer,
          subjectPattern: 'repo:other/*',
        }),
      ],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => {
        signs++;
        return { status: 'signed', token: 'minted-jwt' };
      },
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(signs).toBe(0);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      type: 'ai.kilo.uts.token.denied',
      data: { attributes: { reason: 'subject_mismatch', policyId: 'pol-refuse' } },
    });
  });

  it('marks the issuer unavailable when a later scope-allowed policy reuses a memoized lookup failure', async () => {
    clearOidcJwksCache();
    const issuer = 'https://oidc-down-memo-scope.example.com';
    let calls = 0;
    let clockOffset = 0;
    const realNow = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffset);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let storeCalls = 0;
    let signs = 0;
    const store = {
      drizzle: async () => {
        storeCalls++;
        throw new Error('unexpected store access');
      },
      transaction: async () => {
        storeCalls++;
        throw new Error('unexpected store access');
      },
    } as never;
    const fetcher = (async () => {
      calls++;
      clockOffset = 60_000;
      return new Response('unavailable', { status: 500 });
    }) as typeof fetch;

    const result = await mintForTrustPolicies({
      store,
      utsIssuer,
      token: 'unverified-token-for-unavailable-issuer',
      serviceAccountId: botUserId,
      policies: [
        makePolicy({
          id: 'pol-scope-down-first',
          issuer,
          extraClaims: { scope: 'kilo-mcp:catalog.read' },
        }),
        makePolicy({ id: 'pol-scope-allowed-second', issuer }),
      ],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      signInferenceToken: async () => {
        signs++;
        return { status: 'signed', token: 'minted-jwt' };
      },
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
    });
    expect(calls).toBe(1);
    expect(storeCalls).toBe(0);
    expect(signs).toBe(0);
  });

  it('runs policy liveness, touch, and replay consumption in one subject-locked transaction', async () => {
    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
    const issuer = 'https://oidc-single-roundtrip.example.com';
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    const { fetcher } = fetcherForJwks(issuer, () => [publicJwk]);
    let transactionCalls = 0;
    let executeCalls = 0;
    const db = {
      execute: async () => {
        executeCalls++;
        return {
          rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }],
        };
      },
      update: () => ({
        set: () => ({ where: () => ({ returning: async () => [{ id: 'pol-single' }] }) }),
      }),
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({
            returning: async () => [{ jti: 'dpop-proof-jti-0001' }],
          }),
        }),
      }),
    };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => work(db),
      transaction: async (work: (db: unknown) => Promise<unknown>) => {
        transactionCalls++;
        return work(db);
      },
    } as never;
    const result = await mintForTrustPolicies({
      store,
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [makePolicy({ id: 'pol-single', issuer })],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      dpopProof: {
        jkt: new Uint8Array(32).fill(1),
        jti: 'dpop-proof-jti-0001',
        iat: now,
      },
      assertionReplay: async () => ({
        jkt: new Uint8Array(32).fill(2),
        jti: 'assertion-jti-0000001',
        expiresAt: new Date(Date.now() + 3_600_000),
      }),
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({ ok: true, policyId: 'pol-single' });
    expect(transactionCalls).toBe(1);
    // Subject lock, post-lock fence/revocation probe, the batched replay CTE, and, outside the
    // transaction, the `token.issued` audit row.
    expect(executeCalls).toBe(4);
  });

  it.each(['token_exchange', 'jwt_bearer', 'client_credentials'] as const)(
    'writes one post-sign ai.kilo.uts.token.issued audit matching signed jti for %s and refuses delivery if audit fails',
    async grantType => {
      clearOidcJwksCache();
      clearOidcPolicyTouchCache();
      const issuer = `https://oidc-audit-${grantType}.example.com`;
      const { keyPair, publicJwk } = await generateSigningKey('k1');
      const now = Math.floor(Date.now() / 1000);
      const token = await signJwt({
        keyPair,
        kid: 'k1',
        issuer,
        subject: 'repo:acme/app:main',
        audience: utsIssuer,
        now,
      });
      const { fetcher } = fetcherForJwks(issuer, () => [publicJwk]);
      const auditEnvelopes: Record<string, unknown>[] = [];
      let signedJti: string | undefined;
      let executeIndex = 0;
      const makeStore = (failAudit: boolean) => {
        executeIndex = 0;
        const db = {
          execute: async (query: unknown) => {
            executeIndex++;
            const compiled = new PgDialect().sqlToQuery(query as never);
            const envelopeParam = compiled.params.find(
              p =>
                typeof p === 'string' && p.includes('ai.kilo.uts.token.issued') && p.startsWith('{')
            );
            if (typeof envelopeParam === 'string' || compiled.sql.includes('audit_events')) {
              if (failAudit) throw new Error('audit insert failed');
              if (typeof envelopeParam === 'string') {
                auditEnvelopes.push(JSON.parse(envelopeParam) as Record<string, unknown>);
              }
              return { rows: [] };
            }
            if (executeIndex === 2) {
              return { rows: [{ authority_fenced: false, subject_revoked: false }] };
            }
            return { rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }] };
          },
        };
        return {
          drizzle: async (work: (db: unknown) => Promise<unknown>) => work(db),
          transaction: async (work: (db: unknown) => Promise<unknown>) => work(db),
        } as never;
      };

      const ok = await mintForTrustPolicies({
        store: makeStore(false),
        utsIssuer,
        environment: 'production',
        grantType,
        token,
        serviceAccountId: botUserId,
        policies: [makePolicy({ id: `pol-audit-${grantType}`, issuer })],
        verify: { requireIat: true },
        signInferenceToken: async claims => {
          signedJti = claims.jti;
          return { status: 'signed', token: 'minted-jwt' };
        },
        isServiceAccountActive: async () => 'active',
        fetchImpl: fetcher,
      });
      expect(ok).toMatchObject({ ok: true });
      expect(signedJti).toBeTruthy();
      expect(auditEnvelopes).toHaveLength(1);
      const data = auditEnvelopes[0]?.data;
      expect(data).toMatchObject({
        attributes: {
          grantType,
          tokenRefs: [signedJti],
          policyId: `pol-audit-${grantType}`,
        },
      });

      // When signing is unavailable, no token.issued audit row is written.
      const unavailable = await mintForTrustPolicies({
        store: makeStore(false),
        utsIssuer,
        environment: 'production',
        grantType,
        token,
        serviceAccountId: botUserId,
        policies: [makePolicy({ id: `pol-audit-unavail-${grantType}`, issuer })],
        verify: { requireIat: true },
        signInferenceToken: async () => ({ status: 'unavailable' }),
        isServiceAccountActive: async () => 'active',
        fetchImpl: fetcher,
      });
      expect(unavailable).toMatchObject({ ok: false, status: 503 });
      expect(auditEnvelopes).toHaveLength(1);

      // When the post-sign audit insert fails, mintForTrustPolicies rejects rather than returning the token.
      await expect(
        mintForTrustPolicies({
          store: makeStore(true),
          utsIssuer,
          environment: 'production',
          grantType,
          token,
          serviceAccountId: botUserId,
          policies: [makePolicy({ id: `pol-audit-fail-${grantType}`, issuer })],
          verify: { requireIat: true },
          signInferenceToken: async () => ({ status: 'signed', token: 'never-returned' }),
          isServiceAccountActive: async () => 'active',
          fetchImpl: fetcher,
        })
      ).rejects.toThrow('audit insert failed');
    }
  );

  it('returns authFailure when the batched policy check reports an inactive policy', async () => {
    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
    const issuer = 'https://oidc-inactive-batch.example.com';
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    const { fetcher } = fetcherForJwks(issuer, () => [publicJwk]);
    let assertionCalls = 0;
    const db = {
      execute: async () => ({
        rows: [{ active: false, dpop_consumed: false, assertion_consumed: false }],
      }),
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({ returning: async () => [] }),
        }),
      }),
    };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => work(db),
      transaction: async (work: (db: unknown) => Promise<unknown>) => work(db),
    } as never;
    const result = await mintForTrustPolicies({
      store,
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [makePolicy({ id: 'pol-inactive-batch', issuer })],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      dpopProof: {
        jkt: new Uint8Array(32).fill(1),
        jti: 'dpop-proof-jti-0001',
        iat: now,
      },
      assertionReplay: async () => {
        assertionCalls++;
        return {
          jkt: new Uint8Array(32).fill(2),
          jti: 'assertion-jti-0000001',
          expiresAt: new Date(Date.now() + 3_600_000),
        };
      },
      authFailure: { status: 401, error: 'invalid_client' },
      signInferenceToken: async () => ({ status: 'signed', token: 'never' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({
      ok: false,
      status: 401,
      error: 'invalid_client',
      description: 'OIDC trust policy is no longer active',
    });
    expect(assertionCalls).toBe(1);
  });

  it('propagates a versioned membership answer through the workload OIDC handler and fences newer subject operations', async () => {
    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
    const issuer = 'https://oidc-authority-fence.example.com';
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    const { fetcher } = fetcherForJwks(issuer, () => [publicJwk]);
    const signs: unknown[] = [];
    const depsFor = (authorityVersion: number) =>
      ({
        config: { endpoints: { issuer: utsIssuer }, environment: 'production' },
        sign: async (_grantId: string, claims: unknown[]) => {
          signs.push(...claims);
          return { status: 'signed', tokens: ['minted-jwt'] };
        },
        ports: {
          orgs: async () => ({
            outcome: 'ok',
            organizations: [{ id: orgId }],
            authority_version: authorityVersion,
          }),
        },
      }) as never;
    const sqlParams = (node: unknown): unknown[] => {
      if (typeof node === 'string' || typeof node === 'number' || node instanceof Uint8Array) {
        return [node];
      }
      if (Array.isArray(node)) return node.flatMap(sqlParams);
      if (!node || typeof node !== 'object') return [];
      const obj = node as Record<string, unknown>;
      if ('queryChunks' in obj) return sqlParams(obj.queryChunks);
      if (Array.isArray(obj.value) && obj.value.every(part => typeof part === 'string')) return [];
      if ('value' in obj) return [obj.value];
      return [];
    };
    const storeFor = (latestSubjectOperationVersion: number) => {
      const rows = [makePolicy({ id: 'pol-authority', issuer })];
      let executes = 0;
      const db = {
        select: () => ({ from: () => ({ where: async () => rows }) }),
        execute: async (query: unknown) => {
          executes++;
          if (executes === 1) return { rows: [] };
          if (executes === 2) {
            const authorityVersionParam = sqlParams(query).find(
              param => typeof param === 'string' && /^\d+$/.test(param)
            );
            return {
              rows: [
                {
                  authority_fenced:
                    authorityVersionParam !== undefined &&
                    latestSubjectOperationVersion > Number(authorityVersionParam),
                  subject_revoked: false,
                },
              ],
            };
          }
          return {
            rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }],
          };
        },
      };
      return {
        drizzle: async (work: (db: unknown) => Promise<unknown>) => work(db),
        transaction: async (work: (db: unknown) => Promise<unknown>) => work(db),
      } as never;
    };
    const params = paramsOf(
      new URLSearchParams([
        ['subject_token', token],
        ['subject_token_type', 'urn:ietf:params:oauth:token-type:jwt'],
        ['service_account_id', botUserId],
      ])
    );
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      const fenced = await handleWorkloadOidcGrant(
        new Request(`${utsIssuer}/token`, { method: 'POST' }),
        params,
        depsFor(42),
        async work => work(storeFor(43))
      );
      expect(fenced.status).toBe(503);
      expect(await fenced.json()).toMatchObject({ error: 'temporarily_unavailable' });
      expect(signs).toEqual([]);

      const matching = await handleWorkloadOidcGrant(
        new Request(`${utsIssuer}/token`, { method: 'POST' }),
        params,
        depsFor(43),
        async work => work(storeFor(43))
      );
      expect(matching.status).toBe(200);
      expect(await matching.json()).toMatchObject({ access_token: 'minted-jwt' });
      expect(signs).toHaveLength(1);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  /** A mint store that keeps the audit envelopes it is given. */
  function auditedStore(
    options: {
      subjectRevoked?: boolean;
      active?: boolean;
      dpopConsumed?: boolean;
      auditError?: Error;
    } = {}
  ) {
    type Envelope = { type: string; data: { attributes: Record<string, unknown> } };
    const audits: Envelope[] = [];
    const db = {
      execute: async (query: { queryChunks: unknown[] }) => {
        const envelope = query.queryChunks.find(
          (chunk): chunk is string =>
            typeof chunk === 'string' && chunk.startsWith('{"specversion"')
        );
        if (envelope !== undefined) {
          if (options.auditError) throw options.auditError;
          audits.push(JSON.parse(envelope) as Envelope);
          return { rows: [] };
        }
        return {
          rows: [
            {
              active: options.active !== false,
              dpop_consumed: options.dpopConsumed !== false,
              assertion_consumed: true,
              subject_revoked: options.subjectRevoked === true,
            },
          ],
        };
      },
    };
    const run = async (work: (tx: unknown) => Promise<unknown>) => work(db);
    return { store: { drizzle: run, transaction: run } as never, audits };
  }

  async function auditedMint(
    audited: ReturnType<typeof auditedStore>,
    policyOverrides: Partial<StoredOidcTrustPolicy> = {},
    overrides: Partial<Parameters<typeof mintForTrustPolicies>[0]> = {},
    extraClaims: Record<string, unknown> = {}
  ) {
    const issuer = 'https://oidc-audit.example.com';
    clearOidcJwksCache();
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now: Math.floor(Date.now() / 1000),
      extraClaims,
    });
    return await mintForTrustPolicies({
      store: audited.store,
      utsIssuer,
      environment: 'production',
      grantType: 'token_exchange',
      token,
      serviceAccountId: botUserId,
      policies: [makePolicy({ id: 'pol-audit', issuer, ...policyOverrides })],
      verify: { requireIat: true },
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcherForJwks(issuer, () => [publicJwk]).fetcher,
      ...overrides,
    } as Parameters<typeof mintForTrustPolicies>[0]);
  }

  it('audits token.issued with the signed token id only after the signer answered', async () => {
    const audited = auditedStore();
    let auditsAtSigning = -1;
    let signedJti = '';
    const result = await auditedMint(
      audited,
      {},
      {
        signInferenceToken: async claims => {
          auditsAtSigning = audited.audits.length;
          signedJti = claims.jti;
          return { status: 'signed', token: 'minted-jwt' };
        },
      }
    );
    expect(result.ok).toBe(true);
    expect(auditsAtSigning).toBe(0);
    expect(audited.audits).toHaveLength(1);
    const [{ type, data }] = audited.audits;
    expect(type).toBe('ai.kilo.uts.token.issued');
    expect(data.attributes).toMatchObject({
      grantType: 'token_exchange',
      policyId: 'pol-audit',
      org: orgId,
      botUserId,
      issuer: 'https://oidc-audit.example.com',
      externalSubjectRef: expect.stringMatching(/^sha256:[\w-]{43}$/),
      scopes: ['kilo-gateway:inference'],
      tokenRefs: [signedJti],
    });
    expect(JSON.stringify(data)).not.toContain('repo:acme/app:main');
  });

  it('hashes a valid string external jti into externalTokenRef without leaking the raw claim', async () => {
    const rawJti = 'external-jti-string-value-12345';
    const issued = auditedStore();
    const issuedResult = await auditedMint(issued, {}, {}, { jti: rawJti });
    expect(issuedResult.ok).toBe(true);
    expect(issued.audits).toHaveLength(1);
    expect(issued.audits[0]?.data.attributes.externalTokenRef).toMatch(/^sha256:[\w-]{43}$/);
    expect(JSON.stringify(issued.audits[0]?.data)).not.toContain(rawJti);

    const denied = auditedStore();
    const deniedResult = await auditedMint(
      denied,
      { subjectPattern: 'repo:other/*' },
      {},
      { jti: rawJti }
    );
    expect(deniedResult).toMatchObject({ ok: false, error: 'invalid_grant' });
    expect(denied.audits).toHaveLength(1);
    expect(denied.audits[0]?.data.attributes.externalTokenRef).toMatch(/^sha256:[\w-]{43}$/);
    expect(JSON.stringify(denied.audits[0]?.data)).not.toContain(rawJti);
  });

  it.each([
    ['a number', 42],
    ['a boolean', true],
    ['an object', { nested: 'value' }],
    ['null', null],
  ] as const)(
    'omits externalTokenRef from token.issued when the external jti is %s',
    async (_name, jti) => {
      const audited = auditedStore();
      const result = await auditedMint(audited, {}, {}, { jti });
      expect(result.ok).toBe(true);
      expect(audited.audits).toHaveLength(1);
      expect(audited.audits[0]).toMatchObject({
        type: 'ai.kilo.uts.token.issued',
        data: { attributes: { policyId: 'pol-audit' } },
      });
      expect(audited.audits[0]?.data.attributes).not.toHaveProperty('externalTokenRef');
    }
  );

  it.each([
    ['a number', 42],
    ['a boolean', true],
    ['an object', { nested: 'value' }],
    ['null', null],
  ] as const)(
    'omits externalTokenRef from token.denied when the external jti is %s',
    async (_name, jti) => {
      const audited = auditedStore();
      const result = await auditedMint(audited, { subjectPattern: 'repo:other/*' }, {}, { jti });
      expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
      expect(audited.audits).toHaveLength(1);
      expect(audited.audits[0]).toMatchObject({
        type: 'ai.kilo.uts.token.denied',
        data: { attributes: { policyId: 'pol-audit', reason: 'subject_mismatch' } },
      });
      expect(audited.audits[0]?.data.attributes).not.toHaveProperty('externalTokenRef');
    }
  );

  it.each([
    [{ status: 'unavailable' }, 503, 'temporarily_unavailable'],
    [{ status: 'misconfigured', reason: 'issuer_mismatch' }, 500, 'server_error'],
  ] as const)('writes no token.issued row for signer %o', async (signed, status, error) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const audited = auditedStore();
    const result = await auditedMint(audited, {}, { signInferenceToken: async () => signed });
    expect(result).toMatchObject({ ok: false, status, error });
    expect(audited.audits).toEqual([]);
    expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({
      event: 'uts.oidc.sign_failed',
      ...signed,
      policyId: 'pol-audit',
    });
  });

  it('delivers no token when its token.issued row cannot be written', async () => {
    const auditError = new Error('audit store down');
    await expect(auditedMint(auditedStore({ auditError }))).rejects.toBe(auditError);
  });

  it.each<[string, Partial<StoredOidcTrustPolicy>, { subjectRevoked?: boolean }]>([
    ['subject_mismatch', { subjectPattern: 'repo:other/*' }, {}],
    ['claims_mismatch', { extraClaims: { environment: 'prod' } }, {}],
    ['scope_not_allowed', { extraClaims: { scope: 'kilo-mcp:catalog.read' } }, {}],
    ['scope_not_granted', { extraClaims: { scope: 'kilo-gateway:inference' } }, {}],
    ['service_account_revoked', {}, { subjectRevoked: true }],
  ])('audits a verified token refused for %s once a minute', async (reason, policy, options) => {
    const audited = auditedStore(options);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await auditedMint(audited, policy)).toMatchObject({
        ok: false,
        error: 'invalid_grant',
      });
    }
    expect(audited.audits).toHaveLength(1);
    expect(audited.audits[0]).toMatchObject({
      type: 'ai.kilo.uts.token.denied',
      data: { attributes: { reason, policyId: 'pol-audit', grantType: 'token_exchange' } },
    });
  });

  it('defers denial auditing so an earlier policy refusal emits no token.denied row when a later policy matches', async () => {
    const audited = auditedStore();
    const issuer = 'https://oidc-audit.example.com';
    const result = await auditedMint(
      audited,
      {},
      {
        policies: [
          makePolicy({
            id: 'pol-multi-refuse-scope',
            issuer,
            extraClaims: { scope: 'kilo-mcp:catalog.read' },
          }),
          makePolicy({
            id: 'pol-multi-refuse-subject',
            issuer,
            subjectPattern: 'repo:other/*',
          }),
          makePolicy({ id: 'pol-multi-match', issuer }),
        ],
      }
    );
    expect(result).toMatchObject({ ok: true, policyId: 'pol-multi-match' });
    expect(audited.audits).toHaveLength(1);
    expect(audited.audits[0]).toMatchObject({
      type: 'ai.kilo.uts.token.issued',
      data: { attributes: { policyId: 'pol-multi-match' } },
    });
    expect(audited.audits.some(({ type }) => type === 'ai.kilo.uts.token.denied')).toBe(false);
  });

  it('audits exactly one token.denied row for the first refusing policy across consecutive refusals', async () => {
    const audited = auditedStore();
    const issuer = 'https://oidc-audit.example.com';
    const result = await auditedMint(
      audited,
      {},
      {
        policies: [
          makePolicy({
            id: 'pol-multi-first-refusal',
            issuer,
            extraClaims: { scope: 'kilo-mcp:catalog.read' },
          }),
          makePolicy({
            id: 'pol-multi-second-refusal',
            issuer,
            subjectPattern: 'repo:other/*',
          }),
          makePolicy({
            id: 'pol-multi-third-refusal',
            issuer,
            extraClaims: { environment: 'prod' },
          }),
        ],
      }
    );
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(audited.audits).toHaveLength(1);
    expect(audited.audits[0]).toMatchObject({
      type: 'ai.kilo.uts.token.denied',
      data: {
        attributes: {
          policyId: 'pol-multi-first-refusal',
          reason: 'scope_not_allowed',
          grantType: 'token_exchange',
        },
      },
    });
  });

  const deniedAuditCases: [
    string,
    {
      status: number;
      error: string;
      options?: { active?: boolean; dpopConsumed?: boolean };
      overrides?: Partial<Parameters<typeof mintForTrustPolicies>[0]>;
    },
  ][] = [
    [
      'service_account_inactive',
      {
        status: 400,
        error: 'invalid_grant',
        overrides: { isServiceAccountActive: async () => 'inactive' },
      },
    ],
    ['policy_revoked', { status: 400, error: 'invalid_grant', options: { active: false } }],
    [
      'dpop_replay',
      {
        status: 400,
        error: 'invalid_dpop_proof',
        options: { dpopConsumed: false },
        overrides: {
          dpopProof: {
            jkt: new Uint8Array(32).fill(3),
            jti: 'dpop-proof-jti-audit',
            iat: 1_700_000_000,
          },
        },
      },
    ],
  ];

  it.each(deniedAuditCases)(
    'audits a verified token refused for %s once a minute without signing',
    async (reason, { status, error, options, overrides }) => {
      const audited = auditedStore(options);
      let signs = 0;
      const resultOverrides = {
        ...overrides,
        signInferenceToken: async () => {
          signs += 1;
          return { status: 'signed' as const, token: 'minted-jwt' };
        },
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(await auditedMint(audited, {}, resultOverrides)).toMatchObject({
          ok: false,
          status,
          error,
        });
      }
      expect(signs).toBe(0);
      expect(audited.audits).toHaveLength(1);
      const [audit] = audited.audits;
      expect(audit).toMatchObject({
        type: 'ai.kilo.uts.token.denied',
        data: {
          attributes: {
            reason,
            policyId: 'pol-audit',
            grantType: 'token_exchange',
            externalSubjectRef: expect.stringMatching(/^sha256:[\w-]{43}$/),
          },
        },
      });
      expect(JSON.stringify(audit.data)).not.toContain('repo:acme/app:main');
      expect(audited.audits.some(({ type }) => type === 'ai.kilo.uts.token.issued')).toBe(false);
    }
  );

  it.each(deniedAuditCases)(
    'preserves the %s refusal when its denied audit row cannot be written',
    async (_reason, { status, error, options, overrides }) => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const audited = auditedStore({
        ...(options ?? {}),
        auditError: new Error('audit store down'),
      });
      let signs = 0;
      const result = await auditedMint(
        audited,
        {},
        {
          ...overrides,
          signInferenceToken: async () => {
            signs += 1;
            return { status: 'signed', token: 'minted-jwt' };
          },
        }
      );
      expect(result).toMatchObject({ ok: false, status, error });
      expect(signs).toBe(0);
      expect(audited.audits).toEqual([]);
      expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.oauth.failed',
        endpoint: 'workload_token_denied',
      });
    }
  );

  it.each(['first', 'last'])(
    'audits a verified refusal although the issuer of the %s policy is unavailable',
    async position => {
      const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const audited = auditedStore();
      const refusing = makePolicy({
        id: 'pol-audit',
        issuer: 'https://oidc-audit.example.com',
        subjectPattern: 'repo:other/*',
      });
      // The fetcher answers this issuer with metadata that names the other one.
      const unavailable = makePolicy({ id: 'pol-down', issuer: 'https://oidc-down.example.com' });
      const result = await auditedMint(
        audited,
        {},
        { policies: position === 'first' ? [unavailable, refusing] : [refusing, unavailable] }
      );
      expect(result).toMatchObject({ ok: false, status: 503, error: 'temporarily_unavailable' });
      expect(warnings).toHaveBeenCalledTimes(1);
      expect(audited.audits).toHaveLength(1);
      expect(audited.audits[0]).toMatchObject({
        type: 'ai.kilo.uts.token.denied',
        data: { attributes: { reason: 'subject_mismatch', policyId: 'pol-audit' } },
      });
    }
  );

  it('audits no refusal of a token whose signature does not verify', async () => {
    const audited = auditedStore();
    const result = await auditedMint(audited, {}, { token: 'not-a-jwt' });
    expect(result).toMatchObject({ ok: false, error: 'invalid_grant' });
    expect(audited.audits).toEqual([]);
  });

  it('keeps the refusal when its audit row cannot be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const audited = auditedStore({ auditError: new Error('audit store down') });
    expect(await auditedMint(audited, { subjectPattern: 'repo:other/*' })).toMatchObject({
      ok: false,
      status: 400,
      error: 'invalid_grant',
    });
  });

  it('logs a traced rejection of the service-account status check with bounded attribution', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const audited = auditedStore();
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const secretMessage = 'database password=super-secret-value';
    let signs = 0;
    const overrides: Partial<Parameters<typeof mintForTrustPolicies>[0]> = {
      isServiceAccountActive: async () => {
        throw new Error(secretMessage);
      },
      signInferenceToken: async () => {
        signs += 1;
        return { status: 'signed', token: 'minted-jwt' };
      },
    };
    const context = parseTraceContext(new Headers({ traceparent }));
    const result = await runWithTraceContext(context, () => auditedMint(audited, {}, overrides));
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      description: 'Unable to verify service account status',
    });
    expect(signs).toBe(0);
    expect(audited.audits).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);
    const raw = String(errors.mock.calls[0]?.[0]);
    expect(JSON.parse(raw)).toEqual({
      event: 'uts.oauth.failed',
      endpoint: 'workload_service_account_status',
      error: 'Error',
      traceId,
    });
    expect(raw).not.toContain(secretMessage);
    expect(raw).not.toContain('super-secret-value');
    expect(raw).not.toContain(traceparent);
    expect(raw).not.toContain('repo:acme/app:main');
  });

  it('logs a non-Error rejection of the service-account status check without leaking its value', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const audited = auditedStore();
    const secret = 'raw-secret-token-value';
    let signs = 0;
    const overrides: Partial<Parameters<typeof mintForTrustPolicies>[0]> = {
      isServiceAccountActive: async () => {
        throw secret;
      },
      signInferenceToken: async () => {
        signs += 1;
        return { status: 'signed', token: 'minted-jwt' };
      },
    };
    const result = await auditedMint(audited, {}, overrides);
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      description: 'Unable to verify service account status',
    });
    expect(signs).toBe(0);
    expect(audited.audits).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);
    const raw = String(errors.mock.calls[0]?.[0]);
    expect(JSON.parse(raw)).toEqual({
      event: 'uts.oauth.failed',
      endpoint: 'workload_service_account_status',
      error: 'unknown',
    });
    expect(raw).not.toContain(secret);
  });

  it('emits no error log when the service-account status check resolves unavailable', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const audited = auditedStore();
    const overrides: Partial<Parameters<typeof mintForTrustPolicies>[0]> = {
      isServiceAccountActive: async () => 'unavailable',
    };
    const result = await auditedMint(audited, {}, overrides);
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      description: 'Unable to verify service account status',
    });
    expect(audited.audits).toEqual([]);
    expect(errors).not.toHaveBeenCalled();
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['an empty object', {}],
    ['an array', []],
    [
      'a marker with an empty jkt',
      {
        jkt: new Uint8Array(0),
        jti: 'assertion-jti-0000001',
        expiresAt: new Date(Date.now() + 60_000),
      },
    ],
    [
      'a marker with an empty jti',
      { jkt: new Uint8Array(32).fill(2), jti: '', expiresAt: new Date(Date.now() + 60_000) },
    ],
    [
      'a marker with an invalid expiry',
      { jkt: new Uint8Array(32).fill(2), jti: 'assertion-jti-0000001', expiresAt: new Date('x') },
    ],
  ])('fails closed when assertionReplay resolves %s', async (_name, resolved) => {
    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
    const issuer = 'https://oidc-missing-replay.example.com';
    const { keyPair, publicJwk } = await generateSigningKey('k1');
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt({
      keyPair,
      kid: 'k1',
      issuer,
      subject: 'repo:acme/app:main',
      audience: utsIssuer,
      now,
    });
    const { fetcher } = fetcherForJwks(issuer, () => [publicJwk]);
    let storeCalls = 0;
    let signCalls = 0;
    const result = await mintForTrustPolicies({
      store: {
        drizzle: async () => {
          storeCalls++;
          throw new Error('unexpected store access');
        },
      } as never,
      utsIssuer,
      token,
      serviceAccountId: botUserId,
      policies: [makePolicy({ id: 'pol-missing-replay', issuer })],
      environment: 'production',
      grantType: 'token_exchange',
      verify: { requireIat: true },
      assertionReplay: async () => resolved as never,
      authFailure: { status: 401, error: 'invalid_client' },
      signInferenceToken: async () => {
        signCalls++;
        return { status: 'signed', token: 'never' };
      },
      isServiceAccountActive: async () => 'active',
      fetchImpl: fetcher,
    });

    expect(result).toMatchObject({
      ok: false,
      status: 401,
      error: 'invalid_client',
      description: 'the client assertion replay marker is unavailable',
    });
    expect(storeCalls).toBe(0);
    expect(signCalls).toBe(0);
  });
});

describe('workload OIDC exchange of an ID-JAG', () => {
  it('refuses an ID-JAG subject token with invalid_grant before any store access', async () => {
    const header = jsonToBase64Url({ alg: 'ES256', kid: 'k1', typ: 'oauth-id-jag+jwt' });
    const payload = jsonToBase64Url({
      iss: 'https://idp.example.com',
      sub: 'repo:acme/app:main',
      aud: 'https://uts.kiloapps.io',
      exp: 1_800_000_300,
    });
    const idJag = `${header}.${payload}.sig`;
    let storeCalls = 0;
    const result = await exchangeWorkloadOidcToken({
      store: {
        drizzle: async () => {
          storeCalls++;
          throw new Error('unexpected store access');
        },
      } as never,
      utsIssuer: 'https://uts.kiloapps.io',
      environment: 'production',
      request: {
        subjectToken: idJag,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
        serviceAccountId: 'bot-sa-22222222-2222-4222-8222-222222222222',
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => ({ status: 'signed', token: 'minted-jwt' }),
    });
    expect(result).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(storeCalls).toBe(0);
  });
});

describe('workload OIDC grant form (RFC 8693)', () => {
  const baseForm = [
    ['subject_token', 'header.payload.signature'],
    ['subject_token_type', 'urn:ietf:params:oauth:token-type:id_token'],
    ['service_account_id', 'bot-sa-22222222-2222-4222-8222-222222222222'],
  ];

  async function grant(extra: string[][]) {
    let storeCalls = 0;
    const response = await handleWorkloadOidcGrant(
      new Request('https://uts.kiloapps.io/token', { method: 'POST' }),
      paramsOf(new URLSearchParams([...baseForm, ...extra])),
      // These refusals come before the handler reads any dependency, so none is built.
      undefined as never,
      async () => {
        storeCalls++;
        throw new Error('unexpected store access');
      }
    );
    return { response, storeCalls };
  }

  it.each([
    ['actor_token', [['actor_token', 'x']]],
    ['actor_token_type', [['actor_token_type', 'urn:ietf:params:oauth:token-type:jwt']]],
    [
      'both actor parameters',
      [
        ['actor_token', 'x'],
        ['actor_token_type', 'urn:ietf:params:oauth:token-type:jwt'],
      ],
    ],
  ])('refuses %s with invalid_request before any store access', async (_name, extra) => {
    const { response, storeCalls } = await grant(extra);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_request' });
    expect(storeCalls).toBe(0);
  });

  it('refuses a repeated audience with invalid_target before any store access', async () => {
    const { response, storeCalls } = await grant([
      ['audience', 'kilo-gateway'],
      ['audience', 'kilo-gateway'],
    ]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_target' });
    expect(storeCalls).toBe(0);
  });

  it('refuses a missing subject_token before any store access', async () => {
    let storeCalls = 0;
    const response = await handleWorkloadOidcGrant(
      new Request('https://uts.kiloapps.io/token', { method: 'POST' }),
      paramsOf(
        new URLSearchParams([['subject_token_type', 'urn:ietf:params:oauth:token-type:jwt']])
      ),
      undefined as never,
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
    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
    const issuer = 'https://oidc-grant-release.example.com';
    const orgId = '11111111-1111-4111-8111-111111111111';
    const botUserId = 'bot-sa-22222222-2222-4222-8222-222222222222';
    const utsIssuer = 'https://uts.kiloapps.io';
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = 'k1';
    publicJwk.use = 'sig';
    const now = Math.floor(Date.now() / 1000);
    const signingInput = `${jsonToBase64Url({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${jsonToBase64Url(
      {
        iss: issuer,
        sub: 'repo:acme/app:main',
        aud: utsIssuer,
        iat: now,
        exp: now + 300,
      }
    )}`;
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    const token = `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
    let active = 0;
    const activeDuringExternal: number[] = [];
    const fetcher = (async (url: string | URL | Request) => {
      activeDuringExternal.push(active);
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer, jwks_uri: `${issuer}/jwks` });
      }
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }) as typeof fetch;
    const rows = [
      {
        id: 'pol-grant-release',
        orgId,
        botUserId,
        name: 'pol-grant-release',
        issuer,
        audience: null,
        subjectPattern: 'repo:acme/*',
        extraClaims: {},
        maxTtlSeconds: 300,
        status: 'active',
        createdBy: 'u1',
        createdAt: new Date(0).toISOString(),
        lastUsedAt: null,
        revokedAt: null,
      },
    ];
    let executes = 0;
    const db = {
      select: () => ({ from: () => ({ where: async () => rows }) }),
      execute: async () => {
        executes++;
        if (executes === 1) return { rows: [] };
        if (executes === 2) {
          return { rows: [{ authority_fenced: false, subject_revoked: false }] };
        }
        return {
          rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }],
        };
      },
    };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => work(db),
      transaction: async (work: (db: unknown) => Promise<unknown>) => work(db),
    } as never;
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
    const deps = {
      config: { endpoints: { issuer: utsIssuer }, environment: 'production' },
      sign: async () => {
        activeDuringExternal.push(active);
        return { status: 'signed' as const, tokens: ['minted-jwt'] };
      },
      ports: {
        orgs: async () => {
          activeDuringExternal.push(active);
          return { outcome: 'ok' as const, organizations: [{ id: orgId }] };
        },
      },
    } as never;
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      const response = await handleWorkloadOidcGrant(
        new Request(`${utsIssuer}/token`, { method: 'POST' }),
        paramsOf(
          new URLSearchParams([
            ['subject_token', token],
            ['subject_token_type', 'urn:ietf:params:oauth:token-type:jwt'],
            ['service_account_id', botUserId],
          ])
        ),
        deps,
        withStore as never
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ access_token: 'minted-jwt' });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(storePhases).toBe(3);
    expect(activeDuringExternal.length).toBeGreaterThanOrEqual(4);
    expect(Math.max(...activeDuringExternal)).toBe(0);
  });
});

describe('workload OIDC grant signer audit correlation and failure', () => {
  const orgId = '00000000-0000-0000-0000-000000000000';
  const botUserId = 'bot-sa-00000000-0000-0000-0000-000000000000';
  const utsIssuer = 'https://uts.kiloapps.io';
  const issuer = 'https://oidc-handler-audit.example.com';

  async function runGrant(signed: { status: 'signed'; tokens: string[] }) {
    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = 'k1';
    publicJwk.use = 'sig';
    const now = Math.floor(Date.now() / 1000);
    const signingInput = `${jsonToBase64Url({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${jsonToBase64Url(
      {
        iss: issuer,
        sub: 'repo:acme/app:main',
        aud: utsIssuer,
        iat: now,
        exp: now + 300,
      }
    )}`;
    const signature = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.privateKey,
      new TextEncoder().encode(signingInput)
    );
    const token = `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
    const fetcher = (async (url: string | URL | Request) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer, jwks_uri: `${issuer}/jwks` });
      }
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }) as typeof fetch;

    type Envelope = { type: string; data: { attributes: Record<string, unknown> } };
    const audits: Envelope[] = [];
    const rows = [
      {
        id: 'pol-handler-audit',
        orgId,
        botUserId,
        name: 'pol-handler-audit',
        issuer,
        audience: null,
        subjectPattern: 'repo:acme/*',
        extraClaims: {},
        maxTtlSeconds: 300,
        status: 'active',
        createdBy: 'u1',
        createdAt: new Date(0).toISOString(),
        lastUsedAt: null,
        revokedAt: null,
      },
    ];
    const db = {
      select: () => ({ from: () => ({ where: async () => rows }) }),
      execute: async (query: { queryChunks: unknown[] }) => {
        const envelope = query.queryChunks.find(
          (chunk): chunk is string =>
            typeof chunk === 'string' && chunk.startsWith('{"specversion"')
        );
        if (envelope !== undefined) {
          audits.push(JSON.parse(envelope) as Envelope);
          return { rows: [] };
        }
        return {
          rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }],
        };
      },
    };
    const run = async (work: (tx: unknown) => Promise<unknown>) => work(db);
    const store = { drizzle: run, transaction: run } as never;
    const signs: { grantId: string; claims: Record<string, unknown> }[] = [];
    const deps = {
      config: { endpoints: { issuer: utsIssuer }, environment: 'production' },
      sign: async (grantId: string, claims: Record<string, unknown>[]) => {
        signs.push({ grantId, claims: claims[0] ?? {} });
        return signed;
      },
      ports: {
        orgs: async () => ({ outcome: 'ok' as const, organizations: [{ id: orgId }] }),
      },
    } as never;
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetcher;
    try {
      const response = await handleWorkloadOidcGrant(
        new Request(`${utsIssuer}/token`, { method: 'POST' }),
        paramsOf(
          new URLSearchParams([
            ['subject_token', token],
            ['subject_token_type', 'urn:ietf:params:oauth:token-type:jwt'],
            ['service_account_id', botUserId],
          ])
        ),
        deps,
        async work => work(store)
      );
      return { response, audits, signs };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('forwards claims.jti into the signed JWT and the token.issued audit tokenRefs', async () => {
    const { response, audits, signs } = await runGrant({
      status: 'signed',
      tokens: ['minted-jwt'],
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ access_token: 'minted-jwt' });
    expect(signs).toHaveLength(1);
    const jti = signs[0]?.claims.jti;
    expect(jti).toEqual(expect.any(String));
    expect(jti).not.toBe('');
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      type: 'ai.kilo.uts.token.issued',
      data: { attributes: { tokenRefs: [jti] } },
    });
  });

  it.each<[string, string[]]>([
    ['an empty tokens array', []],
    ['an empty token string', ['']],
  ])('returns 500 and writes no token.issued audit for %s', async (_name, tokens) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { response, audits } = await runGrant({ status: 'signed', tokens });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: 'server_error' });
    expect(audits).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errors.mock.calls[0]?.[0]))).toMatchObject({
      event: 'uts.oidc.sign_failed',
      status: 'misconfigured',
      reason: 'no_token',
      grantType: 'token_exchange',
      policyId: 'pol-handler-audit',
    });
  });
});

describe('touchOidcPolicyLastUsed throttling', () => {
  function fakeTouchStore(options: { updateRows?: () => unknown[]; activeRows?: () => unknown[] }) {
    const calls = { updates: 0, selects: 0 };
    let revocations = 0;
    const dbStub = {
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              calls.updates++;
              return options.updateRows?.() ?? [{ id: 'pol-1' }];
            },
          }),
        }),
      }),
      select: () => ({
        from: () => ({
          where: async () => {
            calls.selects++;
            return options.activeRows?.() ?? [{ id: 'pol-1' }];
          },
        }),
      }),
      execute: async () => {
        revocations++;
        return { rows: [] };
      },
    } as unknown as UtsDb;
    const store = {
      drizzle: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => work(dbStub),
      transaction: async <Result>(work: (tx: UtsDb) => PromiseLike<Result>) => work(dbStub),
    } as unknown as IdentityStore;
    return { store, db: dbStub, calls, getRevocations: () => revocations };
  }

  afterEach(() => clearOidcPolicyTouchCache());

  it('uses the guarded SQL update with a one-hour cutoff when a touch is due', async () => {
    const statements: string[] = [];
    const db = drizzle.mock({
      logger: {
        logQuery: (sql: string) => statements.push(sql),
      },
    });
    const store = {
      drizzle: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => {
        try {
          return await work(db as unknown as UtsDb);
        } catch {
          return [] as unknown as Result;
        }
      },
    } as unknown as IdentityStore;

    await touchOidcPolicyLastUsed(store, 'pol-sql', { lastUsedAt: null });

    const update = statements.find(statement => statement.startsWith('update '));
    expect(update).toBeDefined();
    expect(update).toContain('set "last_used_at" = now()');
    expect(update).toContain('"last_used_at" is null or');
    expect(update).toContain(`"last_used_at" < now() - interval '1 hour'`);
  });

  it('skips the UPDATE and checks active status when lastUsedAt is within the interval', async () => {
    const { store, calls } = fakeTouchStore({ activeRows: () => [{ id: 'pol-recent' }] });

    expect(
      await touchOidcPolicyLastUsed(store, 'pol-recent', {
        lastUsedAt: new Date().toISOString(),
      })
    ).toBe(true);
    expect(await touchOidcPolicyLastUsed(store, 'pol-recent')).toBe(true);
    expect(calls).toEqual({ updates: 0, selects: 2 });

    clearOidcPolicyTouchCache();
    expect(
      await touchOidcPolicyLastUsed(store, 'pol-recent', {
        lastUsedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
      })
    ).toBe(true);
    expect(calls).toEqual({ updates: 1, selects: 2 });
  });

  it('falls back to a read-only active check when the guarded UPDATE matches no row', async () => {
    clearOidcPolicyTouchCache();
    const concurrent = fakeTouchStore({
      updateRows: () => [],
      activeRows: () => [{ id: 'pol-concurrent' }],
    });
    expect(await touchOidcPolicyLastUsed(concurrent.store, 'pol-concurrent')).toBe(true);
    expect(concurrent.calls).toEqual({ updates: 1, selects: 1 });

    const revoked = fakeTouchStore({ updateRows: () => [], activeRows: () => [] });
    expect(await touchOidcPolicyLastUsed(revoked.store, 'pol-revoked')).toBe(false);
    expect(revoked.calls).toEqual({ updates: 1, selects: 1 });
  });

  it('invalidates the in-isolate cache when the policy is revoked', async () => {
    const {
      store,
      db: dbStub,
      calls,
      getRevocations,
    } = fakeTouchStore({
      updateRows: () => [{ id: 'pol-revoked-local' }],
    });
    const orgId = '11111111-1111-4111-8111-111111111111';

    await touchOidcPolicyLastUsed(store, 'pol-revoked-local', {
      lastUsedAt: new Date().toISOString(),
    });
    expect(calls.updates).toBe(0);

    expect(
      await revokeOidcTrustPolicy(dbStub, {
        orgId,
        policyId: 'pol-revoked-local',
        revokedBy: 'user-1',
      })
    ).toEqual([]);
    expect(calls.updates).toBe(1);
    expect(getRevocations()).toBe(1);

    await touchOidcPolicyLastUsed(store, 'pol-revoked-local');
    expect(calls.updates).toBe(2);
  });
});

describe('touchOidcPolicyAndConsumeReplay CTE SQL', () => {
  afterEach(() => clearOidcPolicyTouchCache());

  function sqlText(query: unknown): string {
    const parts: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      if ('queryChunks' in obj) {
        walk(obj.queryChunks);
        return;
      }
      const nameSymbol = Object.getOwnPropertySymbols(obj).find(
        symbol => symbol.description === 'drizzle:Name'
      );
      if (nameSymbol) {
        parts.push(String((obj as Record<PropertyKey, unknown>)[nameSymbol]));
        return;
      }
      if (Array.isArray(obj.value) && obj.value.every(part => typeof part === 'string')) {
        parts.push(obj.value.join(''));
      }
    };
    walk(query);
    return parts.join('');
  }

  function paramsOfQuery(query: unknown): unknown[] {
    const params: unknown[] = [];
    const walk = (node: unknown): void => {
      if (
        typeof node === 'string' ||
        typeof node === 'number' ||
        typeof node === 'boolean' ||
        node instanceof Uint8Array
      ) {
        params.push(node);
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (!node || typeof node !== 'object') return;
      const obj = node as Record<string, unknown>;
      if ('queryChunks' in obj) {
        walk(obj.queryChunks);
        return;
      }
      if (Array.isArray(obj.value) && obj.value.every(part => typeof part === 'string')) return;
      if ('value' in obj) params.push(obj.value);
    };
    walk(query);
    return params;
  }

  function mockStore(
    statements: string[],
    rows: Record<string, unknown>[] = [],
    state: {
      authority_fenced?: boolean;
      subject_revoked?: boolean;
      /** Simulated newest `uts.subject_operations.source_version` for the subject. */
      latestSubjectOperationVersion?: number;
    } = {},
    queries: Array<{ text: string; params: unknown[] }> = []
  ) {
    const db = {
      execute: async (query: unknown) => {
        const text = sqlText(query);
        const params = paramsOfQuery(query);
        statements.push(text);
        queries.push({ text, params });
        if (text.includes('pg_advisory_xact_lock_shared')) return { rows: [] };
        if (text.includes('authority_fenced')) {
          const authorityVersionParam = params.find(
            param => typeof param === 'string' && /^\d+$/.test(param)
          );
          const newerSubjectOperation =
            state.latestSubjectOperationVersion !== undefined &&
            authorityVersionParam !== undefined &&
            state.latestSubjectOperationVersion > Number(authorityVersionParam);
          return {
            rows: [
              {
                authority_fenced: state.authority_fenced === true || newerSubjectOperation,
                subject_revoked: state.subject_revoked === true,
              },
            ],
          };
        }
        return { rows };
      },
    } as unknown as UtsDb;
    return {
      drizzle: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => work(db),
      transaction: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => work(db),
    } as unknown as IdentityStore;
  }

  it('batches liveness, throttled touch, and gated replay inserts into one CTE statement', async () => {
    clearOidcPolicyTouchCache();
    const statements: string[] = [];
    const result = await touchOidcPolicyAndConsumeReplay(
      mockStore(statements, [{ active: true, dpop_consumed: true, assertion_consumed: true }]),
      'pol-cte',
      {
        botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
        lastUsedAt: null,
        dpopProof: {
          jkt: new Uint8Array(32).fill(1),
          jti: 'dpop-proof-jti-0001',
          iat: 1_700_000_000,
        },
        jtiUse: {
          jkt: new Uint8Array(32).fill(2),
          jti: 'assertion-jti-0000001',
          expiresAt: new Date('2030-01-01T00:00:00Z'),
        },
      }
    );

    expect(result).toEqual({
      active: true,
      dpopConsumed: true,
      assertionConsumed: true,
      authorityFenced: false,
      subjectRevoked: false,
    });
    expect(statements).toHaveLength(3);
    expect(statements[0]).toContain('pg_advisory_xact_lock_shared');
    expect(statements[1]).toContain('authority_holds');
    const statement = statements[2]!;
    expect(statement).toContain('update');
    expect(statement).toContain('touched_policy');
    expect(statement).toContain('from touched_policy');
    expect(statement).not.toContain('union all');
    expect(statement).toContain('and exists (select 1 from dpop_consumed)');
    expect(statement).toContain('where exists (select 1 from policy_active)');
    expect(statement).toContain('on conflict (jkt, jti) do nothing');
    expect(statement).toContain('to_timestamp(');
    expect(statement).toContain("interval '121 seconds'");
  });

  it('derives the replay insert interval from TOKEN_CLOCK_SKEW_SECONDS', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, TOKEN_CLOCK_SKEW_SECONDS: 42 };
    });
    try {
      const storeModule = await import('../../src/oidc-exchange/store');
      const touchWithSkew = storeModule.touchOidcPolicyAndConsumeReplay;
      const statements: string[] = [];
      const result = await touchWithSkew(
        mockStore(statements, [{ active: true, dpop_consumed: true, assertion_consumed: true }]),
        'pol-cte-skew',
        {
          botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
          lastUsedAt: null,
          dpopProof: {
            jkt: new Uint8Array(32).fill(1),
            jti: 'dpop-proof-jti-0001',
            iat: 1_700_000_000,
          },
        }
      );
      expect(result.active).toBe(true);
      expect(statements[2]).toContain("interval '85 seconds'");
      expect(statements[2]).not.toContain("interval '121 seconds'");
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });

  it('re-checks liveness in a fresh statement when the guarded touch updates no row', async () => {
    clearOidcPolicyTouchCache();
    const statements: string[] = [];
    const result = await touchOidcPolicyAndConsumeReplay(mockStore(statements), 'pol-revoked', {
      botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
      lastUsedAt: null,
      dpopProof: {
        jkt: new Uint8Array(32).fill(1),
        jti: 'dpop-proof-jti-0001',
        iat: 1_700_000_000,
      },
    });

    expect(result).toEqual({
      active: false,
      dpopConsumed: false,
      assertionConsumed: false,
      authorityFenced: false,
      subjectRevoked: false,
    });
    expect(statements).toHaveLength(4);
    expect(statements[2]).toContain('touched_policy');
    expect(statements[2]).not.toContain('union all');
    expect(statements[3]).not.toContain('touched_policy');
    expect(statements[3]).not.toContain('update');
    expect(statements[3]).toContain('policy_active');
    expect(statements[3]).toContain("status = 'active'");
  });

  it('emits no replay INSERT CTEs when no replay marker is supplied', async () => {
    clearOidcPolicyTouchCache();
    const statements: string[] = [];
    const result = await touchOidcPolicyAndConsumeReplay(
      mockStore(statements, [{ active: true, dpop_consumed: true, assertion_consumed: true }]),
      'pol-no-replay',
      {
        botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
        lastUsedAt: new Date().toISOString(),
      }
    );

    expect(result).toEqual({
      active: true,
      dpopConsumed: true,
      assertionConsumed: true,
      authorityFenced: false,
      subjectRevoked: false,
    });
    expect(statements).toHaveLength(3);
    const statement = statements[2]!;
    expect(statement).toContain('policy_active');
    expect(statement).toContain('true as dpop_consumed');
    expect(statement).toContain('true as assertion_consumed');
    expect(statement).not.toContain('insert into');
    expect(statement).not.toContain('on conflict');
    expect(statement).not.toContain('from dpop_consumed');
    expect(statement).not.toContain('from assertion_consumed');
  });

  it('omits the guarded UPDATE when the policy was touched within the last hour', async () => {
    clearOidcPolicyTouchCache();
    const statements: string[] = [];
    await touchOidcPolicyAndConsumeReplay(mockStore(statements), 'pol-recent', {
      botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
      lastUsedAt: new Date().toISOString(),
      dpopProof: {
        jkt: new Uint8Array(32).fill(1),
        jti: 'dpop-proof-jti-0001',
        iat: 1_700_000_000,
      },
    });

    expect(statements).toHaveLength(3);
    const statement = statements[2]!;
    expect(statement).not.toContain('update');
    expect(statement).not.toContain('touched_policy');
    expect(statement).toContain('policy_active');
    expect(statement).toContain('from dpop_consumed');
    expect(statement).toContain('insert into');
  });

  it('records a due touch in the cache and invalidates it when the policy is inactive', async () => {
    clearOidcPolicyTouchCache();
    const calls = { updates: 0, selects: 0, executes: 0 };
    let active = true;
    const db = {
      execute: async () => {
        calls.executes++;
        return {
          rows: [{ active, dpop_consumed: true, assertion_consumed: true }],
        };
      },
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => {
              calls.updates++;
              return [{ id: 'pol-cache' }];
            },
          }),
        }),
      }),
      select: () => ({
        from: () => ({
          where: async () => {
            calls.selects++;
            return [{ id: 'pol-cache' }];
          },
        }),
      }),
    } as unknown as UtsDb;
    const store = {
      drizzle: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => work(db),
      transaction: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => work(db),
    } as unknown as IdentityStore;

    expect(
      await touchOidcPolicyAndConsumeReplay(store, 'pol-cache', {
        botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
        lastUsedAt: null,
      })
    ).toEqual({
      active: true,
      dpopConsumed: true,
      assertionConsumed: true,
      authorityFenced: false,
      subjectRevoked: false,
    });
    expect(await touchOidcPolicyLastUsed(store, 'pol-cache')).toBe(true);
    expect(calls.updates).toBe(0);
    expect(calls.selects).toBe(1);

    active = false;
    expect(
      await touchOidcPolicyAndConsumeReplay(store, 'pol-cache', {
        botUserId: 'bot-sa-22222222-2222-4222-8222-222222222222',
        lastUsedAt: null,
      })
    ).toEqual({
      active: false,
      dpopConsumed: true,
      assertionConsumed: true,
      authorityFenced: false,
      subjectRevoked: false,
    });
    expect(await touchOidcPolicyLastUsed(store, 'pol-cache')).toBe(true);
    expect(calls.updates).toBe(1);
  });

  it('fences authority changes and revoked subjects before touching or consuming replay markers', async () => {
    clearOidcPolicyTouchCache();
    const botUserId = 'bot-sa-22222222-2222-4222-8222-222222222222';
    const jtiUse = {
      jkt: new Uint8Array(32).fill(2),
      jti: 'assertion-jti-0000001',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
    };
    const fencedStatements: string[] = [];
    const fencedQueries: Array<{ text: string; params: unknown[] }> = [];
    const fenced = await touchOidcPolicyAndConsumeReplay(
      mockStore(
        fencedStatements,
        [{ active: true, dpop_consumed: true, assertion_consumed: true }],
        { latestSubjectOperationVersion: 43 },
        fencedQueries
      ),
      'pol-fenced',
      { botUserId, authorityVersion: 42, lastUsedAt: null, jtiUse }
    );
    expect(fenced).toEqual({
      active: false,
      dpopConsumed: false,
      assertionConsumed: false,
      authorityFenced: true,
      subjectRevoked: false,
    });
    // Only the subject lock and post-lock probe ran; no touch or replay CTE executed.
    expect(fencedStatements).toHaveLength(2);
    expect(fencedStatements[1]).toContain('authority_holds');
    expect(fencedStatements[1]).toContain('subject_operations');
    expect(fencedStatements[1]).toContain('subject_tombstones');
    expect(fencedStatements[1]).toContain("t.reason = 'account_deleted'");
    expect(fencedStatements[1]).toContain(
      "t.operation in ('revoke', 'credential_reset_sync', 'workos_relink_sync')"
    );
    expect(fencedStatements[1]).toContain('feed_expires_at > now()');
    expect(fencedStatements[1]).toContain('blocked_account');
    expect(fencedStatements[1]).toContain('unblocked_account');
    expect(fencedStatements[1]).toContain('u.revoked_at >= r.revoked_at');
    expect(fencedStatements[1]).toContain('revoked_before');
    expect(fencedQueries[1]!.params).toContain('42');

    const revokedStatements: string[] = [];
    const revoked = await touchOidcPolicyAndConsumeReplay(
      mockStore(
        revokedStatements,
        [{ active: true, dpop_consumed: true, assertion_consumed: true }],
        { subject_revoked: true }
      ),
      'pol-revoked-subject',
      { botUserId, lastUsedAt: null, jtiUse }
    );
    expect(revoked).toEqual({
      active: false,
      dpopConsumed: false,
      assertionConsumed: false,
      authorityFenced: false,
      subjectRevoked: true,
    });
    expect(revokedStatements).toHaveLength(2);
  });
});

describe('workload OIDC scope constants and policy pins', () => {
  it('derives the workload scope and audience from uts-contracts', () => {
    expect(WORKLOAD_OIDC_ALLOWED_SCOPE).toBe(KILO_GATEWAY_INFERENCE_SCOPE);
    expect(WORKLOAD_OIDC_AUDIENCE).toBe(KILO_GATEWAY_AUDIENCE);
  });

  it('fails closed on a mixed-type scope claim array', () => {
    expect(parseOidcScopeClaim(['openid', KILO_MCP_CATALOG_READ_SCOPE, 123])).toEqual([]);
    expect(parseOidcScopeClaim(['openid', null, true])).toEqual([]);
  });

  it('returns a fresh array copy for an all-string scope claim array', () => {
    const claim = ['openid', KILO_MCP_CATALOG_READ_SCOPE];
    const parsed = parseOidcScopeClaim(claim);
    expect(parsed).toEqual(claim);
    expect(parsed).not.toBe(claim);
  });

  it('parses whitespace-delimited policy pins and keeps non-Kilo pins inference-only', () => {
    const optedIn = {
      extraClaims: { scope: '  openid\tkilo-mcp:catalog.read   kilo-gateway:inference ' },
    };
    expect(policyAllowsWorkloadScope(optedIn, 'kilo-mcp:catalog.read')).toBe(true);
    expect(policyAllowsWorkloadScope(optedIn, 'kilo-gateway:inference')).toBe(true);
    expect(policyAllowsWorkloadScope(optedIn, 'kilo-mcp:catalog.invoke')).toBe(false);

    const customerDefined = { extraClaims: { scope: 'customer:read customer:write' } };
    expect(policyAllowsWorkloadScope(customerDefined, 'kilo-gateway:inference')).toBe(true);
    expect(policyAllowsWorkloadScope(customerDefined, 'kilo-mcp:catalog.read')).toBe(false);
  });
});

describe('listOidcPoliciesForOrg SQL', () => {
  async function statementOf(orgId: string, botUserId?: string) {
    const statements: { sql: string; params: unknown[] }[] = [];
    const db = drizzle.mock({
      logger: {
        logQuery: (sql: string, params: unknown[]) =>
          statements.push({ sql, params: params ?? [] }),
      },
    });
    // The mock driver logs the statement and then has no rows to map.
    await listOidcPoliciesForOrg(db as unknown as UtsDb, orgId, botUserId).catch(() => []);
    expect(statements).toHaveLength(1);
    return statements[0]!;
  }

  it('filters active policies for an org', async () => {
    const orgId = '00000000-0000-0000-0000-000000000001';
    const statement = await statementOf(orgId);
    expect(statement.sql).toContain('"oidc_trust_policies"."org_id" =');
    expect(statement.sql).toContain('"oidc_trust_policies"."status" =');
    expect(statement.sql).toContain('order by "uts"."oidc_trust_policies"."created_at" desc');
    expect(statement.params).toEqual([orgId, 'active']);
  });

  it('filters active policies for an org and bot', async () => {
    const orgId = '00000000-0000-0000-0000-000000000001';
    const botUserId = 'bot-sa-test';
    const statement = await statementOf(orgId, botUserId);
    expect(statement.sql).toContain('"oidc_trust_policies"."org_id" =');
    expect(statement.sql).toContain('"oidc_trust_policies"."bot_user_id" =');
    expect(statement.sql).toContain('"oidc_trust_policies"."status" =');
    expect(statement.sql).toContain('order by "uts"."oidc_trust_policies"."created_at" desc');
    expect(statement.params).toEqual([orgId, 'active', botUserId]);
  });
});

describe('mintForTrustPolicies scope lifetime registry contract', () => {
  const orgId = '11111111-1111-4111-8111-111111111111';
  const botUserId = 'bot-sa-22222222-2222-4222-8222-222222222222';
  const utsIssuer = 'https://uts.kiloapps.io';

  function makePolicy(issuer: string, extraClaims: Record<string, string>): StoredOidcTrustPolicy {
    return {
      id: 'pol-lifetime',
      orgId,
      botUserId,
      name: 'pol-lifetime',
      issuer,
      audience: null,
      subjectPattern: 'repo:acme/*',
      extraClaims,
      maxTtlSeconds: 900,
      status: 'active',
      createdBy: 'u1',
      createdAt: new Date(0).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
    };
  }

  function fakeMintStore() {
    const db = {
      execute: async () => ({
        rows: [{ active: true, dpop_consumed: true, assertion_consumed: true }],
      }),
      update: () => ({
        set: () => ({
          where: () => ({ returning: async () => [{ id: 'ok' }] }),
        }),
      }),
    };
    return {
      drizzle: async (fn: (db: unknown) => Promise<unknown>) => fn(db),
      transaction: async (fn: (db: unknown) => Promise<unknown>) => fn(db),
    } as never;
  }

  async function signedToken(issuer: string, scope: string) {
    const keyPair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    const publicJwk = (await crypto.subtle.exportKey('jwk', keyPair.publicKey)) as JwkKey;
    publicJwk.kid = 'k1';
    publicJwk.use = 'sig';
    const now = Math.floor(Date.now() / 1000);
    const input = `${jsonToBase64Url({ alg: 'ES256', kid: 'k1', typ: 'JWT' })}.${jsonToBase64Url({
      iss: issuer,
      sub: 'repo:acme/app:main',
      aud: utsIssuer,
      iat: now,
      exp: now + 300,
      scope,
    })}`;
    const sig = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      keyPair.privateKey,
      new TextEncoder().encode(input)
    );
    return { token: `${input}.${bytesToBase64Url(new Uint8Array(sig))}`, publicJwk };
  }

  function fetcherForJwks(issuer: string, publicJwk: JwkKey) {
    return (async (url: string | URL | Request) => {
      const target = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (target.endsWith('/.well-known/openid-configuration')) {
        return Response.json({ issuer, jwks_uri: `${issuer}/jwks` });
      }
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }) as typeof fetch;
  }

  afterEach(() => {
    scopeLifetimeOverrides.clear();
    clearOidcJwksCache();
    clearOidcPolicyTouchCache();
  });

  it.each([
    { scope: KILO_GATEWAY_INFERENCE_SCOPE, maxLifetimeSeconds: 420 },
    { scope: KILO_MCP_CATALOG_READ_SCOPE, maxLifetimeSeconds: 180 },
  ] as const)(
    'caps token TTL at $scope registry maxLifetimeSeconds ($maxLifetimeSeconds)',
    async ({ scope, maxLifetimeSeconds }) => {
      scopeLifetimeOverrides.set(scope, maxLifetimeSeconds);
      const issuer = `https://oidc-ttl-${maxLifetimeSeconds}.example.com`;
      const { token, publicJwk } = await signedToken(issuer, scope);
      let signedExpiresInSeconds: number | undefined;

      const result = await mintForTrustPolicies({
        store: fakeMintStore(),
        utsIssuer,
        environment: 'production',
        grantType: 'token_exchange',
        token,
        serviceAccountId: botUserId,
        policies: [makePolicy(issuer, { scope })],
        verify: { requireIat: true },
        targetScope: scope,
        expiresIn: 900,
        signInferenceToken: async claims => {
          signedExpiresInSeconds = claims.expiresInSeconds;
          return { status: 'signed', token: 'minted-jwt' };
        },
        isServiceAccountActive: async () => 'active',
        fetchImpl: fetcherForJwks(issuer, publicJwk),
      });

      expect(result).toMatchObject({ ok: true, expiresIn: maxLifetimeSeconds, scope });
      expect(signedExpiresInSeconds).toBe(maxLifetimeSeconds);
    }
  );
});
