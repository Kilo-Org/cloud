import { z } from 'zod';
import {
  feedOfFeedKid,
  signerOfPublicJwk,
  UTS_FEED_COUNT,
  UTS_SIGNER_COUNT,
  UtsFeedIndexSchema,
  UtsOidcKidSchema,
  UtsPublicJwkSchema,
  UtsSignerIndexSchema,
  type UtsPublicJwk,
} from './jwks';

/**
 * The mint Worker's named entrypoint that answers the feed Worker's signer-keys read. Only the
 * feed Worker binds it, with `props: { caller: '<feed deployment name>' }`; a service binding
 * delivers `props` to a named entrypoint, as for the STS broker. Placement does not apply to a
 * named entrypoint, so it runs where the feed Worker runs, but it does not read the signer
 * objects in place: each read forwards to one of the mint Worker's 8 EU `UtsKeySetDO` key-set
 * shards (`<environment>:keyset:<0-7>`), which serve a 5-second cached combined answer or read
 * the 16 signer objects and 2 feed objects for all feed isolates (design 3, 5.2, 5.7).
 */
export const UTS_SIGNER_KEYS_ENTRYPOINT = 'SignerKeys';

/**
 * How long a signer's last good keys stand in for its failed reads, at the mint Worker and at the
 * feed Worker alike. Both count from the signer read, as the key set's oldest-age header
 * (`UTS_JWKS_OLDEST_AGE_HEADER`) does, so a verifier that counts that header drops those keys 24
 * hours after that read too (design 5.7, 7). Feed objects' keys follow the same rule.
 */
export const UTS_SIGNER_KEYS_HOLD_MS = 24 * 60 * 60 * 1000;

/** Key-set shard copy freshness and verifier unknown-`kid` recheck interval (design 3, 5.7). */
export const UTS_KEY_SET_COPY_MS = 5 * 1000;
/** Deadline of every `SignerKeys` entrypoint-to-shard call, retries included, and read lease. */
export const UTS_KEY_SET_SHARD_DEADLINE_MS = 8 * 1000;

/**
 * The public keys one signer object publishes: its current key, its next key and retired keys,
 * then the same of its `ES384` OIDC keys.
 */
export type SignerPublicKeys = { signer: number; keys: UtsPublicJwk[] };

/** The public keys one feed object publishes for its signed heads, in the same order. */
export type FeedPublicKeys = { feed: number; keys: UtsPublicJwk[] };

/**
 * One signer in the signer-keys answer:
 * - `ok`: its keys as its signer object answered at `readAt` (epoch milliseconds), by the read
 *   that answers or, after this read's call failed, by an earlier one under 24 hours old;
 * - `misconfigured`: the object refused to load under its name or jurisdiction, a deploy error
 *   that retries cannot fix, and no keys under 24 hours old are held;
 * - `unavailable`: the call failed after its retries, and no keys under 24 hours old are held.
 */
export const SignerKeysEntrySchema = z.discriminatedUnion('status', [
  z
    .strictObject({
      signer: UtsSignerIndexSchema,
      status: z.literal('ok'),
      keys: z.array(UtsPublicJwkSchema).min(1),
      readAt: z.number().int().positive(),
    })
    .refine(
      entry => entry.keys.every(key => signerOfPublicJwk(key) === entry.signer),
      'every kid must be a token or OIDC kid of this signer'
    )
    .refine(entry => entry.keys.some(key => key.kty !== 'EC'), 'at least one token key'),
  z.strictObject({ signer: UtsSignerIndexSchema, status: z.literal('misconfigured') }),
  z.strictObject({ signer: UtsSignerIndexSchema, status: z.literal('unavailable') }),
]);
export type SignerKeysEntry = z.infer<typeof SignerKeysEntrySchema>;

/** One feed object in the signer-keys answer, with the same three states as a signer. */
export const FeedKeysEntrySchema = z.discriminatedUnion('status', [
  z
    .strictObject({
      feed: UtsFeedIndexSchema,
      status: z.literal('ok'),
      keys: z.array(UtsPublicJwkSchema).min(1),
      readAt: z.number().int().positive(),
    })
    .refine(
      entry => entry.keys.every(key => feedOfFeedKid(key.kid) === entry.feed),
      'every kid must be a feed kid of this feed object'
    ),
  z.strictObject({ feed: UtsFeedIndexSchema, status: z.literal('misconfigured') }),
  z.strictObject({ feed: UtsFeedIndexSchema, status: z.literal('unavailable') }),
]);
export type FeedKeysEntry = z.infer<typeof FeedKeysEntrySchema>;

type KeyEntry = SignerKeysEntry | FeedKeysEntry;

function kidsOf(entries: readonly KeyEntry[]): string[] {
  return entries.flatMap(entry => (entry.status === 'ok' ? entry.keys : [])).map(key => key.kid);
}

/**
 * The signer-keys answer: every signer and every feed object exactly once, and no `kid` twice.
 * The feed Worker publishes both kinds in the UTS key set (design 5.6, 5.7). A top-level field the
 * schema does not name is dropped rather than refused, so a mint Worker that adds one does not
 * break a feed Worker of an earlier release during a deploy or after a rollback of either.
 */
export const SignerKeysAnswerSchema = z
  .object({
    signers: z
      .array(SignerKeysEntrySchema)
      .length(UTS_SIGNER_COUNT)
      .refine(
        signers => new Set(signers.map(entry => entry.signer)).size === UTS_SIGNER_COUNT,
        'every signer exactly once'
      ),
    /**
     * The signers whose `ok` keys are held keys from an earlier read, not this read's answers. A
     * verifier treats a `kid` of one as unavailable (503) rather than unknown (401), so a key
     * outage never signs a user out. Optional because a mint Worker of an earlier release omits
     * it and a verifier of an earlier release drops it.
     */
    heldSigners: z.array(UtsSignerIndexSchema).optional(),
    /**
     * Every signer whose keys this answer does not carry from this read: `heldSigners` together
     * with each signer that answered `misconfigured` or `unavailable`. Sorted and unique. A reader
     * treats a `kid` of one as unavailable (503), never unknown (401). Optional because a mint
     * Worker of an earlier release omits it and a reader of an earlier release drops it.
     */
    incompleteSigners: z.array(UtsSignerIndexSchema).optional(),
    /**
     * The `ES384` OIDC kids an emergency removal took out in the last 24 hours, the longest a
     * reader holds keys. A reader drops them from the keys it holds, also when this answer's keys
     * for that signer are older than its own. Present only for a request with `oidcAlgs`.
     */
    evictedOidcKids: z.array(UtsOidcKidSchema).optional(),
    // Present only when the request asks for it (`SignerKeysRequest`): a feed Worker of the
    // release before feed objects parses the answer strictly and would refuse it. An answer
    // without it holds no feed keys; the feed Worker keeps any it holds.
    feeds: z
      .array(FeedKeysEntrySchema)
      .length(UTS_FEED_COUNT)
      .refine(
        feeds => new Set(feeds.map(entry => entry.feed)).size === UTS_FEED_COUNT,
        'every feed object exactly once'
      )
      .optional(),
  })
  .refine(answer => {
    const kids = [...kidsOf(answer.signers), ...kidsOf(answer.feeds ?? [])];
    return new Set(kids).size === kids.length;
  }, 'duplicate kid');
export type SignerKeysAnswer = z.infer<typeof SignerKeysAnswerSchema>;

/**
 * The result of one `signerKeys()` call: the whole answer, which carries each signer's keys or
 * failure; `refused` when the caller fails admission; or `misconfigured` when the key-set shard
 * refuses to load under its name or jurisdiction, a deploy error that no retry fixes.
 */
export const SignerKeysReadSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('answered'), answer: SignerKeysAnswerSchema }),
  z.strictObject({ status: z.literal('refused') }),
  z.strictObject({ status: z.literal('misconfigured') }),
]);
export type SignerKeysRead = z.infer<typeof SignerKeysReadSchema>;

/**
 * What a feed Worker asks for in a signer-keys read: `feeds: true` adds the feed objects' keys.
 * A feed Worker of the release before feed objects sends no request and parses the answer as an
 * object of `signers` alone, so the mint Worker leaves `feeds` out for it. A mint Worker of that
 * release ignores the request and answers without `feeds`, which the schema accepts.
 * `oidcAlgs: true` adds each signer's `ES384` OIDC keys: a feed Worker of the release before them
 * refuses a whole answer that lists one, so the mint Worker leaves them out unless asked.
 */
export const SignerKeysRequestSchema = z.object({
  feeds: z.literal(true).optional(),
  oidcAlgs: z.boolean().optional(),
});
export type SignerKeysRequest = z.infer<typeof SignerKeysRequestSchema>;

/**
 * The `SignerKeys` entrypoint as the feed Worker's binding exposes it. The request and the result
 * cross a deploy boundary, so each side validates what it receives (`SignerKeysRequestSchema`,
 * `SignerKeysReadSchema`). workerd gives the object an RPC call returns a disposer, and the call
 * stays open until it runs, so the caller disposes the result once it holds the validated copy.
 * https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle/
 *
 * `auth` is the feed RPC HMAC proof minted with `mintFeedRpcProof` for the target
 * `{ entrypoint: 'SignerKeys', method: 'jwks', environment, caller }`, where `caller` is the
 * feed deployment expected for the mint Worker's environment. It is required whenever
 * `UTS_FEED_RPC_HMAC_KEY` or `UTS_FEED_RPC_HMAC_KEY_PREVIOUS` is configured and unconditionally
 * in production; a missing or invalid proof, or a binding whose `props.caller` is not that feed
 * deployment, gets `{ status: 'refused' }` before any key-set shard call.
 *
 * Failure to configure a key fails closed as an answer, not a refusal: when the HMAC key is
 * misconfigured (for example explicitly blank or malformed) in any environment, or absent in
 * production, the result is `{ status: 'answered' }` with every signer marked
 * `status: 'unavailable'`, and every requested feed object likewise unavailable, never `refused`
 * or `misconfigured`. Outside production, an absent HMAC key admits the call without a proof.
 */
export type SignerKeysBinding = {
  signerKeys(request?: SignerKeysRequest, auth?: string): Promise<unknown>;
};
