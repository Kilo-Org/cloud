import {
  STS_UTS_FEED_REVOCATION_READ,
  verifyBrokerCallerProof,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  createStsFeedAuth,
  createUtsAuthGate,
  createUtsUserGate,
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

  it('keeps production-shaped bundle-only fixtures on the legacy feed RPC', async () => {
    const { feed, bootstrap, token, userGate } = await setup('production');
    const feedAuth = stsFeedAuthFromEnv({ STS: { getBundle: vi.fn() } }, 'production', audience);
    const decision = await userGate.decide(
      token,
      { feed, environment: 'production', feedAuth },
      'read',
      waitUntil
    );
    expect(decision.kind).toBe('uts');
    expect(bootstrap.mock.calls).toEqual([[{ incompleteSigners: true }]]);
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
