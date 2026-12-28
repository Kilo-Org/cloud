import { FEED_HEAD_TYPE, type FeedHeadPayload } from '@kilocode/uts-contracts';
import { SignJWT } from 'jose';
import type { UtsSigningAlg } from '../keys/ed25519';

/**
 * A signed feed head (design 5.6): a compact JWS with header `alg` from the persisted feed key
 * metadata, `typ: kilo-feed-head+jwt` and the feed key's `kid`, over `{ iat, list_hash, rev,
 * shards }`. `iat` is the start time of the last good backfill in whole seconds, rounded down —
 * not the signing time — so every revocation committed before `iat` is in the list. `shards`
 * names the same list per shard beside `list_hash`; a verifier that knows only `list_hash`
 * ignores it and fetches the whole list as before.
 */
export async function signFeedHead(
  signingKey: CryptoKey,
  kid: string,
  payload: FeedHeadPayload,
  alg: UtsSigningAlg
): Promise<string> {
  return await new SignJWT(payload)
    .setProtectedHeader({ alg, typ: FEED_HEAD_TYPE, kid })
    .sign(signingKey);
}
