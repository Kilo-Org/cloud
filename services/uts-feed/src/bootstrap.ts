import type { KeySetAges } from '@kilocode/uts-contracts';
import type { Env, FeedConfig } from './env';
import { serveKeySet } from './jwks';
import {
  encodedListForHash,
  hasHeldList,
  serveHead,
  serveList,
  type FeedUnavailable,
  type HttpsReadOptions,
} from './revocation';

/**
 * One cold-start answer (design 7): the UTS key set with its two ages, the current head and the
 * list it covers. It is whole or absent, so a verifier never takes a head without the key set
 * that verifies it, and never takes a key set without its ages, so a bootstrap does not restart a
 * held key's age (`keyAges`, the key set's `Age` and `Kilo-Key-Set-Oldest-Age`).
 */
export type BootstrapRead =
  | {
      status: 'ok';
      jwks: Record<string, unknown>;
      keyAges: KeySetAges;
      head: string;
      /** The head's `iat`, in seconds, for the head-age header of the HTTPS answer. */
      headIssuedAt: number;
      /** The signers whose keys this set carries no fresh answer for; empty when complete. */
      incompleteSigners: number[];
      list: Uint8Array<ArrayBuffer>;
      /** The list's base64url encoding, cached by its verified hash in this isolate. */
      listEncoded?: string;
    }
  | FeedUnavailable
  | { status: 'misconfigured' };

export async function serveBootstrap(
  env: Env,
  config: FeedConfig,
  ctx: ExecutionContext,
  https?: HttpsReadOptions,
  owner?: string
): Promise<BootstrapRead> {
  const keySetPromise = serveKeySet(env.UTS_MINT, config.environment, ctx);
  keySetPromise.catch(() => undefined);
  // On a head cache miss, ask for the list beside the head in the same call only while this
  // isolate holds no list: a cold isolate gets head and list in one round trip, while a warm
  // isolate's head stays a tiny head-only call and `serveList` below answers from its L1 or
  // data-center cache, with no redundant multi-megabyte list RPC. When the mint Worker sends
  // the list, `serveHead` verifies it against the head's hash and caches it; a mint Worker
  // that sends no list, or a list whose hash did not match, falls back to `serveList` below.
  const head = await serveHead(env.UTS_FEED_READS, config, ctx, https, {
    list: !hasHeldList(),
    owner: https?.workload ?? owner,
  });
  // The list needs only the head's hash: fetch it in parallel with the key-set read instead of
  // waiting serially behind slow signer objects on a cold start. A verified list that arrived
  // with the head stands in for that fetch.
  const listPromise =
    head.status === 'ok' && head.listBytes !== undefined
      ? Promise.resolve({ status: 'ok' as const, bytes: head.listBytes })
      : head.status === 'ok'
        ? serveList(env.UTS_FEED_READS, config, head.listHash, ctx, https, owner)
        : Promise.resolve(null);
  listPromise.catch(() => undefined);
  const keySet = await keySetPromise;
  if (keySet.status === 'misconfigured' || head.status === 'misconfigured') {
    return { status: 'misconfigured' };
  }
  if (head.status !== 'ok') return head;
  if (keySet.status !== 'ok') return { status: 'unavailable' };
  const list = await listPromise;
  if (list === null) return { status: 'unavailable' };
  if (list.status === 'not_found') return { status: 'unavailable' };
  if (list.status !== 'ok') return list;
  return {
    status: 'ok',
    jwks: keySet.jwks,
    keyAges: {
      newest: Math.floor(keySet.ageMs / 1000),
      oldest: Math.floor(keySet.oldestAgeMs / 1000),
    },
    head: head.head,
    headIssuedAt: head.issuedAt,
    incompleteSigners: keySet.incompleteSigners,
    list: list.bytes,
    listEncoded: encodedListForHash(head.listHash, list.bytes),
  };
}
