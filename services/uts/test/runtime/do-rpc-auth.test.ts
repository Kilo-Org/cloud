import { createHmac } from 'node:crypto';
import { runInDurableObject } from 'cloudflare:test';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  UTS_FEED_DO_CLASS,
  UTS_MANAGER_AUTH_DO_CLASS,
  UTS_SIGNER_DO_CLASS,
  feedRpcIdentity,
  managerAuthRpcIdentity,
  mintDoRpcAuth,
  signerRpcIdentity,
  verifyDoRpcAuth,
  type DoRpcAuthConfig,
  type DoRpcAuthResult,
  type DoRpcTarget,
} from '../../src/dos/rpc-auth';
import { SIGNING_CONTINUATION_MS } from '../../src/dos/signing-continuations';
import { getFeedStub, getManagerAuthStub, getSignerStub } from '../../src/dos/stubs';
import { resetManagerKeySet, signManagerLoginJwt } from '../../src/manager/key-set';
import type { SecretsEnv } from '../../src/secrets';
import { grantEntry } from './oauth-support';
import { claims, DO_RPC_FIXTURE_KEY, resetSigner } from './support';
import { config, env } from './test-env';

/**
 * Caller authentication on the privileged Durable Objects (src/dos/rpc-auth.ts): the test pool
 * serves `UTS_DO_RPC_HMAC_KEY` and `_PREVIOUS` through `UTS_LOCAL_SECRETS` (wrangler.test.jsonc),
 * so both the DOs and `mintDoRpcAuth` read the fixture keys below. On a build without the gate,
 * every forged call here succeeds like a valid one, so the refusals are the regression proof.
 */

const PRIMARY = DO_RPC_FIXTURE_KEY;
const PREVIOUS = 'do-rpc-hmac-previous-fixture-key-0002';
const WRONG = 'do-rpc-hmac-wrong-fixture-key-9999';
const SIGNER = 7;
const OTHER_SIGNER = 6;

/** The token for `target` under `key`, built independently of src/dos/rpc-auth.ts. */
function tokenV1(
  key: string,
  target: DoRpcTarget,
  bucketOffset = 0,
  nowMs: number = Date.now()
): string {
  const bucket = Math.floor(nowMs / 30_000) + bucketOffset;
  return createHmac('sha256', key)
    .update(`v1\n${target.class}\n${target.method}\n${target.object}\n${bucket}`)
    .digest('base64url');
}

function token(
  key: string,
  target: DoRpcTarget,
  bucketOffset = 0,
  nowMs: number = Date.now()
): string {
  const bucket = Math.floor(nowMs / 30_000) + bucketOffset;
  return `v2.${createHmac('sha384', key)
    .update(`v2\n${target.class}\n${target.method}\n${target.object}\n${bucket}`)
    .digest('base64url')}`;
}

const signerTarget = (method: string, signer: number = SIGNER): DoRpcTarget => ({
  class: UTS_SIGNER_DO_CLASS,
  method,
  object: signerRpcIdentity(config, signer),
});
const feedTarget = (method: string, feed = 0): DoRpcTarget => ({
  class: UTS_FEED_DO_CLASS,
  method,
  object: feedRpcIdentity(config, feed),
});
const managerTarget = (method: string): DoRpcTarget => ({
  class: UTS_MANAGER_AUTH_DO_CLASS,
  method,
  object: managerAuthRpcIdentity(config),
});

/** Mid-bucket anchor: a `-1` bucket token built here cannot drift to `-2` during the RPC. */
const midBucketNow = (): number => Math.floor(Date.now() / 30_000) * 30_000 + 15_000;

const signer = () => getSignerStub(env, config, SIGNER);
const feed = () => getFeedStub(env, config, 0);
const manager = () => getManagerAuthStub(env, config);

async function resetManagerAuth(): Promise<void> {
  await runInDurableObject(manager(), async (_instance, state) => {
    await state.storage.deleteAll();
  });
  await runInDurableObject(manager(), (_instance, state) => state.abort('test restart')).catch(
    () => undefined
  );
  resetManagerKeySet();
}

beforeAll(async () => {
  await resetSigner(SIGNER);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('do rpc auth: signer', () => {
  it('accepts v2 HMAC-SHA-384 tokens and refuses legacy v1 tokens', async () => {
    const nowMs = 7 * 30_000;
    const target = signerTarget('sign');
    const direct = { ...env, UTS_DO_RPC_HMAC_KEY: PRIMARY };
    const minted = await mintDoRpcAuth(direct, config, undefined, target, { nowMs });
    if (minted.status !== 'token') throw new Error('Missing RPC token');
    const v1 = tokenV1(PRIMARY, target, 0, nowMs);
    const v2 = minted.token;
    const tag = createHmac('sha384', PRIMARY)
      .update(`v2\n${target.class}\n${target.method}\n${target.object}\n7`)
      .digest('base64url');
    expect(v2).toBe(`v2.${tag}`);
    const verify = async (proof: string, key = PRIMARY, scope = target) => {
      const keys = { ...direct, UTS_DO_RPC_HMAC_KEY: key };
      return (await verifyDoRpcAuth(keys, config, undefined, scope, proof, nowMs)).mode;
    };
    expect(await verify(v2)).toBe('verified');
    expect(await verify(v2, WRONG)).toBe('refused');
    expect(await verify(v2, PRIMARY, signerTarget('other'))).toBe('refused');
    for (const proof of [
      v1,
      v1.slice(1),
      `v2.${v1}`,
      v2.slice(3),
      v2.slice(0, -1),
      `v1.${v2.slice(3)}`,
    ]) {
      expect(await verify(proof)).toBe('refused');
    }
  });

  it('accepts a valid token, and mintDoRpcAuth builds the documented token', async () => {
    const target = signerTarget('signMany');
    const now = Date.now();
    const minted = await mintDoRpcAuth(env, config, undefined, target, { nowMs: now });
    expect(minted).toEqual({ status: 'token', token: token(PRIMARY, target, 0, now) });
    if (minted.status !== 'token') throw new Error('minted no token');
    const result = await signer().signMany([claims()], minted.token);
    expect(result.status).toBe('signed');
  });

  it('accepts a token from the previous bucket and one signed with the previous key', async () => {
    expect(
      (await signer().sign(claims(), token(PRIMARY, signerTarget('sign'), -1, midBucketNow())))
        .status
    ).toBe('signed');
    expect((await signer().sign(claims(), token(PREVIOUS, signerTarget('sign')))).status).toBe(
      'signed'
    );
  });

  it('refuses a forged token before signing anything', async () => {
    const forged = token(WRONG, signerTarget('signMany'));
    await expect(signer().signMany([claims()], forged)).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    await expect(signer().sign(claims(), 'not-a-token')).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
  });

  it('refuses a token minted for another signer or another method', async () => {
    await expect(
      signer().signMany([claims()], token(PRIMARY, signerTarget('signMany', OTHER_SIGNER)))
    ).resolves.toEqual({ status: 'refused', reason: 'unauthorized' });
    await expect(
      signer().signMany([claims()], token(PRIMARY, signerTarget('publicKeys')))
    ).resolves.toEqual({ status: 'refused', reason: 'unauthorized' });
  });

  it('refuses a forged signCommittedBatch token before signing anything', async () => {
    const continuation = {
      key: crypto.getRandomValues(new Uint8Array(32)),
      expiresAt: Date.now() + SIGNING_CONTINUATION_MS,
    };
    await expect(
      signer().signCommittedBatch(
        [claims()],
        continuation,
        token(WRONG, signerTarget('signCommittedBatch'))
      )
    ).resolves.toEqual({ status: 'refused', reason: 'unauthorized' });
    const ok = await signer().signCommittedBatch(
      [claims()],
      continuation,
      token(PRIMARY, signerTarget('signCommittedBatch'))
    );
    try {
      expect(ok.status).toBe('signed');
    } finally {
      ok[Symbol.dispose]?.();
    }
  });

  it('refuses a token minted for another environment or jurisdiction under the same key', async () => {
    const crossEnvironment: DoRpcTarget = {
      class: UTS_SIGNER_DO_CLASS,
      method: 'sign',
      object: signerRpcIdentity(
        { environment: 'production', jurisdiction: config.jurisdiction },
        SIGNER
      ),
    };
    await expect(signer().sign(claims(), token(PRIMARY, crossEnvironment))).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    const crossJurisdiction: DoRpcTarget = {
      class: UTS_SIGNER_DO_CLASS,
      method: 'sign',
      object: signerRpcIdentity({ environment: config.environment, jurisdiction: 'eu' }, SIGNER),
    };
    await expect(signer().sign(claims(), token(PRIMARY, crossJurisdiction))).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
  });

  it('refuses a forged removeKid and keeps the kid published', async () => {
    const keys = await signer().publicKeys(token(PRIMARY, signerTarget('publicKeys')));
    if (keys.status !== 'ok') throw new Error(`answered ${keys.status}`);
    const kid = keys.keys[0]?.kid;
    if (kid === undefined) throw new Error('no published kid');
    await expect(signer().removeKid(kid, token(WRONG, signerTarget('removeKid')))).resolves.toEqual(
      { status: 'refused', reason: 'unauthorized' }
    );
    const after = await signer().publicKeys(token(PRIMARY, signerTarget('publicKeys')));
    if (after.status !== 'ok') throw new Error(`answered ${after.status}`);
    expect(after.keys.map(key => key.kid)).toContain(kid);
  });

  it('refuses a caller without a token', async () => {
    await expect(signer().sign(claims())).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
  });
});

describe('do rpc auth: feed', () => {
  it('accepts a valid publish token and refuses a forged one', async () => {
    await expect(
      feed().publish([grantEntry()], token(PRIMARY, feedTarget('publish')))
    ).resolves.toMatchObject({ status: 'stored' });
    await expect(
      feed().publish([grantEntry()], token(WRONG, feedTarget('publish')))
    ).resolves.toEqual({ status: 'refused', reason: 'unauthorized' });
  });

  it('refuses missing or forged tokens on feed reads', async () => {
    await expect(feed().publicKeys(token(WRONG, feedTarget('publicKeys')))).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    await expect(feed().head(undefined, token(WRONG, feedTarget('head')))).resolves.toEqual({
      status: 'refused',
    });
    expect((await feed().publicKeys()).status).toBe('refused');
    expect((await feed().publicKeys(token(PRIMARY, feedTarget('publicKeys')))).status).toBe('ok');
  });
});

describe('do rpc auth: manager auth', () => {
  it('refuses forged and cross-method tokens before creating the login key, then accepts a valid one', async () => {
    await resetManagerAuth();
    await expect(
      manager().signLoginJwt(token(WRONG, managerTarget('signLoginJwt')))
    ).resolves.toEqual({ status: 'refused', reason: 'unauthorized' });
    await expect(manager().signLoginJwt(token(PRIMARY, managerTarget('jwks')))).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    // Neither refusal created the login key.
    await expect(manager().jwks(token(PRIMARY, managerTarget('jwks')))).resolves.toEqual({
      status: 'ok',
      jwks: { keys: [] },
    });
    expect(
      (await manager().signLoginJwt(token(PRIMARY, managerTarget('signLoginJwt')))).status
    ).toBe('signed');
    // The wired production caller signs through mintDoRpcAuth and also succeeds.
    expect((await signManagerLoginJwt(env, config)).status).toBe('signed');
  });
});

/** A bundle answer of the secrets.test.ts shape; a fresh binding per test resets the client cache. */
function okBundle(secrets: Record<string, string>): BundleResult {
  return {
    status: 'ok',
    workload: 'uts',
    environment: 'production',
    etag: `"${crypto.randomUUID().replaceAll('-', '')}"`,
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing: [],
  };
}

const STS_UNAVAILABLE: BundleResult = {
  status: 'unavailable',
  reason: 'manager_unreachable_no_copy',
  retryAfterSeconds: 30,
};

function stsBinding(answer: BundleResult): BundleBinding {
  return {
    getBundle: vi.fn<BundleBinding['getBundle']>(async () => answer),
  } satisfies BundleBinding;
}

describe('do rpc auth: direct verify and mint against a fake STS bundle', () => {
  const brokerEnv = { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key' };
  const authConfig: DoRpcAuthConfig = {
    environment: 'production',
    jurisdiction: 'eu',
  };
  const prodTarget: DoRpcTarget = {
    class: UTS_SIGNER_DO_CLASS,
    method: 'sign',
    object: signerRpcIdentity(authConfig, SIGNER),
  };
  const ROTATED = 'do-rpc-hmac-rotated-fixture-key-0003';

  const PENDING_DEADLINE_NOW = 7 * 30_000;

  function pendingBundle() {
    const started = Promise.withResolvers<void>();
    const getBundle = vi.fn<BundleBinding['getBundle']>(() => {
      started.resolve();
      return new Promise<BundleResult>(() => undefined);
    });
    return {
      binding: { getBundle } satisfies BundleBinding,
      getBundle,
      started: started.promise,
    };
  }

  /**
   * One STS binding per key read: the first binding's `getBundle` call advances the env to the
   * next binding, so a later key read gets a fresh client rather than the first client's cache.
   */
  function sequenceBundleEnv(bindings: readonly BundleBinding[]): SecretsEnv {
    let index = 0;
    const wrapped = bindings.map((binding, i): BundleBinding => ({
      getBundle: async (...args) => {
        index = Math.min(i + 1, bindings.length - 1);
        return await binding.getBundle(...args);
      },
    }));
    const target = { ...brokerEnv } as SecretsEnv;
    Object.defineProperty(target, 'STS', {
      enumerable: true,
      get: () => wrapped[index]!,
    });
    return target;
  }

  async function advanceWithin<T>(pending: Promise<T>, ms: number): Promise<T | 'pending'> {
    let outcome: T | 'pending' = 'pending';
    void pending.then(result => {
      outcome = result;
    });
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 20 && outcome === 'pending'; i += 1) await Promise.resolve();
    return outcome;
  }

  /**
   * A direct-key env whose key pair changes between reads. Each readRpcKeys call reads the primary
   * then the previous property, so the previous getter advances the snapshot and counts one read.
   */
  function rotatingDirectEnv(readings: readonly { primary?: string; previous?: string }[]) {
    let readCount = 0;
    const current = () => readings[Math.min(readCount, readings.length - 1)]!;
    const rotating = { ...brokerEnv } as SecretsEnv;
    Object.defineProperty(rotating, 'UTS_DO_RPC_HMAC_KEY', {
      enumerable: true,
      get: () => current().primary,
    });
    Object.defineProperty(rotating, 'UTS_DO_RPC_HMAC_KEY_PREVIOUS', {
      enumerable: true,
      get: () => {
        const previous = current().previous;
        readCount++;
        return previous;
      },
    });
    return { env: rotating, reads: () => readCount };
  }

  it('verifies a valid token and refuses a forged one when the bundle holds the key', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fakeEnv = { ...brokerEnv, STS: stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: PRIMARY })) };
    await expect(
      verifyDoRpcAuth(fakeEnv, authConfig, undefined, prodTarget, token(PRIMARY, prodTarget))
    ).resolves.toEqual({ mode: 'verified' });
    await expect(
      verifyDoRpcAuth(fakeEnv, authConfig, undefined, prodTarget, token(WRONG, prodTarget))
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('fails closed without a provisioned key', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const presented = token(PRIMARY, prodTarget);
    await expect(
      mintDoRpcAuth(
        { ...brokerEnv, STS: stsBinding(okBundle({})) },
        authConfig,
        undefined,
        prodTarget
      )
    ).resolves.toEqual({ status: 'unavailable' });
    await expect(
      verifyDoRpcAuth(
        { ...brokerEnv, STS: stsBinding(okBundle({})) },
        authConfig,
        undefined,
        prodTarget,
        presented
      )
    ).resolves.toEqual({ mode: 'unavailable' });
    await expect(
      verifyDoRpcAuth(
        { ...brokerEnv, STS: stsBinding(okBundle({})) },
        authConfig,
        undefined,
        prodTarget,
        undefined
      )
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('fails closed on a present-but-malformed key, distinct from absent', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const fakeEnv = {
      ...brokerEnv,
      STS: stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: 'too-short' })),
    };
    await expect(
      verifyDoRpcAuth(fakeEnv, authConfig, undefined, prodTarget, token(PRIMARY, prodTarget))
    ).resolves.toEqual({ mode: 'unavailable' });
    await expect(mintDoRpcAuth(fakeEnv, authConfig, undefined, prodTarget)).resolves.toEqual({
      status: 'misconfigured',
    });
    const lines = error.mock.calls.map(([line]) => String(line));
    expect(lines.some(line => line.includes('uts.do_rpc.misconfigured_key'))).toBe(true);
  });

  it('answers the unavailable union instead of throwing when the bundle read throws', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const throwing: BundleBinding = {
      getBundle: vi.fn<BundleBinding['getBundle']>(async () => {
        throw new Error('binding exploded');
      }),
    };
    await expect(
      verifyDoRpcAuth(
        { ...brokerEnv, STS: throwing },
        authConfig,
        undefined,
        prodTarget,
        token(PRIMARY, prodTarget)
      )
    ).resolves.toEqual({ mode: 'unavailable' });
    await expect(
      mintDoRpcAuth({ ...brokerEnv, STS: throwing }, authConfig, undefined, prodTarget)
    ).resolves.toEqual({ status: 'unavailable' });
  });

  it('mint fails closed when STS is unavailable', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(
      mintDoRpcAuth(
        { ...brokerEnv, STS: stsBinding(STS_UNAVAILABLE) },
        authConfig,
        undefined,
        prodTarget
      )
    ).resolves.toEqual({ status: 'unavailable' });
    const lines = error.mock.calls.map(([line]) => String(line));
    expect(lines.some(line => line.includes('uts.do_rpc.mint_unavailable'))).toBe(true);
  });

  it('mints and verifies from the direct Worker secret without calling STS.getBundle', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const binding = stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: WRONG }));
    const directEnv = { ...brokerEnv, STS: binding, UTS_DO_RPC_HMAC_KEY: PRIMARY };
    const now = midBucketNow();
    const minted = await mintDoRpcAuth(directEnv, authConfig, undefined, prodTarget, {
      nowMs: now,
    });
    expect(minted).toEqual({ status: 'token', token: token(PRIMARY, prodTarget, 0, now) });
    await expect(
      verifyDoRpcAuth(
        directEnv,
        authConfig,
        undefined,
        prodTarget,
        token(PRIMARY, prodTarget, 0, now),
        now
      )
    ).resolves.toEqual({ mode: 'verified' });
    expect(binding.getBundle).not.toHaveBeenCalled();
  });

  it('verifies a rotation token under the direct previous Worker secret without the bundle', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const binding = stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: WRONG }));
    const directEnv = {
      STS: binding,
      UTS_DO_RPC_HMAC_KEY: PRIMARY,
      UTS_DO_RPC_HMAC_KEY_PREVIOUS: PREVIOUS,
    };
    const now = midBucketNow();
    await expect(
      verifyDoRpcAuth(
        directEnv,
        authConfig,
        undefined,
        prodTarget,
        token(PREVIOUS, prodTarget, 0, now),
        now
      )
    ).resolves.toEqual({ mode: 'verified' });
    expect(binding.getBundle).not.toHaveBeenCalled();
  });

  it('re-reads rotated keys and verifies v2 tokens on the fresh attempt while refusing v1', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const now = midBucketNow();
    const v2 = rotatingDirectEnv([{ primary: PRIMARY }, { primary: ROTATED, previous: PRIMARY }]);
    await expect(
      verifyDoRpcAuth(
        v2.env,
        authConfig,
        undefined,
        prodTarget,
        token(ROTATED, prodTarget, 0, now),
        now
      )
    ).resolves.toEqual({ mode: 'verified' });
    expect(v2.reads()).toBe(2);

    const v1 = rotatingDirectEnv([{ primary: PRIMARY }, { primary: ROTATED, previous: PRIMARY }]);
    await expect(
      verifyDoRpcAuth(
        v1.env,
        authConfig,
        undefined,
        prodTarget,
        tokenV1(ROTATED, prodTarget, 0, now),
        now
      )
    ).resolves.toEqual({ mode: 'refused' });
    expect(v1.reads()).toBe(1);
  });

  it('refuses a v2 token when the fresh re-read returns the same key set', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const now = midBucketNow();
    const rotating = rotatingDirectEnv([{ primary: PRIMARY }, { primary: PRIMARY }]);
    await expect(
      verifyDoRpcAuth(
        rotating.env,
        authConfig,
        undefined,
        prodTarget,
        token(ROTATED, prodTarget, 0, now),
        now
      )
    ).resolves.toEqual({ mode: 'refused' });
    expect(rotating.reads()).toBe(2);
  });

  it('refuses a v2 token signed with an unrelated key after a key rotation', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const now = midBucketNow();
    const rotating = rotatingDirectEnv([
      { primary: PRIMARY },
      { primary: ROTATED, previous: PRIMARY },
    ]);
    await expect(
      verifyDoRpcAuth(
        rotating.env,
        authConfig,
        undefined,
        prodTarget,
        token(WRONG, prodTarget, 0, now),
        now
      )
    ).resolves.toEqual({ mode: 'refused' });
    expect(rotating.reads()).toBe(2);
  });

  it('fails closed on a malformed direct Worker secret even when the bundle holds a valid key', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const binding = stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: PRIMARY }));
    const badPrimary = { ...brokerEnv, STS: binding, UTS_DO_RPC_HMAC_KEY: 'too-short' };
    await expect(mintDoRpcAuth(badPrimary, authConfig, undefined, prodTarget)).resolves.toEqual({
      status: 'misconfigured',
    });
    await expect(
      verifyDoRpcAuth(badPrimary, authConfig, undefined, prodTarget, token(PRIMARY, prodTarget))
    ).resolves.toEqual({ mode: 'unavailable' });
    const badPrevious = {
      STS: binding,
      UTS_DO_RPC_HMAC_KEY: PRIMARY,
      UTS_DO_RPC_HMAC_KEY_PREVIOUS: 'too-short',
    };
    await expect(mintDoRpcAuth(badPrevious, authConfig, undefined, prodTarget)).resolves.toEqual({
      status: 'misconfigured',
    });
    expect(binding.getBundle).not.toHaveBeenCalled();
  });

  it('falls back to the STS bundle when no direct Worker secret is set', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const binding = stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: PRIMARY }));
    const now = midBucketNow();
    await expect(
      mintDoRpcAuth({ ...brokerEnv, STS: binding }, authConfig, undefined, prodTarget, {
        nowMs: now,
      })
    ).resolves.toEqual({ status: 'token', token: token(PRIMARY, prodTarget, 0, now) });
    expect(binding.getBundle).toHaveBeenCalled();
  });

  it('bounds the initial key read to a finite caller deadline and fails closed at expiry', async () => {
    vi.useFakeTimers({ now: PENDING_DEADLINE_NOW });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const pending = pendingBundle();
    const fakeEnv = { ...brokerEnv, STS: pending.binding };
    const answer: Promise<DoRpcAuthResult> = verifyDoRpcAuth(
      fakeEnv,
      authConfig,
      undefined,
      prodTarget,
      token(PRIMARY, prodTarget, 0, PENDING_DEADLINE_NOW),
      PENDING_DEADLINE_NOW,
      PENDING_DEADLINE_NOW + 200
    );
    await pending.started;
    expect(await advanceWithin(answer, 199)).toBe('pending');
    expect(await advanceWithin(answer, 1)).toEqual({ mode: 'unavailable' });
    expect(pending.getBundle).toHaveBeenCalledOnce();
  });

  it('bounds the empty-candidate re-read to a finite caller deadline', async () => {
    vi.useFakeTimers({ now: PENDING_DEADLINE_NOW });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const empty = vi.fn<BundleBinding['getBundle']>(async () => okBundle({}));
    const pending = pendingBundle();
    const fakeEnv = sequenceBundleEnv([{ getBundle: empty }, pending.binding]);
    const answer = verifyDoRpcAuth(
      fakeEnv,
      authConfig,
      undefined,
      prodTarget,
      token(PRIMARY, prodTarget, 0, PENDING_DEADLINE_NOW),
      PENDING_DEADLINE_NOW,
      PENDING_DEADLINE_NOW + 200
    );
    await pending.started;
    expect(await advanceWithin(answer, 199)).toBe('pending');
    expect(await advanceWithin(answer, 1)).toEqual({ mode: 'unavailable' });
    expect(empty).toHaveBeenCalledOnce();
    expect(pending.getBundle).toHaveBeenCalledOnce();
  });

  it('bounds the key-rotation re-read to a finite caller deadline', async () => {
    vi.useFakeTimers({ now: PENDING_DEADLINE_NOW });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const current = vi.fn<BundleBinding['getBundle']>(async () =>
      okBundle({ UTS_DO_RPC_HMAC_KEY: PRIMARY })
    );
    const pending = pendingBundle();
    const fakeEnv = sequenceBundleEnv([{ getBundle: current }, pending.binding]);
    const answer = verifyDoRpcAuth(
      fakeEnv,
      authConfig,
      undefined,
      prodTarget,
      token(ROTATED, prodTarget, 0, PENDING_DEADLINE_NOW),
      PENDING_DEADLINE_NOW,
      PENDING_DEADLINE_NOW + 200
    );
    await pending.started;
    expect(await advanceWithin(answer, 199)).toBe('pending');
    expect(await advanceWithin(answer, 1)).toEqual({ mode: 'unavailable' });
    expect(current).toHaveBeenCalledOnce();
    expect(pending.getBundle).toHaveBeenCalledOnce();
  });

  it('fails closed without reading keys once the caller deadline has passed', async () => {
    vi.useFakeTimers({ now: PENDING_DEADLINE_NOW });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const binding = vi.fn<BundleBinding['getBundle']>(async () =>
      okBundle({ UTS_DO_RPC_HMAC_KEY: PRIMARY })
    );
    const fakeEnv = { ...brokerEnv, STS: { getBundle: binding } satisfies BundleBinding };
    await expect(
      verifyDoRpcAuth(
        fakeEnv,
        authConfig,
        undefined,
        prodTarget,
        token(PRIMARY, prodTarget, 0, PENDING_DEADLINE_NOW),
        PENDING_DEADLINE_NOW,
        PENDING_DEADLINE_NOW
      )
    ).resolves.toEqual({ mode: 'unavailable' });
    expect(binding).not.toHaveBeenCalled();
  });

  it('keeps refusing missing and malformed tokens and leaves non-finite deadlines unbounded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const binding = vi.fn<BundleBinding['getBundle']>(async () =>
      okBundle({ UTS_DO_RPC_HMAC_KEY: PRIMARY })
    );
    const fakeEnv = { ...brokerEnv, STS: { getBundle: binding } satisfies BundleBinding };
    const now = midBucketNow();
    await expect(
      verifyDoRpcAuth(fakeEnv, authConfig, undefined, prodTarget, undefined, now, now - 1)
    ).resolves.toEqual({ mode: 'refused' });
    await expect(
      verifyDoRpcAuth(
        fakeEnv,
        authConfig,
        undefined,
        prodTarget,
        'not-a-token',
        now,
        Date.now() + 5000
      )
    ).resolves.toEqual({ mode: 'refused' });
    await expect(
      verifyDoRpcAuth(
        fakeEnv,
        authConfig,
        undefined,
        prodTarget,
        token(PRIMARY, prodTarget, 0, now),
        now,
        Number.NaN
      )
    ).resolves.toEqual({ mode: 'verified' });
  });

  it('honours a shorter bundle budget for a caller with a bounded window', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pending: BundleBinding = {
      getBundle: vi.fn<BundleBinding['getBundle']>(
        () => new Promise<BundleResult>(() => undefined)
      ),
    };
    const startedAt = Date.now();
    await expect(
      mintDoRpcAuth({ ...brokerEnv, STS: pending }, authConfig, undefined, prodTarget, {
        bundleTimeoutMs: 50,
      })
    ).resolves.toEqual({ status: 'unavailable' });
    // The default cap is 500 ms; the 50 ms budget must end the wait, not the old cap.
    expect(Date.now() - startedAt).toBeLessThan(400);
  });
});
