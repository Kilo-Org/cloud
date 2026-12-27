import { createHmac } from 'node:crypto';
import { runInDurableObject } from 'cloudflare:test';
import {
  SignerKeysReadSchema,
  UTS_SIGNER_COUNT,
  UtsJwksSchema,
  withRpcResult,
  type SignerKeysAnswer,
  type SignerKeysBinding,
  type SignerKeysRead,
  type SignerKeysRequest,
  type UtsJwks,
} from '@kilocode/uts-contracts';
import type { RevocationFeedSource } from '@kilocode/verify';
import { calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import {
  feedRpcIdentity,
  keySetRpcIdentity,
  managerAuthRpcIdentity,
  signerRpcIdentity,
  UTS_FEED_DO_CLASS,
  UTS_KEY_SET_DO_CLASS,
  UTS_MANAGER_AUTH_DO_CLASS,
  UTS_SIGNER_DO_CLASS,
} from '../../src/dos/rpc-auth';
import { getKeySetShardStub, getSignerStub, KEY_SET_SHARD_COUNT } from '../../src/dos/stubs';
import { signFeedHead } from '../../src/feed/head';
import type { SignableClaims } from '../../src/keys/claims';
import { type FeedEntry, serializeList } from '../../src/revocation/entries';
import { config, env } from './test-env';

export const DO_RPC_FIXTURE_KEY = 'do-rpc-hmac-primary-fixture-key-0001';

export function fixtureRpcAuth(
  kind: 'signer' | 'feed' | 'keyset' | 'manager',
  method: string,
  index = 0
): string {
  const [className, object] =
    kind === 'signer'
      ? [UTS_SIGNER_DO_CLASS, signerRpcIdentity(config, index)]
      : kind === 'feed'
        ? [UTS_FEED_DO_CLASS, feedRpcIdentity(config, index)]
        : kind === 'keyset'
          ? [UTS_KEY_SET_DO_CLASS, keySetRpcIdentity(config, index)]
          : [UTS_MANAGER_AUTH_DO_CLASS, managerAuthRpcIdentity(config)];
  const bucket = Math.floor(Date.now() / 30_000);
  const tag = createHmac('sha384', DO_RPC_FIXTURE_KEY)
    .update(`v2\n${className}\n${method}\n${object}\n${bucket}`)
    .digest('base64url');
  return `v2.${tag}`;
}

/**
 * The UTS revocation feed as a verifier reads it: heads signed now under a feed key the test
 * holds, over UTS's own list serialization of `entries`.
 */
export async function utsFeed() {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(publicKey);
  const kid = `uts-feed-0-${await calculateJwkThumbprint(jwk, 'sha256')}`;
  const lists = new Map<string, Uint8Array<ArrayBuffer>>();
  const feed = {
    entries: [] as FeedEntry[],
    reachable: true,
    key: { ...jwk, kid, alg: 'EdDSA', use: 'sig' },
    source: {
      async head() {
        if (!feed.reachable) throw new Error('feed unreachable');
        const list = serializeList(feed.entries);
        lists.set(list.hash, new Uint8Array(new TextEncoder().encode(list.text)));
        return await signFeedHead(
          privateKey,
          kid,
          {
            iat: Math.floor(Date.now() / 1000),
            list_hash: list.hash,
          },
          'EdDSA'
        );
      },
      async list(hash) {
        const bytes = lists.get(hash);
        if (bytes === undefined) throw new Error('unknown list hash');
        return bytes;
      },
      async lists(hashes) {
        return hashes.map(hash => {
          const bytes = lists.get(hash);
          if (bytes === undefined) throw new Error('unknown list hash');
          return bytes;
        });
      },
    } satisfies RevocationFeedSource,
  };
  return feed;
}

/** A claim set the development signer accepts. */
export function claims(overrides: Partial<SignableClaims> = {}): SignableClaims {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: config.endpoints.issuer,
    exp: now + 600,
    aud: 'gateway',
    sub: 'user-test',
    client_id: 'kilo-cli',
    iat: now,
    jti: crypto.randomUUID(),
    scope: 'gateway:models.read',
    sid: '60223b50-29a9-491c-aa4e-22e9921874bf',
    env: 'development',
    ...overrides,
  };
}

/**
 * Durable Object storage is shared by every test in a file, so a test that needs a new signer
 * empties its storage and aborts the instance; the next call bootstraps fresh keys.
 */
export async function resetSigner(signer: number): Promise<void> {
  await runInDurableObject(getSignerStub(env, config, signer), async (_instance, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
  await restartSigner(signer);
}

/** Restarts an object: the next call runs its constructor again over the same storage. */
export async function restartSigner(signer: number): Promise<void> {
  await runInDurableObject(getSignerStub(env, config, signer), (_instance, state) =>
    state.abort('test restart')
  ).catch(() => undefined);
}

export async function resetAllSigners(): Promise<void> {
  for (let signer = 0; signer < UTS_SIGNER_COUNT; signer += 1) await resetSigner(signer);
}

/** Restarts every key-set shard, as a deploy does: it drops its copy and reloads its held keys. */
export async function resetKeySetShards(): Promise<void> {
  for (let shard = 0; shard < KEY_SET_SHARD_COUNT; shard += 1) {
    await runInDurableObject(getKeySetShardStub(env, config, shard), (_instance, state) =>
      state.abort('test restart')
    ).catch(() => undefined);
  }
}

/** One `signerKeys()` call through `binding`, validated and then disposed as the feed Worker does. */
export async function readSignerKeys(
  binding: SignerKeysBinding = env.FEED_MINT,
  request: SignerKeysRequest = { feeds: true, oidcAlgs: true }
): Promise<SignerKeysRead> {
  return withRpcResult(await binding.signerKeys(request), raw => SignerKeysReadSchema.parse(raw));
}

/** The answer the feed caller gets; any refusal fails the test. */
export async function feedAnswer(): Promise<SignerKeysAnswer> {
  const read = await readSignerKeys();
  if (read.status !== 'answered') throw new Error(`feed caller got ${read.status}`);
  return read.answer;
}

/**
 * The key set as the feed Worker builds it: every signer's keys over the SignerKeys entrypoint.
 * It restarts the key-set shards first, so the answer reflects the signer objects now.
 */
export async function keySet(): Promise<UtsJwks> {
  await resetKeySetShards();
  const answer = await feedAnswer();
  return UtsJwksSchema.parse({
    keys: answer.signers.flatMap(entry => {
      if (entry.status !== 'ok') throw new Error(`signer ${entry.signer} answered ${entry.status}`);
      return entry.keys;
    }),
  });
}
