import { createHash } from 'node:crypto';
import {
  FEED_HEAD_TYPE,
  FeedHeadPayloadSchema,
  RevocationListWireSchema,
  UTS_FEED_KID_PREFIX,
  UtsJwksSchema,
  type FeedHeadPayload,
  type RevocationListWire,
} from '@kilocode/uts-contracts';
import { compactVerify, decodeProtectedHeader, importJWK } from 'jose';
import { z } from 'zod';

export type OpenedFeed = { kid: string; iat: number; list: RevocationListWire };

/** Verifies a head under the feed key of the published key set, answering its claims and kid. */
export async function verifyFeedHead(
  head: string,
  feedUrl: string
): Promise<FeedHeadPayload & { kid: string }> {
  const header = z
    .object({
      alg: z.enum(['ML-DSA-87', 'EdDSA']),
      typ: z.literal(FEED_HEAD_TYPE),
      kid: z.string(),
    })
    .parse(decodeProtectedHeader(head));
  if (!header.kid.startsWith(UTS_FEED_KID_PREFIX)) throw new Error(`not a feed kid ${header.kid}`);
  const jwks = UtsJwksSchema.parse(
    await (await fetch(new URL('/.well-known/jwks.json', feedUrl))).json()
  );
  const jwk = jwks.keys.find(key => key.kid === header.kid);
  if (jwk === undefined) throw new Error(`kid ${header.kid} is not in the key set`);
  const { payload } = await compactVerify(head, await importJWK(jwk, jwk.alg));
  return {
    kid: header.kid,
    ...FeedHeadPayloadSchema.parse(JSON.parse(new TextDecoder().decode(payload))),
  };
}

/** Verifies a list's bytes against the head's list hash, then parses it as the wire shape. */
export function verifyFeedList(bytes: Uint8Array, expectedHash: string): RevocationListWire {
  const hash = createHash('sha256').update(bytes).digest('base64url');
  if (hash !== expectedHash) throw new Error('list does not match the head hash');
  return RevocationListWireSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
}

/** Verifies a head under the feed key of the published key set, then its list by hash. */
export async function openFeed(
  head: string,
  feedUrl: string,
  listOf: (hash: string) => Promise<Uint8Array>
): Promise<OpenedFeed> {
  const claims = await verifyFeedHead(head, feedUrl);
  const list = verifyFeedList(await listOf(claims.list_hash), claims.list_hash);
  return { kid: claims.kid, iat: claims.iat, list };
}
