import type { KeySetAges } from '@kilocode/uts-contracts';
import type { Env, FeedConfig } from './env';
import { serveKeySet } from './jwks';
import { serveHead, serveList, type FeedUnavailable, type HttpsReadOptions } from './revocation';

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
    }
  | FeedUnavailable
  | { status: 'misconfigured' };

export async function serveBootstrap(
  env: Env,
  config: FeedConfig,
  ctx: ExecutionContext,
  https?: HttpsReadOptions
): Promise<BootstrapRead> {
  const keySetPromise = serveKeySet(env.UTS_MINT, config.environment, ctx);
  keySetPromise.catch(() => undefined);
  // On a head cache miss, ask for the list beside the head in the same call: when the mint
  // Worker sends it, `serveHead` has verified it against the head's hash and cached it, and
  // this bootstrap needs no second list round trip. A head cache hit, an older mint Worker
  // that sends no list, or a list whose hash did not match all fall back to `serveList` below.
  const head = await serveHead(env.UTS_FEED_READS, config, ctx, https, { list: true });
  // The list needs only the head's hash: fetch it in parallel with the key-set read instead of
  // waiting serially behind slow signer objects on a cold start. A verified list that arrived
  // with the head stands in for that fetch.
  const listPromise =
    head.status === 'ok' && head.listBytes !== undefined
      ? Promise.resolve({ status: 'ok' as const, bytes: head.listBytes })
      : head.status === 'ok'
        ? serveList(env.UTS_FEED_READS, config, head.listHash, ctx, https)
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
  };
}
