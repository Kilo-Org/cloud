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
  mintDoRpcAuthV2,
  signerRpcIdentity,
  verifyDoRpcAuth,
  type DoRpcAuthConfig,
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
  vi.restoreAllMocks();
});

describe('do rpc auth: signer', () => {
  it('accepts both versions without confusing cached keys or wire formats', async () => {
    const nowMs = 7 * 30_000;
    const target = signerTarget('sign');
    const direct = { ...env, UTS_DO_RPC_HMAC_KEY: PRIMARY };
    const args = [direct, config, undefined, target, { nowMs }] as const;
    const minted = await mintDoRpcAuth(...args);
    const next = await mintDoRpcAuthV2(...args);
    if (minted.status !== 'token' || next.status !== 'token') throw new Error('Missing RPC token');
    const v1 = tokenV1(PRIMARY, target, 0, nowMs);
    const v2 = minted.token;
    expect(v2).toBe(next.token);
    const tag = createHmac('sha384', PRIMARY)
      .update(`v2\n${target.class}\n${target.method}\n${target.object}\n7`)
      .digest('base64url');
    expect(v2).toBe(`v2.${tag}`);
    const verify = async (proof: string, key = PRIMARY, scope = target) => {
      const keys = { ...direct, UTS_DO_RPC_HMAC_KEY: key };
      return (await verifyDoRpcAuth(keys, config, undefined, scope, proof, nowMs)).mode;
    };
    for (const proof of [v1, v2]) {
      expect(await verify(proof)).toBe('verified');
      expect(await verify(proof, WRONG)).toBe('refused');
      expect(await verify(proof, PRIMARY, signerTarget('other'))).toBe('refused');
    }
    for (const proof of [
      v1.slice(1),
      `v2.${v1}`,
      v2.slice(3),
      v2.slice(0, -1),
      `v1.${v2.slice(3)}`,
    ]) {
      expect(await verify(proof)).toBe('refused');
    }
  });

  it('refuses non-canonical v1 tokens whose trailing base64url pad bits are non-zero', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const nowMs = 7 * 30_000;
    const target = signerTarget('sign');
    const canonical = tokenV1(PRIMARY, target, 0, nowMs);
    expect(canonical).toHaveLength(43);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const lastIndex = alphabet.indexOf(canonical.slice(-1));
    expect(lastIndex).toBeGreaterThanOrEqual(0);
    expect(lastIndex % 4).toBe(0);
    const decode = (proof: string): Uint8Array =>
      Uint8Array.from(atob(proof.replaceAll('-', '+').replaceAll('_', '/').padEnd(44, '=')), char =>
        char.charCodeAt(0)
      );
    const canonicalBytes = decode(canonical);
    expect(canonicalBytes).toHaveLength(32);
    const keys = { ...env, UTS_DO_RPC_HMAC_KEY: PRIMARY };
    const verify = (proof: string) =>
      verifyDoRpcAuth(keys, config, undefined, target, proof, nowMs);
    await expect(verify(canonical)).resolves.toEqual({ mode: 'verified' });
    for (const offset of [1, 2, 3]) {
      const mutated = `${canonical.slice(0, -1)}${alphabet[lastIndex + offset]}`;
      expect(decode(mutated)).toEqual(canonicalBytes);
      await expect(verify(mutated)).resolves.toEqual({ mode: 'refused' });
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

  it('re-reads rotated keys and verifies v2 and v1 tokens on the fresh attempt', async () => {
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
    ).resolves.toEqual({ mode: 'verified' });
    expect(v1.reads()).toBe(2);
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
