/**
 * Shared verification of the revocation feed's signed heads and lists for the local end-to-end
 * scripts. A head verifies under a feed key of the published key set; a list matches its head's
 * hash and parses as the wire shape.
 */
import { createHash } from 'node:crypto';
import { ACCESS_TOKEN_ALGORITHMS } from '@kilocode/sts-contracts';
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

export type VerifiedFeedHead = FeedHeadPayload & { kid: string };
export type OpenedFeed = { kid: string; iat: number; list: RevocationListWire };

type PublishedJwks = ReturnType<typeof UtsJwksSchema.parse>;
type FeedKey = Awaited<ReturnType<typeof importJWK>>;
type FeedVerifyFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** Verifies `bytes` against the head's list hash, then parses the wire list. */
export function openFeedList(expectedHash: string, bytes: Uint8Array): RevocationListWire {
  const hash = createHash('sha256').update(bytes).digest('base64url');
  if (hash !== expectedHash) throw new Error('list does not match the head hash');
  return RevocationListWireSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
}

/**
 * Builds a verifier for the feed at `feedUrl`. The published key set and its imported keys are
 * cached; a head naming an absent kid refreshes the key set once before failing.
 */
export function createFeedVerifier(feedUrl: string, fetchImpl: FeedVerifyFetch = fetch) {
  const jwksUrl = new URL('/.well-known/jwks.json', feedUrl);
  let cachedJwks: PublishedJwks | undefined;
  const cachedKeys = new Map<string, FeedKey>();

  async function fetchJwks(): Promise<PublishedJwks> {
    cachedJwks = UtsJwksSchema.parse(await (await fetchImpl(jwksUrl)).json());
    return cachedJwks;
  }

  async function feedKey(kid: string): Promise<FeedKey> {
    const cached = cachedKeys.get(kid);
    if (cached !== undefined) return cached;
    const jwks = cachedJwks ?? (await fetchJwks());
    let jwk = jwks.keys.find(key => key.kid === kid);
    if (jwk === undefined) {
      const refreshed = await fetchJwks();
      jwk = refreshed.keys.find(key => key.kid === kid);
      if (jwk === undefined) throw new Error(`kid ${kid} is not in the key set`);
    }
    const imported = await importJWK(jwk, jwk.alg);
    cachedKeys.set(kid, imported);
    return imported;
  }

  async function openHead(head: string): Promise<VerifiedFeedHead> {
    const header = z
      .object({
        alg: z.enum(ACCESS_TOKEN_ALGORITHMS),
        typ: z.literal(FEED_HEAD_TYPE),
        kid: z.string(),
      })
      .parse(decodeProtectedHeader(head));
    if (!header.kid.startsWith(UTS_FEED_KID_PREFIX)) {
      throw new Error(`not a feed kid ${header.kid}`);
    }
    const { payload } = await compactVerify(head, await feedKey(header.kid));
    const claims = FeedHeadPayloadSchema.parse(JSON.parse(new TextDecoder().decode(payload)));
    return { ...claims, kid: header.kid };
  }

  async function open(
    head: string,
    listOf: (hash: string) => Promise<Uint8Array>
  ): Promise<OpenedFeed> {
    const verified = await openHead(head);
    const bytes = await listOf(verified.list_hash);
    const list = openFeedList(verified.list_hash, bytes);
    return { kid: verified.kid, iat: verified.iat, list };
  }

  return { openHead, openList: openFeedList, open };
}
