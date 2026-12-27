import { describe, expect, it } from 'vitest';
import {
  mintFeedRpcProof,
  readFeedRpcSecretKeys,
  verifyFeedRpcProof,
  type FeedRpcTarget,
} from './feed-rpc-auth';
import {
  UTS_RPC_AUTH_BUCKET_MS,
  UTS_RPC_AUTH_BUCKET_OFFSETS,
  UTS_RPC_AUTH_V2_PROOF_REGEX,
  utsRpcAuthBucket,
  utsRpcAuthBucketEndMs,
} from './rpc-auth-bucket';

const CURRENT = '0123456789abcdef0123456789abcdef';
const PREVIOUS = 'fedcba9876543210fedcba9876543210';
const NOW = 7 * 30_000 + 29_999;
const SIGNER_KEYS: FeedRpcTarget = {
  entrypoint: 'SignerKeys',
  method: 'jwks',
  environment: 'development',
  caller: 'uts-feed-local',
};
const HEAD: FeedRpcTarget = { ...SIGNER_KEYS, entrypoint: 'FeedReads', method: 'head' };
const VECTOR = 'FIfiovfjNWM94GyHU6jHFOMZn3LXCGOSavg6sPHAC80';

describe('RPC auth acceptance bucket', () => {
  it('defines one 30-second acceptance bucket and its exclusive end', () => {
    expect(UTS_RPC_AUTH_BUCKET_MS).toBe(30_000);
    expect(utsRpcAuthBucket(0)).toBe(0);
    expect(utsRpcAuthBucket(UTS_RPC_AUTH_BUCKET_MS - 1)).toBe(0);
    expect(utsRpcAuthBucket(UTS_RPC_AUTH_BUCKET_MS)).toBe(1);
    expect(utsRpcAuthBucketEndMs(0)).toBe(UTS_RPC_AUTH_BUCKET_MS);
    expect(utsRpcAuthBucketEndMs(UTS_RPC_AUTH_BUCKET_MS - 1)).toBe(UTS_RPC_AUTH_BUCKET_MS);
    expect(utsRpcAuthBucketEndMs(UTS_RPC_AUTH_BUCKET_MS)).toBe(2 * UTS_RPC_AUTH_BUCKET_MS);
  });

  it('exports the shared acceptance bucket offsets and v2 proof envelope regex', () => {
    expect(UTS_RPC_AUTH_BUCKET_OFFSETS).toEqual([0, -1, 1]);
    expect(UTS_RPC_AUTH_V2_PROOF_REGEX.source).toBe('^v2\\.[A-Za-z0-9_-]{64}$');
  });
});

describe('feed RPC proofs', () => {
  it('verifies v2 HMAC-SHA-384 proofs and refuses legacy v1 proofs', async () => {
    const v1 = VECTOR;
    const v2 = await mintFeedRpcProof(CURRENT, SIGNER_KEYS, NOW);
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(CURRENT),
      { name: 'HMAC', hash: 'SHA-384' },
      false,
      ['sign']
    );
    const message = encoder.encode(
      'v2\nUtsFeedRpc\nSignerKeys\njwks\ndevelopment\nuts-feed-local\n7'
    );
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
    const tag = btoa(String.fromCharCode(...mac))
      .replaceAll('+', '-')
      .replaceAll('/', '_');
    expect(v2).toBe(`v2.${tag}`);
    expect(await verifyFeedRpcProof([PREVIOUS, CURRENT], SIGNER_KEYS, v2, NOW)).toBe(true);
    expect(await verifyFeedRpcProof([PREVIOUS], SIGNER_KEYS, v2, NOW)).toBe(false);
    expect(await verifyFeedRpcProof([CURRENT], HEAD, v2, NOW)).toBe(false);
    for (const proof of [
      v1,
      v1.slice(1),
      `v2.${v1}`,
      v2.slice(3),
      v2.slice(0, -1),
      `v1.${v2.slice(3)}`,
    ]) {
      expect(await verifyFeedRpcProof([CURRENT], SIGNER_KEYS, proof, NOW)).toBe(false);
    }
  });

  it.each([-2, -1, 0, 1, 2])('checks proofs %i buckets from the verifier clock', async offset => {
    const proof = await mintFeedRpcProof(CURRENT, SIGNER_KEYS, NOW);
    expect(await verifyFeedRpcProof([CURRENT], SIGNER_KEYS, proof, NOW + offset * 30_000)).toBe(
      Math.abs(offset) <= 1
    );
  });

  const otherTargets: FeedRpcTarget[] = [
    { ...HEAD, method: 'list' },
    SIGNER_KEYS,
    { ...HEAD, entrypoint: 'WidgetGrantReads', method: 'status' },
    { ...HEAD, environment: 'production' },
    { ...HEAD, caller: 'uts-feed' },
  ];
  it.each(otherTargets)(
    'rejects a head proof for $entrypoint.$method ($environment, $caller)',
    async target => {
      const proof = await mintFeedRpcProof(CURRENT, HEAD, NOW);
      expect(await verifyFeedRpcProof([CURRENT], target, proof, NOW)).toBe(false);
    }
  );

  it('accepts a rotating previous key and refuses it after removal', async () => {
    const proof = await mintFeedRpcProof(PREVIOUS, SIGNER_KEYS, NOW);
    expect(await verifyFeedRpcProof([CURRENT, PREVIOUS], SIGNER_KEYS, proof, NOW)).toBe(true);
    expect(await verifyFeedRpcProof([CURRENT], SIGNER_KEYS, proof, NOW)).toBe(false);
  });

  it('refuses malformed, noncanonical and incorrect proofs', async () => {
    const valid = await mintFeedRpcProof(CURRENT, SIGNER_KEYS, NOW);
    const flipped = valid.at(-1) === 'A' ? 'B' : 'A';
    const invalid = [
      undefined,
      null,
      {},
      42,
      '',
      `${valid}=`,
      valid.slice(0, -1),
      `${valid.slice(0, -1)}${flipped}`,
    ];
    for (const proof of invalid) {
      expect(await verifyFeedRpcProof([CURRENT], SIGNER_KEYS, proof, NOW)).toBe(false);
    }
  });

  it.each(['', ' '.repeat(32), 'a'.repeat(31), 'b'.repeat(513), `${CURRENT} key`])(
    'rejects a malformed key rather than signing or verifying with it',
    async key => {
      const valid = await mintFeedRpcProof(CURRENT, SIGNER_KEYS, NOW);
      await expect(mintFeedRpcProof(key, SIGNER_KEYS, NOW)).rejects.toThrow();
      expect(await verifyFeedRpcProof([CURRENT, key], SIGNER_KEYS, valid, NOW)).toBe(false);
    }
  );

  it('refuses proofs when no verification key was provided', async () => {
    const valid = await mintFeedRpcProof(CURRENT, SIGNER_KEYS, NOW);
    expect(await verifyFeedRpcProof([], SIGNER_KEYS, valid, NOW)).toBe(false);
  });

  it.each(['Session-Sync', 'session_sync', ' session-sync', 'a'.repeat(64)])(
    'rejects a malformed workload caller %j when minting a proof',
    async caller => {
      const target = { ...SIGNER_KEYS, caller } as FeedRpcTarget;
      await expect(mintFeedRpcProof(CURRENT, target, NOW)).rejects.toThrow();
    }
  );
});

describe('readFeedRpcSecretKeys', () => {
  it('distinguishes absence, a previous-only rotation and trimmed current/previous keys', async () => {
    expect(readFeedRpcSecretKeys({})).toEqual({ status: 'absent' });
    expect(readFeedRpcSecretKeys({ UTS_FEED_RPC_HMAC_KEY_PREVIOUS: PREVIOUS })).toEqual({
      status: 'configured',
      keys: [PREVIOUS],
    });
    expect(
      readFeedRpcSecretKeys({
        UTS_FEED_RPC_HMAC_KEY: ` ${CURRENT}\n`,
        UTS_FEED_RPC_HMAC_KEY_PREVIOUS: PREVIOUS,
      })
    ).toEqual({ status: 'configured', keys: [CURRENT, PREVIOUS] });
    expect(await mintFeedRpcProof(` ${CURRENT}\n`, SIGNER_KEYS, NOW)).toBe(
      await mintFeedRpcProof(CURRENT, SIGNER_KEYS, NOW)
    );
  });

  it('fails closed if either explicitly configured key is malformed', () => {
    expect(
      readFeedRpcSecretKeys({
        UTS_FEED_RPC_HMAC_KEY: '  ',
        UTS_FEED_RPC_HMAC_KEY_PREVIOUS: PREVIOUS,
      })
    ).toEqual({ status: 'misconfigured', name: 'UTS_FEED_RPC_HMAC_KEY', length: 0 });
    expect(
      readFeedRpcSecretKeys({
        UTS_FEED_RPC_HMAC_KEY: CURRENT,
        UTS_FEED_RPC_HMAC_KEY_PREVIOUS: '  short  ',
      })
    ).toEqual({ status: 'misconfigured', name: 'UTS_FEED_RPC_HMAC_KEY_PREVIOUS', length: 5 });
  });
});
