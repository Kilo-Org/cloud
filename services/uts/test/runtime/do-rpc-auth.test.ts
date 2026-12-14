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
  type DoRpcTarget,
} from '../../src/dos/rpc-auth';
import { SIGNING_CONTINUATION_MS } from '../../src/dos/signing-continuations';
import { getFeedStub, getManagerAuthStub, getSignerStub } from '../../src/dos/stubs';
import { resetManagerKeySet, signManagerLoginJwt } from '../../src/manager/key-set';
import { grantEntry } from './oauth-support';
import { claims, resetSigner } from './support';
import { config, env } from './test-env';

/**
 * Caller authentication on the privileged Durable Objects (src/dos/rpc-auth.ts): the test pool
 * serves `UTS_DO_RPC_HMAC_KEY` and `_PREVIOUS` through `UTS_LOCAL_SECRETS` (wrangler.test.jsonc),
 * so both the DOs and `mintDoRpcAuth` read the fixture keys below. On a build without the gate,
 * every forged call here succeeds like a valid one, so the refusals are the regression proof.
 */

const PRIMARY = 'do-rpc-hmac-primary-fixture-key-0001';
const PREVIOUS = 'do-rpc-hmac-previous-fixture-key-0002';
const WRONG = 'do-rpc-hmac-wrong-fixture-key-9999';
const SIGNER = 7;
const OTHER_SIGNER = 6;

/** The token for `target` under `key`, built independently of src/dos/rpc-auth.ts. */
function token(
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

  it('still serves a legacy caller without a token and logs the legacy counter', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await signer().sign(claims())).status).toBe('signed');
    const lines = log.mock.calls.map(([line]) => String(line));
    const authLine = lines
      .map(line => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find(parsed => parsed?.['event'] === 'uts.do_rpc.auth');
    expect(authLine).toMatchObject({
      class: 'UtsSignerDO',
      method: 'sign',
      mode: 'legacy',
      reason: 'absent',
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

  it('gates the reads: forged publicKeys and head tokens are refused, legacy still works', async () => {
    await expect(feed().publicKeys(token(WRONG, feedTarget('publicKeys')))).resolves.toEqual({
      status: 'refused',
      reason: 'unauthorized',
    });
    await expect(feed().head(undefined, token(WRONG, feedTarget('head')))).resolves.toEqual({
      status: 'refused',
    });
    expect((await feed().publicKeys()).status).toBe('ok');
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
  const dual: DoRpcAuthConfig = {
    environment: 'production',
    jurisdiction: 'eu',
    doRpcAuthMode: 'dual-accept',
  };
  const enforce: DoRpcAuthConfig = { ...dual, doRpcAuthMode: 'enforce' };
  const prodTarget: DoRpcTarget = {
    class: UTS_SIGNER_DO_CLASS,
    method: 'sign',
    object: signerRpcIdentity(dual, SIGNER),
  };

  it('verifies a valid token and refuses a forged one when the bundle holds the key', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const fakeEnv = { STS: stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: PRIMARY })) };
    await expect(
      verifyDoRpcAuth(fakeEnv, dual, undefined, prodTarget, token(PRIMARY, prodTarget))
    ).resolves.toEqual({ mode: 'verified' });
    await expect(
      verifyDoRpcAuth(fakeEnv, dual, undefined, prodTarget, token(WRONG, prodTarget))
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('dual-accepts a presented token while the DO bundle is still keyless, and enforces once flipped', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const presented = token(PRIMARY, prodTarget);
    await expect(
      verifyDoRpcAuth({ STS: stsBinding(okBundle({})) }, dual, undefined, prodTarget, presented)
    ).resolves.toEqual({ mode: 'legacy', reason: 'do_bundle_pending' });
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.some(line => line.includes('uts.do_rpc.auth_legacy'))).toBe(true);
    await expect(
      verifyDoRpcAuth({ STS: stsBinding(okBundle({})) }, enforce, undefined, prodTarget, presented)
    ).resolves.toEqual({ mode: 'unavailable' });
    await expect(
      verifyDoRpcAuth({ STS: stsBinding(okBundle({})) }, enforce, undefined, prodTarget, undefined)
    ).resolves.toEqual({ mode: 'refused' });
  });

  it('fails closed on a present-but-malformed key, distinct from absent', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const fakeEnv = { STS: stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: 'too-short' })) };
    await expect(
      verifyDoRpcAuth(fakeEnv, dual, undefined, prodTarget, token(PRIMARY, prodTarget))
    ).resolves.toEqual({ mode: 'unavailable' });
    await expect(verifyDoRpcAuth(fakeEnv, dual, undefined, prodTarget, undefined)).resolves.toEqual(
      { mode: 'unavailable' }
    );
    await expect(mintDoRpcAuth(fakeEnv, dual, undefined, prodTarget)).resolves.toEqual({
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
      verifyDoRpcAuth({ STS: throwing }, dual, undefined, prodTarget, token(PRIMARY, prodTarget))
    ).resolves.toEqual({ mode: 'unavailable' });
    await expect(mintDoRpcAuth({ STS: throwing }, enforce, undefined, prodTarget)).resolves.toEqual(
      { status: 'unavailable' }
    );
  });

  it('mint degrades tokenless only in dual-accept when STS is unavailable, never in enforce', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(
      mintDoRpcAuth({ STS: stsBinding(STS_UNAVAILABLE) }, dual, undefined, prodTarget)
    ).resolves.toEqual({ status: 'absent' });
    await expect(
      mintDoRpcAuth({ STS: stsBinding(STS_UNAVAILABLE) }, enforce, undefined, prodTarget)
    ).resolves.toEqual({ status: 'unavailable' });
    const lines = error.mock.calls.map(([line]) => String(line));
    expect(lines.some(line => line.includes('uts.do_rpc.mint_unavailable'))).toBe(true);
  });

  it('mints and verifies from the direct Worker secret without calling STS.getBundle', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const binding = stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: WRONG }));
    const directEnv = { STS: binding, UTS_DO_RPC_HMAC_KEY: PRIMARY };
    const now = midBucketNow();
    const minted = await mintDoRpcAuth(directEnv, dual, undefined, prodTarget, { nowMs: now });
    expect(minted).toEqual({ status: 'token', token: token(PRIMARY, prodTarget, 0, now) });
    await expect(
      verifyDoRpcAuth(
        directEnv,
        dual,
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
        dual,
        undefined,
        prodTarget,
        token(PREVIOUS, prodTarget, 0, now),
        now
      )
    ).resolves.toEqual({ mode: 'verified' });
    expect(binding.getBundle).not.toHaveBeenCalled();
  });

  it('fails closed on a malformed direct Worker secret even when the bundle holds a valid key', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const binding = stsBinding(okBundle({ UTS_DO_RPC_HMAC_KEY: PRIMARY }));
    const badPrimary = { STS: binding, UTS_DO_RPC_HMAC_KEY: 'too-short' };
    await expect(mintDoRpcAuth(badPrimary, dual, undefined, prodTarget)).resolves.toEqual({
      status: 'misconfigured',
    });
    await expect(
      verifyDoRpcAuth(badPrimary, dual, undefined, prodTarget, token(PRIMARY, prodTarget))
    ).resolves.toEqual({ mode: 'unavailable' });
    const badPrevious = {
      STS: binding,
      UTS_DO_RPC_HMAC_KEY: PRIMARY,
      UTS_DO_RPC_HMAC_KEY_PREVIOUS: 'too-short',
    };
    await expect(mintDoRpcAuth(badPrevious, dual, undefined, prodTarget)).resolves.toEqual({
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
      mintDoRpcAuth({ STS: binding }, dual, undefined, prodTarget, { nowMs: now })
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
      mintDoRpcAuth({ STS: pending }, dual, undefined, prodTarget, { bundleTimeoutMs: 50 })
    ).resolves.toEqual({ status: 'absent' });
    // The default cap is 500 ms; the 50 ms budget must end the wait, not the old cap.
    expect(Date.now() - startedAt).toBeLessThan(400);
  });
});
