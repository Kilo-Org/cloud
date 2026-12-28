import {
  STS_UTS_FEED_REVOCATION_READ,
  verifyBrokerCallerProof,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { MintBinding } from '@kilocode/service-token-client';
import {
  createStsFeedAuth,
  createUtsAuthGate,
  createUtsUserGate,
  runWithFeedAuthWaitUntil,
  stsFeedAuthFromEnv,
} from '../src/index';
import { createUtsFixture, FIXTURE_CLIENT, fixtureScopeRegistry } from '../src/testing';

const audience = 'example-service';
const scope = `${audience}:things.read`;
const proof = {
  key: 'synthetic-feed-broker-key-for-tests',
  caller: audience,
  environment: 'production',
} as const;
const feedToken = 'header.payload.signature';

async function issued(request: MintRequest, _proof: string): Promise<MintResult> {
  return {
    status: 'ok',
    tokens: request.tokens.map(token => ({
      ...token,
      status: 'issued',
      token: feedToken,
      jti: crypto.randomUUID(),
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

async function setup(environment: UtsEnvironment) {
  const fixture = await createUtsFixture(environment);
  const bootstrap = vi.fn(fixture.feed.bootstrap);
  const feed = { ...fixture.feed, bootstrap };
  const token = await fixture.mint({ aud: audience, scope });
  const config = {
    audience,
    resourceOriginOf: () => 'https://example.kiloapps.io',
    scopeRegistry: fixtureScopeRegistry({ [scope]: { allowedClients: [FIXTURE_CLIENT] } }),
  };
  const userGate = createUtsUserGate({
    ...config,
    routes: { read: { scope, requiresSession: true, org: 'forbidden' } },
  });
  const authGate = createUtsAuthGate({
    ...config,
    routes: { read: { scopes: [scope], tenant: 'personal' } },
  });
  return { feed, bootstrap, token, userGate, authGate };
}

const waitUntil = (_work: Promise<unknown>) => {};

describe('STS feed authentication', () => {
  it('authenticates both gates with one cached mint and a valid broker proof', async () => {
    const { feed, bootstrap, token, userGate, authGate } = await setup('production');
    const mintTokens = vi.fn(issued);
    const sts = { mintTokens };
    const feedAuth = createStsFeedAuth(sts, proof, 'production');
    expect(feedAuth).toBe(createStsFeedAuth(sts, { ...proof }, 'production'));
    const env = { feed, environment: 'production', feedAuth };

    expect((await userGate.decide(token, env, 'read', waitUntil)).kind).toBe('uts');
    const auth = await authGate.decide(
      { authorization: `Bearer ${token}` },
      'read',
      { ...env, feed: { ...feed } },
      waitUntil
    );
    expect(auth.kind).toBe('admitted');
    expect(bootstrap.mock.calls).toEqual([
      [{ incompleteSigners: true }, feedToken],
      [{ incompleteSigners: true }, feedToken],
    ]);
    expect(mintTokens).toHaveBeenCalledOnce();
    const call = mintTokens.mock.lastCall;
    if (call === undefined) throw new Error('Expected STS to mint a feed token');
    const [request, brokerProof] = call;
    expect(request).toEqual({ tokens: [STS_UTS_FEED_REVOCATION_READ] });
    await expect(
      verifyBrokerCallerProof(proof.key, 'mintTokens', 'production', audience, brokerProof)
    ).resolves.toBe(true);
  });

  it.each(['development', 'production'] as const)(
    'preserves tokenless RPC arity in %s without mint',
    async environment => {
      const { feed, bootstrap, token, userGate } = await setup(environment);
      const mintTokens = vi.fn(issued);
      const sts = environment === 'development' ? { mintTokens } : undefined;
      const feedAuth = createStsFeedAuth(sts, proof, environment);
      expect(feedAuth).toBeUndefined();
      const decision = await userGate.decide(
        token,
        { environment, feed, feedAuth },
        'read',
        waitUntil
      );
      expect(decision.kind).toBe('uts');
      expect(bootstrap.mock.calls).toEqual([[{ incompleteSigners: true }]]);
      expect(mintTokens).not.toHaveBeenCalled();
    }
  );

  it('keeps production-shaped bundle-only and workerd-proxy fixtures without broker key on legacy feed RPC', async () => {
    const { feed, bootstrap, token, userGate } = await setup('production');
    const rpcProxy = new Proxy(
      { getBundle: vi.fn() },
      {
        get(target, prop) {
          if (prop in target) return Reflect.get(target, prop);
          return () => Promise.reject(new Error(`missing RPC ${String(prop)}`));
        },
      }
    );
    for (const sts of [{ getBundle: vi.fn() }, rpcProxy]) {
      const feedAuth = stsFeedAuthFromEnv({ STS: sts }, 'production', audience);
      const decision = await userGate.decide(
        token,
        { feed, environment: 'production', feedAuth },
        'read',
        waitUntil
      );
      expect(decision.kind).toBe('uts');
    }
    expect(bootstrap.mock.calls).toEqual([[{ incompleteSigners: true }]]);
  });

  it('rejects mismatched workload or proof on the same STS binding eagerly', () => {
    const sts = { mintTokens: vi.fn(issued) };
    expect(createStsFeedAuth(sts, proof, 'production')).toBeDefined();
    expect(() =>
      createStsFeedAuth(sts, { ...proof, caller: 'other-workload' }, 'production')
    ).toThrow(/mismatched broker proof/);
    expect(() =>
      stsFeedAuthFromEnv({ STS: sts, STS_BROKER_CALLER_HMAC_KEY: '' }, 'production', audience)
    ).toThrow();
  });

  it('returns a usable held feed token immediately while renewal runs in waitUntil', async () => {
    const now = Date.now();
    vi.useFakeTimers({ now, toFake: ['Date'] });
    try {
      const { promise: renewalPending, resolve: resolveRenewal } =
        Promise.withResolvers<MintResult>();
      const mintTokens = vi
        .fn<MintBinding['mintTokens']>()
        .mockResolvedValueOnce({
          status: 'ok',
          tokens: [
            {
              ...STS_UTS_FEED_REVOCATION_READ,
              status: 'issued',
              token: feedToken,
              jti: crypto.randomUUID(),
              expiresAt: Math.floor(now / 1000) + 300,
            },
          ],
        })
        .mockReturnValueOnce(renewalPending);
      const sts = { mintTokens };
      const feedAuth = createStsFeedAuth(sts, proof, 'production');
      if (feedAuth === undefined) throw new Error('expected feedAuth');
      const background: Promise<unknown>[] = [];
      const trackWaitUntil = (work: Promise<unknown>) => {
        background.push(work);
      };
      const controller = new AbortController();
      expect(await feedAuth(controller.signal)).toBe(feedToken);

      // Advance past the 240s renewAt threshold while the token is still usable (< 270s).
      vi.setSystemTime(now + 250_000);
      const served = await runWithFeedAuthWaitUntil(feedAuth, trackWaitUntil, () =>
        feedAuth(controller.signal)
      );
      expect(served).toBe(feedToken);
      expect(background.length).toBeGreaterThan(0);

      resolveRenewal({
        status: 'ok',
        tokens: [
          {
            ...STS_UTS_FEED_REVOCATION_READ,
            status: 'issued',
            token: 'renewed.payload.signature',
            jti: crypto.randomUUID(),
            expiresAt: Math.floor(Date.now() / 1000) + 300,
          },
        ],
      });
      await Promise.allSettled(background);

      // Advance past the renewed token's renewAt threshold and prove overlapping requests
      // route renewals strictly to the calling request's own waitUntil even after reqA finishes.
      const renewal2 = Promise.withResolvers<MintResult>();
      mintTokens.mockReturnValueOnce(renewal2.promise);
      vi.setSystemTime(Date.now() + 250_000);
      const backgroundA: Promise<unknown>[] = [];
      const backgroundB: Promise<unknown>[] = [];
      const gateA = Promise.withResolvers<void>();
      const gateB = Promise.withResolvers<void>();
      const reqA = runWithFeedAuthWaitUntil(
        feedAuth,
        work => {
          backgroundA.push(work);
        },
        () => gateA.promise
      );
      const reqB = runWithFeedAuthWaitUntil(
        feedAuth,
        work => {
          backgroundB.push(work);
        },
        async () => {
          await gateB.promise;
          return feedAuth(controller.signal);
        }
      );
      gateA.resolve();
      await reqA;
      gateB.resolve();
      expect(await reqB).toBe('renewed.payload.signature');
      expect(backgroundA).toHaveLength(0);
      expect(backgroundB.length).toBeGreaterThan(0);

      renewal2.resolve({
        status: 'ok',
        tokens: [
          {
            ...STS_UTS_FEED_REVOCATION_READ,
            status: 'issued',
            token: 'renewed2.payload.signature',
            jti: crypto.randomUUID(),
            expiresAt: Math.floor(Date.now() / 1000) + 300,
          },
        ],
      });
      await Promise.allSettled(backgroundB);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reach FeedReader when configured STS denies the read scope', async () => {
    const { feed, bootstrap, token, userGate } = await setup('production');
    const feedAuth = stsFeedAuthFromEnv(
      {
        STS_BROKER_CALLER_HMAC_KEY: proof.key,
        STS: {
          async mintTokens(request: MintRequest): Promise<MintResult> {
            return {
              status: 'ok',
              tokens: request.tokens.map(token => ({
                ...token,
                status: 'denied',
                reason: 'scope_not_allowed',
              })),
            };
          },
        },
      },
      'production',
      audience
    );
    const decision = await userGate.decide(
      token,
      { feed, environment: 'production', feedAuth },
      'read',
      waitUntil
    );
    expect(decision.kind === 'refused' && decision.response.status).toBe(503);
    expect(bootstrap).not.toHaveBeenCalled();
  });
});
