import type { KeySetAges } from '@kilocode/uts-contracts';
import { z } from 'zod';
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
      /** When the key set's oldest keys were read, epoch ms, for the absolute header. */
      oldestReadAt: number;
      head: string;
      /** The head's `iat`, in seconds, for the head-age header of the HTTPS answer. */
      headIssuedAt: number;
      /** The signers whose keys this set carries no fresh answer for; empty when complete. */
      incompleteSigners: number[];
      list: Uint8Array<ArrayBuffer>;
    }
  | FeedUnavailable
  | { status: 'misconfigured' };

/** The key-set body this Worker serialized itself, read back as a JSON object. */
const KeySetBodySchema = z.record(z.string(), z.unknown());

export async function serveBootstrap(
  env: Env,
  config: FeedConfig,
  ctx: ExecutionContext,
  https?: HttpsReadOptions
): Promise<BootstrapRead> {
  const keySetPromise = serveKeySet(env.UTS_MINT, config.environment, ctx);
  const head = await serveHead(env.UTS_FEED_READS, config, ctx, https);
  // The list needs only the head's hash: fetch it in parallel with the key-set read instead of
  // waiting serially behind slow signer objects on a cold start.
  const listPromise =
    head.status === 'ok'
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
    jwks: KeySetBodySchema.parse(JSON.parse(keySet.body)),
    keyAges: {
      newest: Math.floor(keySet.ageMs / 1000),
      oldest: Math.floor(keySet.oldestAgeMs / 1000),
    },
    oldestReadAt: keySet.oldestReadAt,
    head: head.head,
    headIssuedAt: head.issuedAt,
    incompleteSigners: keySet.incompleteSigners,
    list: list.bytes,
  };
}
