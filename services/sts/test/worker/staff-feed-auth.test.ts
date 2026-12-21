import { STS_UTS_FEED_REVOCATION_READ } from '@kilocode/sts-contracts';
import { decodeJwt } from 'jose';
import { expect, it, vi } from 'vitest';
import type { TokenSignerDO, TokenSignResult } from '../../src/dos/TokenSignerDO';
import { loadPolicies } from '../../src/policy/load';
import { stsFeedAuth } from '../../src/secret-crud/staff-token';
import { defaultMintAuthority, type MintAuthority } from '../../src/tokens/mint';
import { signUnder } from './mint-support';
import { config, env } from './test-env';

/** The shipped `sts` grant, in the test deployment's environment. */
const stsAuthority: MintAuthority = {
  scopes: defaultMintAuthority.scopes,
  policies: loadPolicies({
    'sts.yaml': `
workload: sts
environments: [${config.environment}]
identity:
  kind: worker-binding
secrets: []
scopes: ['${STS_UTS_FEED_REVOCATION_READ.scope}']
`,
  }),
};

type SignerMint = (request: Parameters<TokenSignerDO['mint']>[0]) => Promise<TokenSignResult>;

function stubSigner(mint: SignerMint) {
  const namespace = env.STS_TOKEN_SIGNER_DO;
  return vi.spyOn(namespace, 'getByName').mockImplementation(
    name =>
      ({
        id: namespace.idFromName(name),
        mint,
      }) as unknown as DurableObjectStub<TokenSignerDO>
  );
}

function issuedFeedToken(token: string, expiresAt: number): TokenSignResult {
  return {
    status: 'signed',
    tokens: [
      {
        status: 'issued',
        audience: STS_UTS_FEED_REVOCATION_READ.audience,
        scope: STS_UTS_FEED_REVOCATION_READ.scope,
        token,
        jti: `${token}-jti`,
        expiresAt,
      },
    ],
  };
}

/** Fails the test instead of waiting out the signer's own 5 s deadline when a stub stalls. */
async function settlesWithin<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

it('mints its own feed token once, shares it, and renews it 30 s before exp', async () => {
  signUnder(stsAuthority);
  const signer = vi.spyOn(env.STS_TOKEN_SIGNER_DO, 'getByName');
  const auth = stsFeedAuth(env, config, stsAuthority);
  const signal = new AbortController().signal;

  const [first, concurrent] = await Promise.all([auth(signal), auth(signal)]);
  expect(concurrent).toBe(first);
  expect(signer).toHaveBeenCalledOnce();
  const claims = decodeJwt(first);
  expect(claims).toMatchObject({
    aud: STS_UTS_FEED_REVOCATION_READ.audience,
    scope: STS_UTS_FEED_REVOCATION_READ.scope,
    sub: 'service:sts',
  });
  const exp = claims.exp ?? 0;

  const now = vi.spyOn(Date, 'now').mockReturnValue((exp - 31) * 1000);
  expect(await auth(signal)).toBe(first);
  expect(signer).toHaveBeenCalledOnce();

  now.mockReturnValue((exp - 30) * 1000);
  const renewed = await auth(signal);
  expect(renewed).not.toBe(first);
  expect(signer).toHaveBeenCalledTimes(2);
});

it('aborts a stalled mint promptly and starts a fresh mint for the next call', async () => {
  signUnder(stsAuthority);
  const stalled = Promise.withResolvers<TokenSignResult>();
  const started = Promise.withResolvers<void>();
  const calls: string[] = [];
  stubSigner(async request => {
    calls.push(request.workload);
    if (calls.length === 1) {
      started.resolve();
      return await stalled.promise;
    }
    return issuedFeedToken('fresh-feed-token', Math.floor(Date.now() / 1000) + 300);
  });
  const auth = stsFeedAuth(env, config, stsAuthority);
  const controller = new AbortController();
  const reason = new Error('caller aborted');
  const aborted = auth(controller.signal);
  const coalesced = auth(controller.signal);
  await started.promise;
  expect(calls).toHaveLength(1);
  controller.abort(reason);
  try {
    await expect(settlesWithin(aborted, 1_000, 'aborted mint')).rejects.toBe(reason);
    await expect(settlesWithin(coalesced, 1_000, 'coalesced mint')).rejects.toBe(reason);
    const fresh = await settlesWithin(auth(new AbortController().signal), 1_000, 'next mint');
    expect(fresh).toBe('fresh-feed-token');
    expect(calls).toHaveLength(2);
  } finally {
    stalled.resolve(issuedFeedToken('abandoned-feed-token', Math.floor(Date.now() / 1000) + 300));
  }
});

it('isolates distinct signal scopes and keeps a newer cached token over a late older mint', async () => {
  signUnder(stsAuthority);
  const slow = Promise.withResolvers<TokenSignResult>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  stubSigner(async () => {
    calls += 1;
    if (calls === 1) {
      started.resolve();
      return await slow.promise;
    }
    return issuedFeedToken('newer-feed-token', Math.floor(Date.now() / 1000) + 600);
  });
  const auth = stsFeedAuth(env, config, stsAuthority);
  const slowCall = auth(new AbortController().signal);
  try {
    await started.promise;
    // A different direct signal is a different scope: it must not join the stalled mint.
    const newer = await settlesWithin(
      auth(new AbortController().signal),
      1_000,
      'independent mint'
    );
    expect(newer).toBe('newer-feed-token');
    expect(calls).toBe(2);
    slow.resolve(issuedFeedToken('older-feed-token', Math.floor(Date.now() / 1000) + 300));
    await settlesWithin(slowCall, 1_000, 'late mint');
    // The late mint's earlier expiry must not replace the newer cached token.
    expect(await auth(new AbortController().signal)).toBe('newer-feed-token');
    expect(calls).toBe(2);
  } finally {
    slow.resolve(issuedFeedToken('cleanup-feed-token', Math.floor(Date.now() / 1000) + 300));
  }
});

it('fails closed when its policy grants no feed token', async () => {
  signUnder(defaultMintAuthority);
  const empty: MintAuthority = { scopes: defaultMintAuthority.scopes, policies: loadPolicies({}) };
  const auth = stsFeedAuth(env, config, empty);
  await expect(auth(new AbortController().signal)).rejects.toThrow('feed token mint failed');
});
