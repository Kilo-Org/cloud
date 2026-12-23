import { drizzle } from 'drizzle-orm/node-postgres';
import { afterEach, describe, expect, it } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import {
  clearOidcPolicyTouchCache,
  listOidcPoliciesForOrg,
  revokeOidcTrustPolicy,
  touchOidcPolicyLastUsed,
} from '../../src/oidc-exchange/store';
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
import { exchangeWorkloadOidcToken } from '../../src/oidc-exchange/endpoint';
import { handleWorkloadOidcGrant } from '../../src/oidc-exchange/http-handler';
import { paramsOf } from '../../src/oauth/params';
import {
  decodeUnverifiedOidcIssuer,
  verifyExternalOidcJwt,
  verifyExternalOidcJwtDetailed,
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

  it('coalesces concurrent misses into a single discovery + JWKS fetch', async () => {
    let calls = 0;
    const fetcher = (async (url: string | URL | Request) => {
      calls += 1;
      await new Promise(resolve => setTimeout(resolve, 10));
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1' }] }), { status: 200 });
    }) as typeof fetch;

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 1_000 })
      )
    );
    expect(results.map(result => result.keys.length)).toEqual([1, 1, 1, 1, 1]);
    expect(calls).toBe(2);
  });

  it('takes over from a stale in-flight owner without letting it poison the cache', async () => {
    let currentNow = 1_000;
    let calls = 0;
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => {
      signalStarted = resolve;
    });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>(resolve => {
      releaseStale = resolve;
    });
    const fetcher = (async (url: string | URL | Request) => {
      calls += 1;
      if (calls === 1) {
        signalStarted();
        await staleGate;
        throw new Error('stale owner failed');
      }
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k2' }] }), { status: 200 });
    }) as typeof fetch;

    const staleCall = fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => currentNow,
    });
    await started;

    currentNow += 60_000;
    const winner = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => currentNow,
    });
    expect(winner.keys.map(k => k.kid)).toEqual(['k2']);
    expect(calls).toBe(3);

    releaseStale();
    await expect(staleCall).rejects.toThrow('stale owner failed');

    const cached = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => currentNow,
    });
    expect(cached.keys.map(k => k.kid)).toEqual(['k2']);
    expect(calls).toBe(3);
  });

  it('records a fresh negative-cache entry when a waiter takes over a stale owner and fails', async () => {
    let currentNow = 1_000;
    let calls = 0;
    let signalStarted!: () => void;
    const started = new Promise<void>(resolve => {
      signalStarted = resolve;
    });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>(resolve => {
      releaseStale = resolve;
    });
    const fetcher = (async () => {
      calls += 1;
      if (calls === 1) {
        signalStarted();
        await staleGate;
        throw new Error('stale owner failed');
      }
      throw new Error('takeover owner failed');
    }) as typeof fetch;

    const staleCall = fetchIssuerJwks('https://stale-fail.example.com', {
      fetcher,
      now: () => currentNow,
    });
    await started;

    const waiter = fetchIssuerJwks('https://stale-fail.example.com', {
      fetcher,
      now: () => currentNow,
    });
    setTimeout(() => {
      currentNow += 60_000;
    }, 15);
    await expect(waiter).rejects.toThrow('takeover owner failed');
    expect(calls).toBe(2);

    await expect(
      fetchIssuerJwks('https://stale-fail.example.com', { fetcher, now: () => currentNow })
    ).rejects.toThrow(/cached failure/);
    expect(calls).toBe(2);

    releaseStale();
    await expect(staleCall).rejects.toThrow('stale owner failed');
  });

  it('reuses cached discovery for JWKS refreshes and rediscovers when jwks_uri fails', async () => {
    let calls = 0;
    let jwksUri = 'https://idp.example.com/jwks-v1.json';
    const fetcher = (async (url: string | URL | Request) => {
      calls += 1;
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: jwksUri }), { status: 200 });
      }
      if (s !== jwksUri) {
        return new Response(null, { status: 404 });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: s }] }), { status: 200 });
    }) as typeof fetch;

    const first = await fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 1_000 });
    expect(first.keys[0]?.kid).toBe('https://idp.example.com/jwks-v1.json');
    expect(calls).toBe(2);

    const refreshed = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => 1_000 + 5 * 60 * 1000 + 1,
    });
    expect(refreshed.keys[0]?.kid).toBe('https://idp.example.com/jwks-v1.json');
    expect(calls).toBe(3);

    jwksUri = 'https://idp.example.com/jwks-v2.json';
    const migrated = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => 1_000 + 10 * 60 * 1000 + 2,
    });
    expect(migrated.keys[0]?.kid).toBe('https://idp.example.com/jwks-v2.json');
    expect(calls).toBe(6);
  });

  it('force-refreshes JWKS and rediscovers a moved jwks_uri instead of trusting the cached discovery', async () => {
    let discoveryCalls = 0;
    let jwksUri = 'https://idp.example.com/jwks-v1.json';
    const fetcher = (async (url: string | URL | Request) => {
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        return new Response(JSON.stringify({ jwks_uri: jwksUri }), { status: 200 });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: s }] }), { status: 200 });
    }) as typeof fetch;

    const first = await fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 1_000 });
    expect(first.keys[0]?.kid).toBe('https://idp.example.com/jwks-v1.json');
    expect(discoveryCalls).toBe(1);

    jwksUri = 'https://idp.example.com/jwks-v2.json';
    const refreshed = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => 2_000,
      forceRefresh: true,
    });
    expect(refreshed.keys[0]?.kid).toBe('https://idp.example.com/jwks-v2.json');
    expect(discoveryCalls).toBe(2);
  });

  it('throttles forceRefresh inside the cooldown window', async () => {
    let calls = 0;
    const fetcher = (async (url: string | URL | Request) => {
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
          status: 200,
        });
      }
      calls += 1;
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: `k${calls}` }] }), {
        status: 200,
      });
    }) as typeof fetch;

    const first = await fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 1_000 });
    expect(first.keys[0]?.kid).toBe('k1');

    const refreshed = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => 2_000,
      forceRefresh: true,
    });
    expect(refreshed.keys[0]?.kid).toBe('k2');

    const throttled = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => 2_000 + 29_999,
      forceRefresh: true,
    });
    expect(throttled.keys[0]?.kid).toBe('k2');
    expect(calls).toBe(2);
  });

  it('resolves a coalesced forceRefresh waiter with the owner refreshed entry', async () => {
    let calls = 0;
    let ownerStarted!: () => void;
    const started = new Promise<void>(resolve => {
      ownerStarted = resolve;
    });
    let releaseOwner!: () => void;
    const ownerGate = new Promise<void>(resolve => {
      releaseOwner = resolve;
    });
    const fetcher = (async (url: string | URL | Request) => {
      calls += 1;
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
          status: 200,
        });
      }
      if (calls === 2) {
        return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k-old' }] }), {
          status: 200,
        });
      }
      ownerStarted();
      await ownerGate;
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k-new' }] }), {
        status: 200,
      });
    }) as typeof fetch;

    const initial = await fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 1_000 });
    expect(initial.keys[0]?.kid).toBe('k-old');

    const refreshAt = 1_000 + 5 * 60 * 1000 + 1;
    const owner = fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => refreshAt });
    await started;
    const forced = fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => refreshAt,
      forceRefresh: true,
    });
    releaseOwner();

    const [ownerResult, forcedResult] = await Promise.all([owner, forced]);
    expect(ownerResult.keys[0]?.kid).toBe('k-new');
    expect(forcedResult.keys[0]?.kid).toBe('k-new');
    expect(calls).toBe(3);
  });

  it('does not return the pre-refresh cache entry when a forceRefresh owner loses ownership', async () => {
    let currentNow = 1_000;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    let refreshStarted!: () => void;
    const started = new Promise<void>(resolve => {
      refreshStarted = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>(resolve => {
      releaseRefresh = resolve;
    });
    const fetcher = (async (url: string | URL | Request) => {
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
            status: 200,
          });
        }
        if (discoveryCalls === 2) {
          refreshStarted();
          await refreshGate;
          return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
            status: 200,
          });
        }
        throw new Error('takeover failed');
      }
      jwksCalls += 1;
      if (jwksCalls === 1) {
        return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k-old' }] }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k-refreshed' }] }), {
        status: 200,
      });
    }) as typeof fetch;

    const initial = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => currentNow,
    });
    expect(initial.keys[0]?.kid).toBe('k-old');

    const forced = fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => currentNow,
      forceRefresh: true,
    });
    await started;

    currentNow += 60_000;
    // A second force refresh takes over the stale pending fetch and fails, clearing ownership
    // while the pre-refresh entry is still inside its cache TTL.
    await expect(
      fetchIssuerJwks('https://idp.example.com', {
        fetcher,
        now: () => currentNow,
        forceRefresh: true,
      })
    ).rejects.toThrow('takeover failed');

    releaseRefresh();
    const refreshed = await forced;
    expect(refreshed.keys[0]?.kid).toBe('k-refreshed');
    expect(jwksCalls).toBe(2);
  });

  it('does not write cache state when a stale owner resolves after takeover', async () => {
    let currentNow = 1_000;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    let staleStarted!: () => void;
    const started = new Promise<void>(resolve => {
      staleStarted = resolve;
    });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>(resolve => {
      releaseStale = resolve;
    });
    const fetcher = (async (url: string | URL | Request) => {
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) {
          staleStarted();
          await staleGate;
        } else if (discoveryCalls === 2) {
          throw new Error('takeover failed');
        }
        return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
          status: 200,
        });
      }
      jwksCalls += 1;
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: `k${jwksCalls}` }] }), {
        status: 200,
      });
    }) as typeof fetch;

    const staleCall = fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => currentNow,
    });
    await started;

    currentNow += 60_000;
    await expect(
      fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => currentNow })
    ).rejects.toThrow('takeover failed');

    releaseStale();
    const staleResult = await staleCall;
    expect(staleResult.keys[0]?.kid).toBe('k1');

    // The stale owner's success must not clear the takeover owner's negative cache entry.
    await expect(
      fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => currentNow })
    ).rejects.toThrow(/cached failure/);
    expect(jwksCalls).toBe(1);

    const recovered = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => currentNow + 30_000,
    });
    expect(recovered.keys[0]?.kid).toBe('k2');
  });

  it('retries after the negative cache expires', async () => {
    let calls = 0;
    let fail = true;
    const fetcher = (async (url: string | URL | Request) => {
      calls += 1;
      if (fail) {
        return new Response(null, { status: 500 });
      }
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: 'https://idp.example.com/jwks.json' }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1' }] }), { status: 200 });
    }) as typeof fetch;

    await expect(
      fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 1_000 })
    ).rejects.toThrow(/HTTP 500/);
    expect(calls).toBe(1);

    await expect(
      fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 30_999 })
    ).rejects.toThrow(/cached failure/);
    expect(calls).toBe(1);

    fail = false;
    const recovered = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => 31_000,
    });
    expect(recovered.keys).toHaveLength(1);
    expect(calls).toBe(3);
  });

  it('rediscovers after the discovery cache TTL expires', async () => {
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const fetcher = (async (url: string | URL | Request) => {
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      if (s.endsWith('/.well-known/openid-configuration')) {
        discoveryCalls += 1;
        return new Response(
          JSON.stringify({ jwks_uri: `https://idp.example.com/jwks-${discoveryCalls}.json` }),
          { status: 200 }
        );
      }
      jwksCalls += 1;
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: s }] }), { status: 200 });
    }) as typeof fetch;

    const first = await fetchIssuerJwks('https://idp.example.com', { fetcher, now: () => 1_000 });
    expect(first.keys[0]?.kid).toBe('https://idp.example.com/jwks-1.json');
    expect(discoveryCalls).toBe(1);

    // After the JWKS cache expires, refreshes keep reusing discovery until its own 1h TTL ends.
    const beforeExpiry = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => 1_000 + 5 * 60 * 1000 + 1,
    });
    expect(beforeExpiry.keys[0]?.kid).toBe('https://idp.example.com/jwks-1.json');
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(2);

    const afterExpiry = await fetchIssuerJwks('https://idp.example.com', {
      fetcher,
      now: () => 1_000 + 60 * 60 * 1000,
    });
    expect(afterExpiry.keys[0]?.kid).toBe('https://idp.example.com/jwks-2.json');
    expect(discoveryCalls).toBe(2);
    expect(jwksCalls).toBe(3);
  });

  it('retains hot issuers under LRU eviction past capacity', async () => {
    const callsByIssuer = new Map<string, number>();
    const fetcher = (async (url: string | URL | Request) => {
      const s = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url;
      const issuer = new URL(s).hostname;
      callsByIssuer.set(issuer, (callsByIssuer.get(issuer) ?? 0) + 1);
      if (s.endsWith('/.well-known/openid-configuration')) {
        return new Response(JSON.stringify({ jwks_uri: `https://${issuer}/jwks.json` }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: issuer }] }), {
        status: 200,
      });
    }) as typeof fetch;

    for (let i = 0; i < 256; i += 1) {
      await fetchIssuerJwks(`https://i${i}.example.com`, { fetcher, now: () => 10_000 });
    }
    // Promote issuer 0 so it is no longer the oldest entry.
    await fetchIssuerJwks('https://i0.example.com', { fetcher, now: () => 10_000 });
    expect(callsByIssuer.get('i0.example.com')).toBe(2);

    await fetchIssuerJwks('https://i256.example.com', { fetcher, now: () => 10_000 });
    await fetchIssuerJwks('https://i0.example.com', { fetcher, now: () => 10_000 });
    expect(callsByIssuer.get('i0.example.com')).toBe(2);

    await fetchIssuerJwks('https://i1.example.com', { fetcher, now: () => 10_000 });
    expect(callsByIssuer.get('i1.example.com')).toBe(3);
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

  it('avoids redundant JWKS refreshes across policies, starts SA check in parallel, and maps unavailable to 503', async () => {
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

    const fakeStore = {
      drizzle: async (fn: (db: unknown) => Promise<unknown>) =>
        fn({
          select: () => ({ from: () => ({ where: async () => policyRows }) }),
          update: () => ({
            set: () => ({
              where: () => ({ returning: async () => [{ id: 'pol-2' }] }),
            }),
          }),
        }),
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
        return new Response(JSON.stringify({ jwks_uri: `${issuer}/jwks` }), { status: 200 });
      }
      return new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 });
    }) as typeof fetch;

    const validJwt = await makeJwt('https://uts.kiloapps.io');
    const pendingExchange = exchangeWorkloadOidcToken({
      store: fakeStore,
      utsIssuer: 'https://uts.kiloapps.io',
      request: {
        subjectToken: validJwt,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
        serviceAccountId: botUserId,
      },
      isServiceAccountActive: async (org, bot) => {
        activeCalls.push(`${org}:${bot}`);
        return 'active';
      },
      signInferenceToken: async () => 'minted-jwt',
      fetchImpl: fetcher,
    });

    await jwksStarted.promise;
    // Speculative service-account check must already have been started while JWKS is still pending.
    expect(activeCalls).toEqual([`${orgId}:${botUserId}`]);
    jwksGate.resolve();

    const minted = await pendingExchange;
    expect(minted).toMatchObject({ ok: true, accessToken: 'minted-jwt', policyId: 'pol-2' });
    // Exactly 2 fetches (discovery + JWKS), NOT 4 (wrong audience on pol-1 must NOT force-refresh).
    expect(fetchCount).toBe(2);

    // Expired JWT on warm cache triggers 0 additional fetches and never exposes speculative failure.
    const expiredJwt = await makeJwt('https://uts.kiloapps.io', now - 600);
    const expiredRes = await exchangeWorkloadOidcToken({
      store: fakeStore,
      utsIssuer: 'https://uts.kiloapps.io',
      request: {
        subjectToken: expiredJwt,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
        serviceAccountId: botUserId,
      },
      isServiceAccountActive: async () => {
        throw new Error('upstream down');
      },
      signInferenceToken: async () => 'minted-jwt',
      fetchImpl: fetcher,
    });
    expect(expiredRes).toMatchObject({ ok: false, status: 400, error: 'invalid_grant' });
    expect(fetchCount).toBe(2);

    // When Web is unavailable on a valid JWT, return retryable 503 instead of 400 invalid_grant.
    const unavailableRes = await exchangeWorkloadOidcToken({
      store: fakeStore,
      utsIssuer: 'https://uts.kiloapps.io',
      request: {
        subjectToken: validJwt,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:id_token',
        serviceAccountId: botUserId,
      },
      isServiceAccountActive: async () => 'unavailable',
      signInferenceToken: async () => 'minted-jwt',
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
    const fakeStore = {
      drizzle: async (fn: (db: unknown) => Promise<unknown>) =>
        fn({
          select: () => ({ from: () => ({ where: async () => policyRows }) }),
          update: () => ({
            set: () => ({
              where: () => ({ returning: async () => [{ id: 'pol-1' }] }),
            }),
          }),
        }),
    } as never;
    const fetcher = (async (url: string) =>
      url.endsWith('/.well-known/openid-configuration')
        ? new Response(JSON.stringify({ jwks_uri: `${issuer}/jwks` }), { status: 200 })
        : new Response(JSON.stringify({ keys: [publicJwk] }), { status: 200 })) as typeof fetch;
    const exchange = (subjectTokenType: string) =>
      exchangeWorkloadOidcToken({
        store: fakeStore,
        utsIssuer,
        request: { subjectToken: jwtWithoutIat, subjectTokenType, serviceAccountId: botUserId },
        isServiceAccountActive: async () => 'active',
        signInferenceToken: async () => 'minted-jwt',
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
      request: {
        subjectToken: idJag,
        subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
        serviceAccountId: 'bot-sa-22222222-2222-4222-8222-222222222222',
      },
      isServiceAccountActive: async () => 'active',
      signInferenceToken: async () => 'minted-jwt',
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
});

describe('touchOidcPolicyLastUsed throttling', () => {
  function fakeTouchStore(options: { updateRows?: () => unknown[]; activeRows?: () => unknown[] }) {
    const calls = { updates: 0, selects: 0 };
    const store = {
      drizzle: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) =>
        work({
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
        } as unknown as UtsDb),
    } as unknown as IdentityStore;
    return { store, calls };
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
    const { store, calls } = fakeTouchStore({ updateRows: () => [{ id: 'pol-revoked-local' }] });
    const orgId = '11111111-1111-4111-8111-111111111111';

    await touchOidcPolicyLastUsed(store, 'pol-revoked-local', {
      lastUsedAt: new Date().toISOString(),
    });
    expect(calls.updates).toBe(0);

    expect(await revokeOidcTrustPolicy(store, orgId, 'pol-revoked-local', 'user-1')).toBe(true);
    expect(calls.updates).toBe(1);

    await touchOidcPolicyLastUsed(store, 'pol-revoked-local');
    expect(calls.updates).toBe(2);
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
    const store = {
      drizzle: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => {
        try {
          return await work(db as unknown as UtsDb);
        } catch {
          return [] as unknown as Result;
        }
      },
    } as unknown as IdentityStore;

    await listOidcPoliciesForOrg(store, orgId, botUserId);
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
