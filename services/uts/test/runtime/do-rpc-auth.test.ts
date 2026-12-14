import { createHmac } from 'node:crypto';
import { runInDurableObject } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  MANAGER_AUTH_RPC_IDENTITY,
  UTS_FEED_DO_CLASS,
  UTS_MANAGER_AUTH_DO_CLASS,
  UTS_SIGNER_DO_CLASS,
  feedRpcIdentity,
  mintDoRpcAuth,
  signerRpcIdentity,
  type DoRpcTarget,
} from '../../src/dos/rpc-auth';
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
  object: signerRpcIdentity(signer),
});
const feedTarget = (method: string, feed = 0): DoRpcTarget => ({
  class: UTS_FEED_DO_CLASS,
  method,
  object: feedRpcIdentity(feed),
});
const managerTarget = (method: string): DoRpcTarget => ({
  class: UTS_MANAGER_AUTH_DO_CLASS,
  method,
  object: MANAGER_AUTH_RPC_IDENTITY,
});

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
    const minted = await mintDoRpcAuth(env, config, undefined, target, now);
    expect(minted).toBe(token(PRIMARY, target, 0, now));
    const result = await signer().signMany([claims()], minted);
    expect(result.status).toBe('signed');
  });

  it('accepts a token from the previous bucket and one signed with the previous key', async () => {
    expect((await signer().sign(claims(), token(PRIMARY, signerTarget('sign'), -1))).status).toBe(
      'signed'
    );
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
