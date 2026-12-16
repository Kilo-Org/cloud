import { describe, expect, it } from 'vitest';
import {
  mintFeedRpcProof,
  readFeedRpcSecretKeys,
  verifyFeedRpcProof,
  type FeedRpcTarget,
} from './feed-rpc-auth';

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

describe('feed RPC proofs', () => {
  it('uses the canonical v1 HMAC-SHA256 message and unpadded base64url', async () => {
    expect(await mintFeedRpcProof(CURRENT, SIGNER_KEYS, NOW)).toBe(VECTOR);
    expect(await verifyFeedRpcProof([CURRENT], SIGNER_KEYS, VECTOR, NOW)).toBe(true);
  });

  it.each([-2, -1, 0, 1, 2])('checks proofs %i buckets from the verifier clock', async offset => {
    expect(await verifyFeedRpcProof([CURRENT], SIGNER_KEYS, VECTOR, NOW + offset * 30_000)).toBe(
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
    const invalid = [
      undefined,
      null,
      {},
      42,
      '',
      `${VECTOR}=`,
      `${VECTOR.slice(0, -1)}1`,
      `A${VECTOR.slice(1)}`,
    ];
    for (const proof of invalid) {
      expect(await verifyFeedRpcProof([CURRENT], SIGNER_KEYS, proof, NOW)).toBe(false);
    }
  });

  it.each(['', ' '.repeat(32), 'a'.repeat(31), 'b'.repeat(513), `${CURRENT} key`])(
    'rejects a malformed key rather than signing or verifying with it',
    async key => {
      await expect(mintFeedRpcProof(key, SIGNER_KEYS, NOW)).rejects.toThrow();
      expect(await verifyFeedRpcProof([CURRENT, key], SIGNER_KEYS, VECTOR, NOW)).toBe(false);
    }
  );

  it('refuses proofs when no verification key was provided', async () => {
    expect(await verifyFeedRpcProof([], SIGNER_KEYS, VECTOR, NOW)).toBe(false);
  });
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
    expect(await mintFeedRpcProof(` ${CURRENT}\n`, SIGNER_KEYS, NOW)).toBe(VECTOR);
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
