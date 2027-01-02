import { base64url, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { PROVIDER_FETCH_TIMEOUT_MS } from '../../src/constants';
import { IdentityVerifier, type VerifyOutcome } from '../../src/identity/verify';
import { loadPolicies } from '../../src/policy/load';
import { createProvider, providerFetch, signToken } from './support';
import {
  FLY_CLAIMS,
  FLY_ISSUER,
  FOREIGN_AUDIENCE,
  GITHUB_CLAIMS,
  GITHUB_ISSUER,
  GOOGLE_CLAIMS,
  GOOGLE_POLICY,
  RELEASE_WORKFLOW,
  STS_ISSUER,
  fixture,
  googleFixture,
  policies,
} from './helpers/identity';

describe('denial subjects', () => {
  it('names the stable ids of a verified token that no policy grants', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      repository_id: '999',
    });
    const outcome = await verify(token);
    expect(outcome).toEqual({
      status: 'denied',
      reason: 'unknown_workload',
      subject: {
        provider: 'github',
        actor: 'github:999',
        claims: {
          repository_id: '999',
          repository_owner_id: '456',
          repository: 'acme/repo',
          environment: 'release',
          ref: 'refs/heads/main',
          event_name: 'workflow_dispatch',
          job_workflow_ref: RELEASE_WORKFLOW,
          sub_format: 'immutable:environment',
        },
      },
    });
    expect(JSON.stringify(outcome)).not.toContain(token);
  });

  it('names the policy workload when a verified token fails its binding', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), { ...FLY_CLAIMS, app_id: '9999' });
    expect(await verify(token)).toMatchObject({
      reason: 'unknown_workload',
      subject: { provider: 'fly', actor: 'fly:1111/9999' },
    });
    const github = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      ref: 'refs/heads/feature',
    });
    expect(await verify(github)).toMatchObject({
      reason: 'identity_rejected',
      subject: { actor: 'ci-release' },
    });
  });

  it('carries no subject for a token whose signature did not verify', async () => {
    const { verify } = await fixture('production');
    const impostor = await createProvider(FLY_ISSUER, STS_ISSUER);
    expect(await verify(await signToken(impostor, FLY_CLAIMS))).not.toHaveProperty('subject');
    expect(await verify('not-a-jwt')).not.toHaveProperty('subject');
  });
});

describe('token rejection', () => {
  it('refuses a foreign issuer', async () => {
    const { verify } = await fixture('production');
    const foreign = await createProvider('https://issuer.example', STS_ISSUER);
    const token = await signToken(foreign, { sub: 'someone' });
    expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it('refuses a token signed by a key the provider does not publish', async () => {
    const { verify } = await fixture('production');
    const impostor = await createProvider(FLY_ISSUER, STS_ISSUER);
    expect(await verify(await signToken(impostor, FLY_CLAIMS))).toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
  });

  it('refuses a malformed token', async () => {
    const { verify } = await fixture('production');
    expect(await verify('not-a-jwt')).toEqual({ status: 'denied', reason: 'identity_rejected' });
  });

  it.each([
    ['Fly', FLY_ISSUER, FLY_CLAIMS],
    ['GitHub', GITHUB_ISSUER, GITHUB_CLAIMS],
  ])('refuses a %s token without iat or without exp', async (_name, issuer, claims) => {
    const { verify, provider } = await fixture('production');
    for (const times of [
      { issuedAt: null },
      { expiresAt: null },
      { issuedAt: null, expiresAt: null },
    ]) {
      const token = await signToken(provider(issuer), claims, times);
      expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
    }
  });
});

describe('provider outages', () => {
  it('answers unavailable, not a rejection, when discovery fails', async () => {
    const { verify, provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    local.faults.discovery = 'error';
    expect(await verify(token)).toEqual({
      status: 'unavailable',
      stage: 'discovery',
      outcome: 'unavailable',
    });
    local.faults.discovery = 'unreachable';
    expect(await verify(token)).toMatchObject({ status: 'unavailable', stage: 'discovery' });
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(2);
  });

  it('answers unavailable when the key set cannot be fetched', async () => {
    const { verify, provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    local.faults.jwks = 'error';
    expect(await verify(token)).toEqual({
      status: 'unavailable',
      stage: 'jwks',
      outcome: 'unavailable',
    });
    local.faults.jwks = 'unreachable';
    expect(await verify(token)).toMatchObject({ status: 'unavailable', stage: 'jwks' });
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(2);
  });

  it('does not cache a failed discovery, so the next request recovers', async () => {
    const { verify, provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    local.faults.discovery = 'error';
    expect(await verify(token)).toMatchObject({ status: 'unavailable', stage: 'discovery' });
    local.faults.discovery = 'none';
    expect((await verify(token)).status).toBe('verified');
  });

  it('answers unavailable, not a rejection, when a non-200 body cannot be cancelled', async () => {
    const { provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const discoveryUrl = `${FLY_ISSUER}/.well-known/openid-configuration`;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (url, init) => {
        if (url !== discoveryUrl) return local.fetch(url, init);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{'));
          },
          cancel() {
            throw new TypeError('provider connection lost');
          },
        });
        return new Response(body, { status: 503 });
      },
    });
    expect(await verifier.verify(token)).toEqual({
      status: 'unavailable',
      stage: 'discovery',
      outcome: 'unavailable',
    });
  });

  describe.each([
    { issuer: FLY_ISSUER, claims: FLY_CLAIMS, workload: 'fly-app' },
    { issuer: GITHUB_ISSUER, claims: GITHUB_CLAIMS, workload: 'ci-release' },
  ])('$workload', ({ issuer, claims, workload }) => {
    it.each(['openid-configuration', 'jwks'])(
      'answers unavailable for an interrupted 200 %s body without retrying',
      async endpoint => {
        const provider = await createProvider(issuer, STS_ISSUER);
        const token = await signToken(provider, claims);
        const local = providerFetch([provider]);
        const interruptedUrl = `${issuer}/.well-known/${endpoint}`;
        let interrupt = true;
        let interruptedRequests = 0;
        let readFailures = 0;
        const verifier = new IdentityVerifier({
          policies: policies.all(),
          environment: 'production',
          audience: STS_ISSUER,
          fetch: async (url, init) => {
            if (!interrupt || url !== interruptedUrl) return local.fetch(url, init);
            interruptedRequests += 1;
            const body = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{'));
              },
              pull(controller) {
                readFailures += 1;
                controller.error(new TypeError('provider connection lost'));
              },
            });
            return new Response(body, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          },
        });
        expect(await verifier.verify(token)).toEqual({
          status: 'unavailable',
          stage: endpoint === 'openid-configuration' ? 'discovery' : 'jwks',
          outcome: 'unavailable',
        });
        expect(interruptedRequests).toBe(1);
        expect(readFailures).toBe(1);
        interrupt = false;
        expect(await verifier.verify(token)).toMatchObject({ status: 'verified', workload });
      }
    );

    it.each(['openid-configuration', 'jwks'] as const)(
      'times out a stalled 200 %s body stream, cancels it, and does not cache the failure',
      async endpoint => {
        const { provider, local } = await fixture('production');
        const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
        const stalledUrl = `${FLY_ISSUER}/.well-known/${endpoint}`;
        let stall = true;
        let stalledRequests = 0;
        let cancelled = 0;
        const verifier = new IdentityVerifier({
          policies: policies.all(),
          environment: 'production',
          audience: STS_ISSUER,
          fetch: async (url, init) => {
            const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
            if (stall && href === stalledUrl) {
              stalledRequests += 1;
              // A 200 body that never yields or closes and ignores the fetch abort signal.
              return new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new TextEncoder().encode('{'));
                  },
                  cancel() {
                    cancelled += 1;
                  },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              );
            }
            return local.fetch(href, init);
          },
        });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          const pending = verifier.verify(token);
          const settled = Promise.race([
            pending.then(outcome => ({ outcome })),
            new Promise<'stalled'>(resolve =>
              setTimeout(() => resolve('stalled'), PROVIDER_FETCH_TIMEOUT_MS + 1)
            ),
          ]);
          await vi.advanceTimersByTimeAsync(PROVIDER_FETCH_TIMEOUT_MS + 1);
          expect(await settled).toEqual({
            outcome: {
              status: 'unavailable',
              stage: endpoint === 'openid-configuration' ? 'discovery' : 'jwks',
              outcome: 'timeout',
            },
          });
          expect(stalledRequests).toBe(1);
          expect(cancelled).toBe(1);
          stall = false;
          expect(await verifier.verify(token)).toMatchObject({
            status: 'verified',
            workload: 'fly-app',
          });
        } finally {
          vi.useRealTimers();
        }
      }
    );

    it('cancels a stalled speculative canonical JWKS body read when discovery names another URI', async () => {
      const { provider } = await fixture('production');
      const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
      const canonicalUrl = `${FLY_ISSUER}/.well-known/jwks`;
      const customUrl = `${FLY_ISSUER}/.well-known/custom-jwks`;
      let speculativeSignal: AbortSignal | null | undefined;
      let cancelled = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async (input, init) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            return Response.json({ issuer: FLY_ISSUER, jwks_uri: customUrl });
          }
          if (url === canonicalUrl) {
            speculativeSignal = init?.signal;
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('{'));
                },
                cancel() {
                  cancelled += 1;
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          if (url === customUrl) return Response.json(provider(FLY_ISSUER).jwks);
          return new Response('not found', { status: 404 });
        },
      });
      expect(await verifier.verify(token)).toMatchObject({
        status: 'verified',
        workload: 'fly-app',
      });
      expect(speculativeSignal?.aborted).toBe(true);
      await Promise.resolve();
      expect(cancelled).toBe(1);
    });

    it('cancels a timed-out Vercel JWKS first-attempt body stream and retries cleanly', async () => {
      const vercelIssuer = 'https://oidc.vercel.com/acme';
      const vercelPolicies = loadPolicies({
        'web.yaml': `
workload: web
environments: [production]
identity:
  kind: vercel-oidc
  teamSlug: acme
  teamId: team_Acme1
  projectId: prj_Web1
  projectName: acme-web
  environments: [production]
secrets: [APP_SECRET]
`,
      });
      const provider = await createProvider(vercelIssuer, STS_ISSUER);
      const token = await signToken(provider, {
        sub: 'owner:acme:project:acme-web:environment:production',
        owner: 'acme',
        owner_id: 'team_Acme1',
        project: 'acme-web',
        project_id: 'prj_Web1',
        environment: 'production',
        act: { iat: Math.floor(Date.now() / 1000) - 60, aud: 'https://vercel.com/acme' },
      });
      const jwksUrl = `${vercelIssuer}/.well-known/jwks`;
      let attempts = 0;
      let cancelled = 0;
      const verifier = new IdentityVerifier({
        policies: vercelPolicies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          expect(url).toBe(jwksUrl);
          attempts += 1;
          if (attempts === 1) {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode('{'));
                },
                cancel() {
                  cancelled += 1;
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          return Response.json(provider.jwks);
        },
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const pending = verifier.verify(token);
        const settled = Promise.race([
          pending.then(outcome => ({ outcome })),
          new Promise<'stalled'>(resolve => setTimeout(() => resolve('stalled'), 5_000)),
        ]);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(await settled).toEqual({
          outcome: {
            status: 'verified',
            workload: 'web',
            provider: 'vercel',
            attestationExp: expect.any(Number),
            attestationIat: expect.any(Number),
            run: null,
          },
        });
        expect(attempts).toBe(2);
        await Promise.resolve();
        expect(cancelled).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('key set caching', () => {
  it('discovers a provider once per verifier and reuses the key set', async () => {
    const { verify, local, provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    await verify(token);
    await verify(token);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(1);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(1);
  });

  it('rejects non-HTTPS or cross-origin jwks_uri, deduplicates cold discovery, and negatively caches failures', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    let discoveryCalls = 0;
    const crossOriginVerifier = new IdentityVerifier({
      environment: 'production',
      audience: STS_ISSUER,
      policies: policies.all(),
      fetch: async url => {
        const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        if (href.endsWith('/.well-known/openid-configuration')) {
          discoveryCalls += 1;
          return Response.json({
            issuer: FLY_ISSUER,
            jwks_uri: 'https://evil.example/jwks.json',
          });
        }
        throw new Error(`unexpected fetch ${href}`);
      },
    });
    const res1 = await crossOriginVerifier.verify(token);
    const res2 = await crossOriginVerifier.verify(token);
    expect(res1).toMatchObject({ status: 'unavailable' });
    expect(res2).toMatchObject({ status: 'unavailable' });
    // Negative cache avoids re-fetching discovery within 30s of failure.
    expect(discoveryCalls).toBe(1);
  });

  it('starts discovery and the speculative canonical JWKS fetch concurrently and reuses it', async () => {
    const cases: Array<[string, JWTPayload, string]> = [
      [FLY_ISSUER, FLY_CLAIMS, 'fly-app'],
      [GITHUB_ISSUER, GITHUB_CLAIMS, 'ci-release'],
    ];
    for (const [issuer, claims, workload] of cases) {
      const { provider } = await fixture('production');
      const token = await signToken(provider(issuer), claims);
      const discoveryGate = Promise.withResolvers<void>();
      const jwksGate = Promise.withResolvers<void>();
      const requested: string[] = [];
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          requested.push(url);
          if (url === `${issuer}/.well-known/openid-configuration`) {
            await discoveryGate.promise;
            return Response.json({ issuer, jwks_uri: `${issuer}/.well-known/jwks` });
          }
          if (url === `${issuer}/.well-known/jwks`) {
            await jwksGate.promise;
            return Response.json(provider(issuer).jwks);
          }
          return new Response('not found', { status: 404 });
        },
      });
      const pending = verifier.verify(token);
      await Promise.resolve();
      const startedBeforeResolution = [...requested];
      discoveryGate.resolve();
      jwksGate.resolve();
      expect(startedBeforeResolution).toHaveLength(2);
      expect(startedBeforeResolution).toContain(`${issuer}/.well-known/openid-configuration`);
      expect(startedBeforeResolution).toContain(`${issuer}/.well-known/jwks`);
      expect(await pending).toMatchObject({ status: 'verified', workload });
      expect(requested.filter(url => url.endsWith('/.well-known/jwks'))).toHaveLength(1);
      expect(requested.filter(url => url.endsWith('/openid-configuration'))).toHaveLength(1);
    }
  });

  it('aborts the speculative JWKS and fetches a discovered non-standard same-origin URI', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const canonicalUrl = `${FLY_ISSUER}/.well-known/jwks`;
    const customUrl = `${FLY_ISSUER}/.well-known/custom-jwks`;
    const canonicalGate = Promise.withResolvers<void>();
    let speculativeSignal: AbortSignal | null | undefined;
    let canonicalCalls = 0;
    let customCalls = 0;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: customUrl });
        }
        if (url === canonicalUrl) {
          canonicalCalls += 1;
          speculativeSignal = init?.signal;
          await canonicalGate.promise;
          return Response.json(provider(FLY_ISSUER).jwks);
        }
        if (url === customUrl) {
          customCalls += 1;
          return Response.json(provider(FLY_ISSUER).jwks);
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified', workload: 'fly-app' });
    expect(canonicalCalls).toBe(1);
    expect(speculativeSignal?.aborted).toBe(true);
    expect(customCalls).toBe(1);
    canonicalGate.resolve();
    await Promise.resolve();
    const secondToken = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    expect(await verifier.verify(secondToken)).toMatchObject({
      status: 'verified',
      workload: 'fly-app',
    });
    expect(canonicalCalls).toBe(1);
    expect(customCalls).toBe(1);
  });

  it('aborts the speculative JWKS when discovery fails and reports the discovery stage', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    let speculativeSignal: AbortSignal | null | undefined;
    let aborted = false;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          return new Response('upstream unavailable', { status: 503 });
        }
        if (url === `${FLY_ISSUER}/.well-known/jwks`) {
          speculativeSignal = init?.signal;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                aborted = true;
                reject(new DOMException('aborted', 'AbortError'));
              },
              { once: true }
            );
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(await verifier.verify(token)).toEqual({
      status: 'unavailable',
      stage: 'discovery',
      outcome: 'unavailable',
    });
    expect(speculativeSignal?.aborted).toBe(true);
    expect(aborted).toBe(true);
  });

  it('coalesces concurrent cold misses into one discovery and one JWKS fetch', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const discoveryGate = Promise.withResolvers<void>();
    const jwksGate = Promise.withResolvers<void>();
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async input => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          discoveryCalls += 1;
          await discoveryGate.promise;
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: `${FLY_ISSUER}/.well-known/jwks` });
        }
        if (url === `${FLY_ISSUER}/.well-known/jwks`) {
          jwksCalls += 1;
          await jwksGate.promise;
          return Response.json(provider(FLY_ISSUER).jwks);
        }
        return new Response('not found', { status: 404 });
      },
    });
    const pending = Array.from({ length: 8 }, () => verifier.verify(token));
    await Promise.resolve();
    const started = { discoveryCalls, jwksCalls };
    discoveryGate.resolve();
    jwksGate.resolve();
    const outcomes = await Promise.all(pending);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ status: 'verified', workload: 'fly-app' });
    }
    expect(started).toEqual({ discoveryCalls: 1, jwksCalls: 1 });
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(1);
  });

  it('coalesces concurrent cold failures without fanning out and recovers on the next request', async () => {
    const { provider } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    let fail = true;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (fail) {
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            return new Response('upstream unavailable', { status: 503 });
          }
          if (url === `${FLY_ISSUER}/.well-known/jwks`) {
            jwksCalls += 1;
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(new DOMException('aborted', 'AbortError')),
                { once: true }
              );
            });
          }
        }
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          discoveryCalls += 1;
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: `${FLY_ISSUER}/.well-known/jwks` });
        }
        if (url === `${FLY_ISSUER}/.well-known/jwks`) {
          jwksCalls += 1;
          return Response.json(provider(FLY_ISSUER).jwks);
        }
        return new Response('not found', { status: 404 });
      },
    });
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => verifier.verify(token)));
    for (const outcome of outcomes) {
      expect(outcome).toEqual({
        status: 'unavailable',
        stage: 'discovery',
        outcome: 'unavailable',
      });
    }
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(1);
    fail = false;
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
    expect(discoveryCalls).toBe(2);
    expect(jwksCalls).toBe(2);
  });

  it('keeps following a healthy fill that outlasts the initial follower backoff', async () => {
    // Fake timers without Date: workerd can leave Date.now() frozen across timers.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { provider } = await fixture('production');
      const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
      const gate = Promise.withResolvers<void>();
      let discoveryCalls = 0;
      let jwksCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            await gate.promise;
            return Response.json({
              issuer: FLY_ISSUER,
              jwks_uri: `${FLY_ISSUER}/.well-known/jwks`,
            });
          }
          if (url === `${FLY_ISSUER}/.well-known/jwks`) {
            jwksCalls += 1;
            await gate.promise;
            return Response.json(provider(FLY_ISSUER).jwks);
          }
          return new Response('not found', { status: 404 });
        },
      });
      const pending = [verifier.verify(token), verifier.verify(token)];
      // Longer than the old fixed 465 ms follower window: the live owner's heartbeat keeps the
      // marker fresh, so the follower waits instead of starting a duplicate fill.
      await vi.advanceTimersByTimeAsync(600);
      // An unrelated request advances Date.now() while the owner's timer heartbeat continues.
      // The follower must judge liveness by heartbeat ticks, not elapsed wall time, or it
      // would steal ownership of the healthy fill.
      const jump = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
      try {
        await vi.advanceTimersByTimeAsync(250);
        gate.resolve();
        // The follower's next poll wakes it to observe the owner's freshly cached key set.
        await vi.advanceTimersByTimeAsync(250);
        for (const outcome of await Promise.all(pending)) {
          expect(outcome).toMatchObject({ status: 'verified', workload: 'fly-app' });
        }
        expect(discoveryCalls).toBe(1);
        expect(jwksCalls).toBe(1);
      } finally {
        jump.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('serves a follower on a taken-over marker from the replacement owner cache', async () => {
    // Fake timers without Date: abandoned takeover must not require Date.now() to advance.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { provider } = await fixture('production');
      const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
      const hungOwner = Promise.withResolvers<void>();
      let ownerCalls = 0;
      let discoveryCalls = 0;
      let jwksCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            ownerCalls += 1;
            if (ownerCalls <= 2) await hungOwner.promise;
            return Response.json({
              issuer: FLY_ISSUER,
              jwks_uri: `${FLY_ISSUER}/.well-known/jwks`,
            });
          }
          if (url === `${FLY_ISSUER}/.well-known/jwks`) {
            jwksCalls += 1;
            ownerCalls += 1;
            if (ownerCalls <= 2) await hungOwner.promise;
            return Response.json(provider(FLY_ISSUER).jwks);
          }
          return new Response('not found', { status: 404 });
        },
      });
      // Emulate a cancelled owner request context: workerd drops its timers, so this owner's
      // heartbeat never advances while its provider fetch stays pending.
      let abandoned: Promise<VerifyOutcome>;
      const savedSetTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (() => 0) as unknown as typeof setTimeout;
      try {
        abandoned = verifier.verify(token);
      } finally {
        globalThis.setTimeout = savedSetTimeout;
      }
      const replacement = verifier.verify(token);
      await vi.advanceTimersByTimeAsync(1);
      // Join the old marker while it is active, one millisecond into the replacement's wait.
      const lateFollower = verifier.verify(token);
      // At t=715 the replacement's accumulated stale poll time crosses the takeover threshold
      // and its fill populates the cache; the late follower wakes at t=716.
      await vi.advanceTimersByTimeAsync(714);
      expect(await replacement).toMatchObject({ status: 'verified', workload: 'fly-app' });
      await vi.advanceTimersByTimeAsync(1);
      expect(await lateFollower).toMatchObject({ status: 'verified', workload: 'fly-app' });
      expect(discoveryCalls).toBe(2);
      expect(jwksCalls).toBe(2);
      hungOwner.resolve();
      await abandoned;
    } finally {
      vi.useRealTimers();
    }
  });

  it('applies the untrusted-jwks-uri refusal cache to rotation refreshes', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-12-21T12:00:00Z');
      vi.setSystemTime(start);
      const { provider } = await fixture('production');
      const issuedAt = Math.floor(start.getTime() / 1000);
      const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS, {
        issuedAt,
        expiresAt: issuedAt + 3 * 60 * 60,
      });
      const unknownKidToken = await new SignJWT(FLY_CLAIMS)
        .setProtectedHeader({ alg: 'RS256', kid: 'missing-key' })
        .setIssuer(FLY_ISSUER)
        .setAudience(STS_ISSUER)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + 3 * 60 * 60)
        .sign(provider(FLY_ISSUER).privateKey);
      let jwksUri = `${FLY_ISSUER}/.well-known/jwks`;
      let discoveryCalls = 0;
      let jwksCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            return Response.json({ issuer: FLY_ISSUER, jwks_uri: jwksUri });
          }
          if (url === `${FLY_ISSUER}/.well-known/jwks`) {
            jwksCalls += 1;
            return Response.json(provider(FLY_ISSUER).jwks);
          }
          return new Response('not found', { status: 404 });
        },
      });
      expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
      expect(discoveryCalls).toBe(1);
      expect(jwksCalls).toBe(1);
      // Refresh the key set late in the discovery TTL so its 10-minute cache outlives discovery.
      vi.setSystemTime(start.getTime() + 55 * 60 * 1000);
      expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
      expect(jwksCalls).toBe(2);
      // Discovery expired; the cached key set is still fresh when an unknown kid triggers rotation.
      vi.setSystemTime(start.getTime() + 60 * 60 * 1000 + 1_000);
      jwksUri = 'https://evil.example/jwks.json';
      expect(await verifier.verify(unknownKidToken)).toEqual({
        status: 'unavailable',
        stage: 'discovery',
        outcome: 'unavailable',
      });
      expect(discoveryCalls).toBe(2);
      const jwksCallsAfterRefusal = jwksCalls;
      expect(await verifier.verify(unknownKidToken)).toEqual({
        status: 'unavailable',
        stage: 'discovery',
        outcome: 'unavailable',
      });
      expect(discoveryCalls).toBe(2);
      expect(jwksCalls).toBe(jwksCallsAfterRefusal);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent post-cooldown key-rotation refreshes', async () => {
    const key1 = await generateKeyPair('RS256', { extractable: true });
    const key2 = await generateKeyPair('RS256', { extractable: true });
    const jwk1 = { ...(await exportJWK(key1.publicKey)), kid: 'rot-1', alg: 'RS256', use: 'sig' };
    const jwk2 = { ...(await exportJWK(key2.publicKey)), kid: 'rot-2', alg: 'RS256', use: 'sig' };
    const nowSeconds = Math.floor(Date.now() / 1000);
    const signWith = async (privateKey: CryptoKey, kid: string) =>
      await new SignJWT({ ...GOOGLE_CLAIMS, iat: nowSeconds, exp: nowSeconds + 600 })
        .setProtectedHeader({ alg: 'RS256', kid })
        .sign(privateKey);
    const oldToken = await signWith(key1.privateKey, 'rot-1');
    const newToken = await signWith(key2.privateKey, 'rot-2');
    const refreshGate = Promise.withResolvers<void>();
    const refreshStarted = Promise.withResolvers<void>();
    let jwksCalls = 0;
    const verifier = new IdentityVerifier({
      policies: loadPolicies({ 'runtime-renewal.yaml': GOOGLE_POLICY }).all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async () => {
        jwksCalls += 1;
        if (jwksCalls === 1) return Response.json({ keys: [jwk1] });
        refreshStarted.resolve();
        await refreshGate.promise;
        return Response.json({ keys: [jwk2] });
      },
    });
    expect(await verifier.verify(oldToken)).toMatchObject({ status: 'verified' });
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    try {
      const pending = Array.from({ length: 6 }, () => verifier.verify(newToken));
      await refreshStarted.promise;
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(jwksCalls).toBe(2);
      refreshGate.resolve();
      const outcomes = await Promise.all(pending);
      for (const outcome of outcomes) {
        expect(outcome).toMatchObject({ status: 'verified', workload: 'runtime-renewal' });
      }
      expect(jwksCalls).toBe(2);
    } finally {
      now.mockRestore();
    }
  });

  it('drops all cached issuer state on invalidateIssuer', async () => {
    const { provider, local } = await fixture('production');
    const token = await signToken(provider(FLY_ISSUER), FLY_CLAIMS);
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: local.fetch,
    });
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
    verifier.invalidateIssuer(FLY_ISSUER);
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/openid-configuration`)).toBe(2);
    expect(local.calls.get(`${FLY_ISSUER}/.well-known/jwks`)).toBe(2);
  });

  it('invalidates the cached key set after a key-import failure', async () => {
    const { privateKey, publicKey } = await generateKeyPair('ES256', { extractable: true });
    const publicJwk = await exportJWK(publicKey);
    const keyId = `${FLY_ISSUER}-key`;
    const token = await new SignJWT(FLY_CLAIMS)
      .setProtectedHeader({ alg: 'ES256', kid: keyId })
      .setIssuer(FLY_ISSUER)
      .setAudience(STS_ISSUER)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(privateKey);
    let fail = true;
    let discoveryCalls = 0;
    let jwksCalls = 0;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async input => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${FLY_ISSUER}/.well-known/openid-configuration`) {
          discoveryCalls += 1;
          return Response.json({ issuer: FLY_ISSUER, jwks_uri: `${FLY_ISSUER}/.well-known/jwks` });
        }
        if (url === `${FLY_ISSUER}/.well-known/jwks`) {
          jwksCalls += 1;
          if (fail) {
            return Response.json({
              keys: [
                {
                  kty: 'EC',
                  crv: 'P-256',
                  kid: keyId,
                  x: 'A'.repeat(43),
                  y: 'A'.repeat(43),
                  alg: 'ES256',
                  use: 'sig',
                },
              ],
            });
          }
          return Response.json({
            keys: [{ ...publicJwk, kid: keyId, alg: 'ES256', use: 'sig' }],
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    expect(await verifier.verify(token)).toEqual({
      status: 'unavailable',
      stage: 'jwks',
      outcome: 'unavailable',
    });
    fail = false;
    expect(await verifier.verify(token)).toMatchObject({ status: 'verified' });
    expect(discoveryCalls).toBe(1);
    expect(jwksCalls).toBe(2);
  });
});

describe('provider token header', () => {
  function withHeader(token: string, header: Record<string, unknown>): string {
    const [, payload, signature] = token.split('.');
    const encoded = base64url.encode(new TextEncoder().encode(JSON.stringify(header)));
    return `${encoded}.${payload}.${signature}`;
  }

  const kid = `${GITHUB_ISSUER}-key`;

  it.each(['JWT', 'jwt'])('accepts a token typed %s', async typ => {
    const { verify, provider } = await fixture('production');
    const token = await new SignJWT(GITHUB_CLAIMS)
      .setProtectedHeader({ alg: 'RS256', kid, typ })
      .setIssuer(GITHUB_ISSUER)
      .setAudience(STS_ISSUER)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(provider(GITHUB_ISSUER).privateKey);
    expect(await verify(token)).toMatchObject({ status: 'verified', workload: 'ci-release' });
  });

  it.each(['at+jwt', 'AT+JWT', 'secevent+jwt', 'dpop+jwt', 'logout+jwt', 'JOSE', ''])(
    'refuses a token typed %j without any provider fetch',
    async typ => {
      const { verify, provider, local } = await fixture('production');
      const token = await signToken(provider(GITHUB_ISSUER), GITHUB_CLAIMS);
      expect(await verify(withHeader(token, { alg: 'RS256', kid, typ }))).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });
      expect(local.calls.size).toBe(0);
    }
  );

  it.each([
    ['an unknown extension', { crit: ['urn:example:ext'], 'urn:example:ext': true }],
    ['b64', { crit: ['b64'], b64: false }],
    ['an empty list', { crit: [] }],
  ])('refuses a token with crit naming %s without any provider fetch', async (_, extra) => {
    const { verify, provider, local } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), GITHUB_CLAIMS);
    expect(await verify(withHeader(token, { alg: 'RS256', kid, typ: 'JWT', ...extra }))).toEqual({
      status: 'denied',
      reason: 'identity_rejected',
    });
    expect(local.calls.size).toBe(0);
  });
});

describe('GitHub protected-ref pin', () => {
  const PROTECTED_WORKFLOW = 'acme/protected/.github/workflows/deploy.yml@refs/heads/main';
  const PROTECTED_CLAIMS = {
    sub: 'repo:acme@456/protected@321:environment:protected',
    repository_id: '321',
    repository_owner_id: '456',
    repository: 'acme/protected',
    repository_owner: 'acme',
    environment: 'protected',
    ref: 'refs/heads/main',
    ref_protected: 'true',
    event_name: 'workflow_dispatch',
    job_workflow_ref: PROTECTED_WORKFLOW,
    workflow_ref: PROTECTED_WORKFLOW,
    runner_environment: 'github-hosted',
    run_id: '9001',
  };

  it('accepts a run whose ref GitHub reports as protected', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), PROTECTED_CLAIMS);
    expect(await verify(token)).toMatchObject({ status: 'verified', workload: 'ci-protected' });
  });

  it.each([
    ['an unprotected ref', { ref_protected: 'false' }],
    ['an unlisted runner', { runner_environment: 'self-hosted' }],
    ['a missing runner', { runner_environment: undefined }],
    ['a non-string runner', { runner_environment: ['github-hosted'] }],
    ['a missing claim', { ref_protected: undefined }],
    ['a boolean claim', { ref_protected: true }],
    ['another spelling', { ref_protected: 'TRUE' }],
  ] satisfies Array<[string, JWTPayload]>)(
    'refuses %s under the policy workload',
    async (_, override) => {
      const { verify, provider } = await fixture('production');
      const token = await signToken(provider(GITHUB_ISSUER), {
        ...PROTECTED_CLAIMS,
        ...override,
      });
      expect(await verify(token)).toMatchObject({
        status: 'denied',
        reason: 'identity_rejected',
        subject: { actor: 'ci-protected' },
      });
    }
  );

  it('does not require the claim of a policy without the pin', async () => {
    const { verify, provider } = await fixture('production');
    const token = await signToken(provider(GITHUB_ISSUER), {
      ...GITHUB_CLAIMS,
      ref_protected: 'false',
    });
    expect(await verify(token)).toMatchObject({ status: 'verified', workload: 'ci-release' });
  });
});

describe('single STS audience', () => {
  it('throws for an empty audience', () => {
    expect(
      () =>
        new IdentityVerifier({
          policies: policies.all(),
          environment: 'production',
          audience: '',
          fetch: async () => new Response('unused', { status: 500 }),
        })
    ).toThrow(/requires an audience/);
  });

  it.each([
    ['a foreign audience', FOREIGN_AUDIENCE],
    ['a singleton audience array naming STS', [STS_ISSUER]],
    ['an audience array naming both issuers', [STS_ISSUER, FOREIGN_AUDIENCE]],
    ['a singleton foreign audience array', [FOREIGN_AUDIENCE]],
  ] satisfies Array<[string, string | string[]]>)(
    'refuses a GitHub token with %s',
    async (_name, audience) => {
      const { verify, provider } = await fixture('production');
      const token = await signToken(provider(GITHUB_ISSUER), GITHUB_CLAIMS, { audience });
      expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
    }
  );

  it.each([
    ['a singleton audience array naming STS', [STS_ISSUER]],
    ['an audience array naming both issuers', [STS_ISSUER, FOREIGN_AUDIENCE]],
  ] satisfies Array<[string, string | string[]]>)(
    'refuses a Fly token with %s',
    async (_name, audience) => {
      const { verify, provider } = await fixture('production');
      const token = await signToken(
        provider(FLY_ISSUER),
        { org_id: '1111', org_name: 'acme', app_id: '2222', app_name: 'fly-app' },
        { audience }
      );
      expect(await verify(token)).toEqual({ status: 'denied', reason: 'identity_rejected' });
    }
  );

  it.each([
    ['a foreign audience', FOREIGN_AUDIENCE],
    ['an audience array naming both issuers', [STS_ISSUER, FOREIGN_AUDIENCE]],
    ['a singleton foreign audience array', [FOREIGN_AUDIENCE]],
  ] satisfies Array<[string, string | string[]]>)(
    'refuses a GCP token with %s',
    async (_name, aud) => {
      const { verify, sign } = await googleFixture('production', GOOGLE_POLICY);
      expect(await verify(await sign({ aud }))).toEqual({
        status: 'denied',
        reason: 'identity_rejected',
      });
    }
  );
});

describe('OIDC verifier hardening (algorithms, JWKS validation, discovery TTL, jti)', () => {
  it.each(['ES256', 'EdDSA'] as const)(
    'verifies a GitHub workload token signed with %s and extracts jti',
    async alg => {
      const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
      const kid = `${alg.toLowerCase()}-1`;
      const jwk = { ...(await exportJWK(publicKey)), kid, alg, use: 'sig' };
      const jwksUrl = `${GITHUB_ISSUER}/.well-known/jwks`;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${GITHUB_ISSUER}/.well-known/openid-configuration`) {
            return Response.json({ issuer: GITHUB_ISSUER, jwks_uri: jwksUrl });
          }
          if (url === jwksUrl) return Response.json({ keys: [jwk] });
          return new Response('not found', { status: 404 });
        },
      });
      const token = await new SignJWT({
        ...GITHUB_CLAIMS,
        jti: 'gh-jti-unique-1',
      })
        .setProtectedHeader({ alg, kid, typ: 'JWT' })
        .setIssuer(GITHUB_ISSUER)
        .setAudience(STS_ISSUER)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
      expect(await verifier.verify(token)).toMatchObject({
        status: 'verified',
        workload: 'ci-release',
        provider: 'github',
        attestationJti: 'gh-jti-unique-1',
      });
    }
  );

  it('refuses a GitHub JWKS carrying private key material as unavailable', async () => {
    const { privateKey } = await generateKeyPair('ES256', { extractable: true });
    const leaked = { ...(await exportJWK(privateKey)), kid: 'leaked-1', alg: 'ES256', use: 'sig' };
    const jwksUrl = `${GITHUB_ISSUER}/.well-known/jwks`;
    const verifier = new IdentityVerifier({
      policies: policies.all(),
      environment: 'production',
      audience: STS_ISSUER,
      fetch: async input => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === `${GITHUB_ISSUER}/.well-known/openid-configuration`) {
          return Response.json({ issuer: GITHUB_ISSUER, jwks_uri: jwksUrl });
        }
        if (url === jwksUrl) return Response.json({ keys: [leaked] });
        return new Response('not found', { status: 404 });
      },
    });
    const token = await new SignJWT(GITHUB_CLAIMS)
      .setProtectedHeader({ alg: 'ES256', kid: 'leaked-1', typ: 'JWT' })
      .setIssuer(GITHUB_ISSUER)
      .setAudience(STS_ISSUER)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
    expect(await verifier.verify(token)).toEqual({
      status: 'unavailable',
      stage: 'jwks',
      outcome: 'unavailable',
    });
  });

  it('re-discovers jwks_uri after the 1-hour discovery TTL expires', async () => {
    vi.useFakeTimers();
    try {
      const start = new Date('2026-12-21T12:00:00Z');
      vi.setSystemTime(start);
      const key1 = await generateKeyPair('ES256', { extractable: true });
      const key2 = await generateKeyPair('ES256', { extractable: true });
      const jwk1 = { ...(await exportJWK(key1.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
      const jwk2 = { ...(await exportJWK(key2.publicKey)), kid: 'k2', alg: 'ES256', use: 'sig' };
      let currentJwksUrl = `${GITHUB_ISSUER}/.well-known/jwks-v1`;
      let discoveryCalls = 0;
      const verifier = new IdentityVerifier({
        policies: policies.all(),
        environment: 'production',
        audience: STS_ISSUER,
        fetch: async input => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (url === `${GITHUB_ISSUER}/.well-known/openid-configuration`) {
            discoveryCalls += 1;
            return Response.json({ issuer: GITHUB_ISSUER, jwks_uri: currentJwksUrl });
          }
          if (url === `${GITHUB_ISSUER}/.well-known/jwks-v1`)
            return Response.json({ keys: [jwk1] });
          if (url === `${GITHUB_ISSUER}/.well-known/jwks-v2`)
            return Response.json({ keys: [jwk2] });
          return new Response('not found', { status: 404 });
        },
      });
      const signWith = async (key: CryptoKey, kid: string) =>
        await new SignJWT(GITHUB_CLAIMS)
          .setProtectedHeader({ alg: 'ES256', kid, typ: 'JWT' })
          .setIssuer(GITHUB_ISSUER)
          .setAudience(STS_ISSUER)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(key);

      expect(await verifier.verify(await signWith(key1.privateKey, 'k1'))).toMatchObject({
        status: 'verified',
      });
      expect(discoveryCalls).toBe(1);

      currentJwksUrl = `${GITHUB_ISSUER}/.well-known/jwks-v2`;
      vi.setSystemTime(new Date(start.getTime() + 60 * 60 * 1000 + 1000));
      expect(await verifier.verify(await signWith(key2.privateKey, 'k2'))).toMatchObject({
        status: 'verified',
      });
      expect(discoveryCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
