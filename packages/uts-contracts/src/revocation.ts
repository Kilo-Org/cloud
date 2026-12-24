import {
  FEED_INLINE_LIST_MAX_BYTES,
  FEED_SHARD_COUNT,
  parseIncompleteSignersHeader,
  STS_UTS_FEED_REVOCATION_READ,
  STS_UTS_FEED_WIDGET_READ,
} from '@kilocode/sts-contracts/service-names';
import { z } from 'zod';
import { type UtsEnvironment } from './environment';
import { UtsSignerIndexSchema } from './jwks';
import { readCapped } from './read-capped';

export {
  FEED_HEAD_TYPE,
  FEED_INLINE_LIST_MAX_BYTES,
  FEED_MAX_FUTURE_MS,
  FEED_SHARD_COUNT,
  orgMembershipRevocationKey,
} from '@kilocode/sts-contracts/service-names';

/**
 * The UTS revocation feed (design 5.6, 7): a signed head and the list it covers, served by the
 * feed Worker over a service binding (`FeedReader`) and, for Vercel and Fly, over HTTPS. The
 * shapes match `@kilocode/verify` (phase 2), which verifies them; this module holds the shapes UTS
 * publishes and the transports that implement the library's ports.
 */

const Base64Url32Schema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** The base64url SHA-256 of the list bytes, which names the list. */
export const FeedListHashSchema = Base64Url32Schema;

/**
 * The payload UTS signs: when the feed object signed it, as a JWT NumericDate in seconds, and the
 * base64url SHA-256 of the list bytes it covers. `shards` names the same list per shard (exactly
 * `FEED_SHARD_COUNT` shard list hashes, in shard order) beside `list_hash`, which stays required
 * so a verifier that knows only the whole list keeps working unchanged.
 */
export const FeedHeadPayloadSchema = z.strictObject({
  iat: z.number().int().nonnegative(),
  list_hash: FeedListHashSchema,
  rev: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  shards: z.array(FeedListHashSchema).length(FEED_SHARD_COUNT).optional(),
});
export type FeedHeadPayload = z.infer<typeof FeedHeadPayloadSchema>;

/**
 * The list as UTS serves it: UTF-8 JSON. Times are JWT NumericDates in seconds; a token issued at
 * or before its subject's `revoked_before` is revoked. Every array is sorted and every key of
 * `revoked_before` in ascending order, so equal contents give equal bytes and the same hash.
 */
export const RevocationListWireSchema = z.strictObject({
  revoked_before: z.record(z.string().min(1), z.number().int().nonnegative()),
  /** Revoked grant, third-party family, device session and sandbox grant ids (`sid`). */
  revoked_sids: z.array(z.string().min(1)),
  /** Signing key ids removed in an emergency rotation. */
  revoked_kids: z.array(z.string().min(1)),
  /** Revoked PAT and org bot key ids. */
  revoked_pat_ids: z.array(z.string().min(1)),
  blocked_accounts: z.array(z.string().min(1)),
});
export type RevocationListWire = z.infer<typeof RevocationListWireSchema>;

/** Paths on the feed Worker's origin (`UTS_ENDPOINTS[env].feedOrigin`). */
export const UTS_FEED_HEAD_PATH = '/revocation/head';
/** Followed by the list hash. */
export const UTS_FEED_LIST_PATH_PREFIX = '/revocation/list/';
/** Batched list read: `?hashes=<hash>,<hash>...` answers one line per hash as NDJSON. */
export const UTS_FEED_LISTS_PATH = '/revocation/lists';
export const UTS_BOOTSTRAP_PATH = '/revocation/bootstrap';

/**
 * The STS audience and scope of the authenticated HTTPS feed (design 5.6). A Vercel or Fly
 * verifier sends an STS service token for exactly this audience and scope on every head, list and
 * bootstrap request; STS mints one only for a workload its policy lists.
 */
export const UTS_FEED_AUDIENCE = STS_UTS_FEED_REVOCATION_READ.audience;
export const UTS_FEED_READ_SCOPE = STS_UTS_FEED_REVOCATION_READ.scope;
export const UTS_FEED_WIDGET_SCOPE = STS_UTS_FEED_WIDGET_READ.scope;

/**
 * The STS workloads whose tokens the HTTPS feed admits, per environment: the web app (`web`, the
 * `kilocode-app` Vercel project) and the AI gateway (`ai-gateway`, the `kilocode-ai-gateway`
 * project). The names are the STS policy's workload names (decision Q84): the gateway's workload
 * is `ai-gateway`, while its user audience stays `kilo-gateway`. A valid token of any other
 * workload is refused with 403.
 */
export const UTS_FEED_HTTPS_WORKLOADS: Readonly<Record<UtsEnvironment, readonly string[]>> = {
  production: ['web', 'ai-gateway'],
  development: ['web', 'ai-gateway'],
};

/** Whole seconds since the served head's `iat`, on every HTTPS head and bootstrap answer. */
export const UTS_FEED_HEAD_AGE_HEADER = 'Kilo-Feed-Head-Age';

/**
 * The oldest head the feed Worker serves, in milliseconds. A head's `iat` is the start of its
 * object's last good backfill, which runs every 5 seconds and is given up after 10; the cache
 * adds 5 seconds. A head an object answers older than this counts as that object failing, so a
 * stalled object hands over to the other one, and a verifier (which refuses heads over 30
 * seconds old) keeps 10 seconds of margin.
 */
export const UTS_FEED_HEAD_MAX_SERVED_AGE_MS = 20 * 1000;

/**
 * The cross-worker revocation feed read budgets, in milliseconds. The feed Worker's outer
 * timeouts bound each object attempt and the mint Worker's `FeedReads` inner call deadlines;
 * deriving the inner call budgets from the outer timeouts keeps them from silently drifting past
 * the caller's timeout.
 */

/** A feed object gets this long to answer a list read before the next one is read. */
export const UTS_FEED_OBJECT_TIMEOUT_MS = 1_000;

/** Per-object call budget for list and lists reads after the DO RPC bundle mint. */
export const UTS_FEED_OBJECT_CALL_DEADLINE_MS = UTS_FEED_OBJECT_TIMEOUT_MS - 200;

/** A feed object gets this long to answer a head read. */
export const UTS_FEED_HEAD_TIMEOUT_MS = 1_400;

/** How long a head read waits for the start feed before also reading the next object. */
export const UTS_FEED_HEAD_HEDGE_DELAY_MS = 300;

/**
 * Total budget for admission, minting the DO RPC bundle, and calling the head object, kept under
 * the feed Worker's head timeout so cold prep cannot overrun it.
 */
export const UTS_FEED_HEAD_TOTAL_CALL_DEADLINE_MS = UTS_FEED_HEAD_TIMEOUT_MS - 50;

/** Let a cold or cross-region head object use most of the feed Worker's head window. */
export const UTS_FEED_HEAD_OBJECT_CALL_DEADLINE_MS = UTS_FEED_HEAD_TIMEOUT_MS - 300;

/**
 * The two ages of a UTS key set in whole seconds, measured at the feed Worker when it answers:
 * `newest` is its `Age` (since the newest signer keys were read), `oldest` its
 * `Kilo-Key-Set-Oldest-Age` (since the oldest held keys were read). A verifier counts the
 * 5-minute lifetime from `newest` and the 24-hour last-good limit from `oldest`, so a bootstrap
 * never restarts a held key's age (coordination with phases 2 and 4).
 */
export const KeySetAgesSchema = z
  .strictObject({
    newest: z.number().int().nonnegative(),
    oldest: z.number().int().nonnegative(),
  })
  .refine(ages => ages.newest <= ages.oldest, 'newest age above oldest age');
export type KeySetAges = z.infer<typeof KeySetAgesSchema>;

/**
 * The HTTPS bootstrap body: the UTS key set as served at `jwks_uri`, its ages, the current head,
 * and the list bytes that head covers as base64url (JSON cannot carry raw bytes, and the hash
 * covers the exact bytes). The response carries the same ages as `Age` and
 * `Kilo-Key-Set-Oldest-Age`, and the incomplete signers as the `Kilo-Key-Set-Incomplete-Signers`
 * header alone: the body keeps exactly the shape every reader release accepts.
 */
export const UtsBootstrapWireSchema = z.strictObject({
  jwks: z.record(z.string(), z.unknown()),
  key_ages: KeySetAgesSchema,
  head: z.string().min(1),
  list: z.string().regex(/^[A-Za-z0-9_-]*$/),
});
export type UtsBootstrapWire = z.infer<typeof UtsBootstrapWireSchema>;

/**
 * The feed Worker's named entrypoint for Worker verifiers. A verifier binds it with its own
 * deployed name as `props.caller` (a repository check); the feed Worker refuses a binding without
 * one.
 */
export const UTS_FEED_READER_ENTRYPOINT = 'FeedReader';

/**
 * The mint Worker's named entrypoint through which the feed Worker reads the two feed objects.
 * Only the mint Worker binds the feed objects, so only it writes to them (design 5.7).
 */
export const UTS_FEED_READS_ENTRYPOINT = 'FeedReads';

/** The mint Worker's named entrypoint that answers widget-grant liveness for the feed Worker. */
export const UTS_WIDGET_GRANT_READS_ENTRYPOINT = 'WidgetGrantReads';

const Bytes = z.instanceof(Uint8Array);

const Refused = z.strictObject({ status: z.literal('refused') });
const Unavailable = z.strictObject({
  status: z.literal('unavailable'),
  retryAfterSeconds: z.number().int().positive(),
});

/**
 * The most list text one `FeedReads` answer carries: the same 16 MiB bound the HTTPS feed reads
 * a list body under (`LIST_BODY_LIMIT` below), applied to the list's characters. A list a head
 * covers is a few megabytes at the entry cap, so the bound leaves headroom and still stops an
 * answer from handing one isolate more than a list body may hold.
 */
export const FEED_READS_LIST_MAX_LENGTH = 16 * 1024 * 1024;

/** The most bytes one list body, or one list entry of a batch, may carry. */
export const UTS_FEED_LIST_BODY_LIMIT = 16 * 1024 * 1024;

/**
 * Cloudflare's Workers RPC message limit, including the serialized answer's own framing.
 * A batched list answer must stay under it with room for its array and entry framing.
 */
const WORKERS_RPC_MESSAGE_LIMIT_BYTES = 32 * 1024 * 1024;
const BATCH_RPC_FRAMING_BYTES = 64 * 1024;

/**
 * The most list bytes one batched list read may carry in total across all its entries: enough for
 * a complete set of shards (whose lists sum to about the whole list) plus JSON framing headroom,
 * a hard cap on repeated hashes, and leaving room for RPC message framing inside Cloudflare's
 * 32 MiB limit.
 */
export const FEED_LISTS_MAX_TOTAL_BYTES = WORKERS_RPC_MESSAGE_LIMIT_BYTES - BATCH_RPC_FRAMING_BYTES;

/**
 * What one feed object answers through `FeedReads`: its current head with the list hash it
 * covers and its signing time (NumericDate seconds); `unavailable` while the object holds no
 * fresh backfill (it never signs a list it cannot vouch for) or its call failed; `misconfigured`
 * when the object refused to load under its name or jurisdiction; `refused` when the binding's
 * `props.caller` is not the feed Worker's own environment. The `ok` answer carries the list text
 * itself only when the caller asked for it (`FeedHeadOptions`): an older feed Worker never
 * asks, so an older mint Worker never sends a field its strict schema would refuse, and a newer
 * caller against an older mint Worker simply gets no `list` and reads the list separately.
 */
export const FeedReadsHeadSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    head: z.string().min(1),
    listHash: FeedListHashSchema,
    issuedAt: z.number().int().nonnegative(),
    list: z.string().min(1).max(FEED_READS_LIST_MAX_LENGTH).optional(),
  }),
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('misconfigured') }),
  Refused,
]);
export type FeedReadsHead = z.infer<typeof FeedReadsHeadSchema>;

/**
 * The options of one `FeedReads.head` read: `list: true` asks the feed object for the exact
 * list its returned head covers (`head.list_hash`) in the same call, so a cold bootstrap skips
 * the second round trip. Absent or false, the answer is the head alone, as every earlier
 * release sends and accepts.
 */
export type FeedHeadOptions = { list?: boolean };

/** The list text of one of the object's recent lists, by hash, or `not_found`. */
export const FeedReadsListSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    list: z.string().min(1).max(FEED_READS_LIST_MAX_LENGTH),
  }),
  z.strictObject({ status: z.literal('not_found') }),
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('misconfigured') }),
  Refused,
]);
export type FeedReadsList = z.infer<typeof FeedReadsListSchema>;

/** The hashes one batched list read names: one through `FEED_SHARD_COUNT`, in request order. */
export const FeedListHashesSchema = z.array(FeedListHashSchema).min(1).max(FEED_SHARD_COUNT);

const FeedReadsListEntrySchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    list: z.string().min(1).max(FEED_READS_LIST_MAX_LENGTH),
  }),
  z.strictObject({ status: z.literal('not_found') }),
]);

/** One batched list answer: an entry per requested hash, in request order. */
export const FeedReadsListsSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    lists: z
      .array(FeedReadsListEntrySchema)
      .min(1)
      .max(FEED_SHARD_COUNT)
      .refine(
        entries =>
          entries.reduce(
            (total, entry) => total + (entry.status === 'ok' ? entry.list.length : 0),
            0
          ) <= FEED_LISTS_MAX_TOTAL_BYTES,
        'batched lists exceed the total list limit'
      ),
  }),
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('misconfigured') }),
  z.strictObject({ status: z.literal('too_large') }),
  Refused,
]);
export type FeedReadsLists = z.infer<typeof FeedReadsListsSchema>;

/** The `FeedReads` entrypoint as the feed Worker's binding exposes it; results are validated. */
export type FeedReadsBinding = {
  head(feed: number, options?: FeedHeadOptions, auth?: string): Promise<unknown>;
  list(feed: number, listHash: string, auth?: string): Promise<unknown>;
  lists(feed: number, listHashes: readonly string[], auth?: string): Promise<unknown>;
};

/**
 * The `ok` head answer carries the list the head covers only when the caller asked for it
 * (`FeedReaderHeadOptions.heldListHash` differs from the head's hash) and the feed Worker
 * already holds its verified bytes locally. An older feed Worker never sends it, and a newer
 * feed Worker sends it only to a caller that asked, so a caller of an earlier release that
 * parses this answer strictly never sees a field it does not know.
 */
export const FeedReaderHeadSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    head: z.string().min(1),
    list: Bytes.optional(),
  }),
  Unavailable,
  Refused,
]);

/**
 * The options of one `FeedReader.head` read: `heldListHash` is the list hash of the list the
 * caller already holds verified, so the answer can carry the changed list inline when it
 * differs. Absent, the answer is the head alone, as every earlier release sends and accepts.
 */
export type FeedReaderHeadOptions = { heldListHash?: string };
export const FeedReaderListSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), list: Bytes }),
  z.strictObject({ status: z.literal('not_found') }),
  Unavailable,
  Refused,
]);
const FeedReaderListEntrySchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    list: Bytes.refine(
      bytes => bytes.byteLength <= UTS_FEED_LIST_BODY_LIMIT,
      'batched list exceeds the list body limit'
    ),
  }),
  z.strictObject({ status: z.literal('not_found') }),
]);
/** A batched `FeedReader.lists` answer: one entry per requested hash, in request order. */
export const FeedReaderListsSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    lists: z
      .array(FeedReaderListEntrySchema)
      .min(1)
      .max(FEED_SHARD_COUNT)
      .refine(
        entries =>
          entries.reduce(
            (total, entry) => total + (entry.status === 'ok' ? entry.list.byteLength : 0),
            0
          ) <= FEED_LISTS_MAX_TOTAL_BYTES,
        'batched lists exceed the total list limit'
      ),
  }),
  Unavailable,
  z.strictObject({ status: z.literal('too_large') }),
  Refused,
]);
export const FeedReaderBootstrapSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    jwks: z.record(z.string(), z.unknown()),
    keyAges: KeySetAgesSchema,
    head: z.string().min(1),
    list: Bytes,
    /** The signers this set carries no fresh answer for; see `SignerKeysAnswerSchema`. */
    incompleteSigners: z.array(UtsSignerIndexSchema).optional(),
  }),
  Unavailable,
  Refused,
]);
/** The key set with its two ages, from the feed Worker's held set; no feed object is read. */
export const FeedReaderJwksSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    jwks: z.record(z.string(), z.unknown()),
    keyAges: KeySetAgesSchema,
    incompleteSigners: z.array(UtsSignerIndexSchema).optional(),
  }),
  Unavailable,
  Refused,
]);
export type FeedReaderHead = z.infer<typeof FeedReaderHeadSchema>;
export type FeedReaderList = z.infer<typeof FeedReaderListSchema>;
export type FeedReaderLists = z.infer<typeof FeedReaderListsSchema>;
export type FeedReaderBootstrap = z.infer<typeof FeedReaderBootstrapSchema>;
export type FeedReaderJwks = z.infer<typeof FeedReaderJwksSchema>;

/**
 * The widget-grant revocation answer from the UTS identity store, never the shared feed.
 * `held` names the grants that are otherwise live but whose account a prepared authority hold
 * masks: a caller suppresses their delivery without retiring the row, so delivery resumes when
 * the hold clears. A caller asks for it (`options.held`) so a feed Worker of an earlier release,
 * which parses the answer strictly, keeps accepting one that omits it.
 */
export const WidgetGrantRevocationsSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    revoked: z.array(z.uuid()).max(200),
    held: z.array(z.uuid()).max(200).optional(),
  }),
  Unavailable,
  Refused,
]);
export type WidgetGrantRevocations = z.infer<typeof WidgetGrantRevocationsSchema>;

/** The sids one widget-grant status read accepts: 1 to 200 grant ids. */
export const WidgetGrantStatusSidsSchema = z.array(z.uuid()).min(1).max(200);

/** The options of one widget-grant status read: `held` only when the caller asks for held grants. */
export const WidgetGrantStatusOptionsSchema = z.object({ held: z.boolean().optional() });

/** The `WidgetGrantReads` entrypoint as the feed Worker's binding exposes it. */
export type WidgetGrantReadsBinding = {
  status(sids: readonly string[], options?: { held?: boolean }, auth?: string): Promise<unknown>;
};

/** The `FeedReader` entrypoint as a verifier's binding exposes it; results are validated. */
export type FeedReaderBinding = {
  head(options?: FeedReaderHeadOptions, auth?: string): Promise<unknown>;
  list(listHash: string, auth?: string): Promise<unknown>;
  /**
   * Several lists in one read, answering `ok` with one entry per hash in request order. An older
   * feed Worker does not implement it, so callers fall back to per-hash `list` reads.
   */
  lists?(listHashes: readonly string[], auth?: string): Promise<unknown>;
  /**
   * `options.incompleteSigners` also names the signers whose keys the set carries no fresh
   * answer for. A reader asks for it only when it treats such a key as unavailable (503): a
   * verifier of an earlier release parses the answer strictly and would refuse a field it does not
   * know, so the feed Worker never carries it in the default answer.
   */
  bootstrap(options?: { incompleteSigners?: boolean }, auth?: string): Promise<unknown>;
  /** `options.incompleteSigners` as for `bootstrap`. */
  jwks(options?: { incompleteSigners?: boolean }, auth?: string): Promise<unknown>;
  /**
   * Which of these widget grants the identity store no longer holds as active. It reads the
   * grant rows, not the shared revocation feed, so a long-lived widget needs no feed entry.
   * `options.held` also names the live grants a prepared authority hold masks.
   */
  widgetRevocations?(
    sids: readonly string[],
    options?: { held?: boolean },
    auth?: string
  ): Promise<unknown>;
};

/**
 * `@kilocode/verify`'s `JwksSource` for a UTS set, declared here with the same shape: the key-set
 * body, `age` (the set's `Age`, `keyAges.newest`) and `oldestAge` (`Kilo-Key-Set-Oldest-Age`,
 * `keyAges.oldest`), whole seconds. The library allows null ages only for an STS set; this source
 * never answers them. Any rejection is a failed fetch.
 */
export type JwksSourcePort = (signal: AbortSignal) => Promise<{
  body: unknown;
  age: number;
  oldestAge: number;
  /** The signers this set carries no fresh answer for, per the response header. */
  incompleteSigners?: readonly number[] | null;
}>;

/**
 * `@kilocode/verify`'s `RevocationFeedSource`, declared here with the same shape so UTS can
 * implement it without depending on the library. Any rejection is a failed fetch.
 *
 * One `RevocationFeedSourcePort.head` answer: the compact JWS head alone, as every earlier
 * source answers, or the head with the list it covers beside it when the source holds that
 * list locally and the caller's held hash differs from the head's. The library verifies the
 * head first and the inline list against the head's hash exactly as a fetched list.
 */
export type RevocationFeedHeadAnswerPort =
  | string
  | { head: string; list?: Uint8Array<ArrayBuffer> };

export type RevocationFeedSourcePort = {
  /** The head alone, as every earlier source answers it. */
  head(signal: AbortSignal): Promise<string>;
  /** The head, with the changed list beside it when this source holds it locally. */
  head(signal: AbortSignal, heldListHash?: string): Promise<RevocationFeedHeadAnswerPort>;
  list(listHash: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
  /** The list bytes for each hash in `listHashes`, in the same order, in one batched read. */
  lists(
    listHashes: readonly string[],
    signal: AbortSignal
  ): Promise<readonly Uint8Array<ArrayBuffer>[]>;
};

/**
 * `@kilocode/verify`'s `UtsBootstrapAnswer` and `UtsBootstrapSource`, with the same shapes. A
 * bootstrap without valid `keyAges` is refused (fail closed).
 */
export type UtsBootstrapAnswerPort = {
  jwks: unknown;
  keyAges: KeySetAges;
  head: string;
  list: Uint8Array<ArrayBuffer>;
  /** The signers this set carries no fresh answer for; absent when every signer answered. */
  incompleteSigners?: readonly number[] | null;
};
export type UtsBootstrapSourcePort = (signal: AbortSignal) => Promise<UtsBootstrapAnswerPort>;

export type UtsFeedSources = {
  feed: RevocationFeedSourcePort;
  bootstrap: UtsBootstrapSourcePort;
};

/**
 * `Symbol.dispose` where the runtime has one. ES2024 defines none, so a consumer built for it
 * reads it here rather than from its lib; workerd and current Node have it.
 */
const runtimeDispose: unknown = Reflect.get(Symbol, 'dispose');
const DISPOSE = typeof runtimeDispose === 'symbol' ? runtimeDispose : undefined;

/**
 * Runs the RPC disposer of `result`, which workerd gives every object an RPC call returns. A
 * result that is not an object carries none, nor does any result where the runtime has no
 * `Symbol.dispose`.
 */
export function disposeRpcResult(result: unknown): void {
  if (DISPOSE === undefined || typeof result !== 'object' || result === null) return;
  try {
    const dispose: unknown = Reflect.get(result, DISPOSE);
    if (typeof dispose !== 'function') return;
    dispose.call(result);
  } catch {
    // Never mask a callback outcome or turn a late-result disposal into an unhandled rejection.
  }
}

/**
 * Runs a synchronous `use(result)` and disposes `result` in a `finally` block, whether `use`
 * returns or throws. `use` must copy or parse plain data synchronously; disposal runs as soon as
 * `use` returns, so never pass an async callback.
 */
export function withRpcResult<T>(result: unknown, use: (raw: unknown) => T): T {
  try {
    return use(result);
  } finally {
    disposeRpcResult(result);
  }
}

/** Shallow-copies and disposes an RPC object result. No-value methods return `void`. */
export function plainRpcCopy<T extends object | null | void>(result: T): T {
  return result === null || result === undefined
    ? result
    : withRpcResult(result, () => ({ ...result }));
}

export async function plainRpcResult<P extends PromiseLike<object | null | void>>(
  pending: P
): Promise<Awaited<P>> {
  return plainRpcCopy(await pending);
}

/**
 * The structural shape of a schema `rpcCall` can validate an RPC answer with: a Zod schema
 * satisfies it, and so does any hand-written `safeParse`, which lets a consumer with no `zod`
 * dependency of its own still race and validate its binding calls through this module.
 */
export type SafeParseSchema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false; error?: unknown };
};

/**
 * An RPC answer did not match the schema it was validated against. `cause` is the schema's own
 * failure (a ZodError for a Zod schema); the answer was still disposed exactly once.
 */
export class RpcInvalidAnswerError extends Error {
  constructor(cause?: unknown) {
    super(
      'the RPC answer did not match the expected schema',
      cause === undefined ? undefined : { cause }
    );
    this.name = 'RpcInvalidAnswerError';
  }
}

/**
 * The validated result of one RPC call, or a rejection when `signal` aborts first. The parse
 * copies the result, which is then disposed exactly once: an arrived result in the `finally`
 * below, a result the abort left behind when it lands. Only the abort outcome attaches that late
 * disposer, so a result the schema refuses is never disposed twice. An answer the schema refuses
 * rejects with `RpcInvalidAnswerError` (its `cause` is the schema's failure), never a raw parse
 * error, so a caller can tell a contract breach from a failed call by class alone.
 */
async function rpcCallWithSchema<T>(
  call: () => Promise<unknown>,
  schema: SafeParseSchema<T>,
  signal: AbortSignal
): Promise<T> {
  signal.throwIfAborted();
  // A call that throws synchronously rejects like one whose promise rejects.
  const pending = new Promise<unknown>(resolve => resolve(call()));
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  let held = false;
  try {
    const result = await Promise.race([pending, aborted.promise]);
    held = true;
    return withRpcResult(result, raw => {
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new RpcInvalidAnswerError(parsed.error);
      return parsed.data;
    });
  } catch (error) {
    if (!held) void pending.then(disposeRpcResult, () => undefined);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function rpcCall<Schema extends z.ZodType>(
  call: () => Promise<unknown>,
  schema: Schema,
  signal: AbortSignal
): Promise<z.output<Schema>> {
  return rpcCallWithSchema<z.output<Schema>>(call, schema, signal);
}

/** The outcome of `raceRpcCall`: the validated answer, or why none arrived in time. */
export type RaceRpcResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'failed'; error: unknown }
  | { status: 'timed_out' }
  | { status: 'invalid'; error: unknown };

/**
 * One RPC call raced against `timeoutMs` on an `AbortController` the caller cannot touch, so a
 * fake-timer test drives it with `setTimeout` alone. The callback receives the race's
 * `AbortSignal`, so work inside it aborts at the timeout too. The answer is validated and disposed
 * exactly once on every outcome; a result that lands after the timeout is only disposed. A schema
 * refusal answers `invalid` (with the schema's failure beside it), a rejection answers `failed`,
 * and the timer answering first answers `timed_out`.
 */
export async function raceRpcCall<T>(
  call: (signal: AbortSignal) => Promise<unknown>,
  schema: SafeParseSchema<T>,
  timeoutMs: number
): Promise<RaceRpcResult<T>> {
  const controller = new AbortController();
  const handle = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return {
      status: 'ok',
      data: await rpcCallWithSchema(() => call(controller.signal), schema, controller.signal),
    };
  } catch (error) {
    if (controller.signal.aborted) return { status: 'timed_out' };
    if (error instanceof RpcInvalidAnswerError) return { status: 'invalid', error: error.cause };
    return { status: 'failed', error };
  } finally {
    clearTimeout(handle);
  }
}

function copyBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

/** How many single-hash list reads one fallback batch runs at once against an older feed Worker. */
const FEED_LIST_FALLBACK_CONCURRENCY = 4;

/** workerd rejects a call to a method the RPC receiver's release does not implement like this. */
function isRpcMethodUnavailable(error: unknown, method: string): boolean {
  return (
    error instanceof Error &&
    error.message.includes('does not implement the method') &&
    error.message.includes(method)
  );
}

/**
 * Runs `run` over `items` with at most `limit` in flight. The first failure aborts the shared
 * sibling signal and stops queued reads, so a rejected batch settles promptly without starting
 * more work; aborting `signal` stops the whole batch the same way.
 */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal,
  run: (item: T, signal: AbortSignal) => Promise<R>
): Promise<R[]> {
  signal.throwIfAborted();
  const stage = new AbortController();
  const abort = Promise.withResolvers<never>();
  // Prevent an unhandled rejection if all workers finish before racing `abort.promise`.
  abort.promise.catch(() => undefined);
  let firstError: unknown = null;
  const cancel = (reason: unknown) => {
    if (stage.signal.aborted) return;
    firstError = reason;
    stage.abort(reason);
    abort.reject(reason);
  };
  const onParentAbort = () => cancel(signal.reason ?? new Error('batched list read aborted'));
  signal.addEventListener('abort', onParentAbort, { once: true });
  try {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (stage.signal.aborted) return;
        const index = next;
        if (index >= items.length) return;
        next = index + 1;
        const item = items[index];
        if (item === undefined) return;
        results[index] = await run(item, stage.signal);
      }
    };
    const work = Promise.all(
      Array.from({ length: Math.min(limit, items.length) }, () =>
        worker().catch(error => {
          cancel(error);
        })
      )
    );
    await Promise.race([work, abort.promise]);
    if (firstError !== null) throw firstError;
    if (stage.signal.aborted) throw stage.signal.reason ?? new Error('batched list read aborted');
    return results;
  } finally {
    signal.removeEventListener('abort', onParentAbort);
  }
}

type FeedReaderBindingWithLists = FeedReaderBinding & {
  lists: NonNullable<FeedReaderBinding['lists']>;
};

function supportsLists(binding: FeedReaderBinding): binding is FeedReaderBindingWithLists {
  return typeof binding.lists === 'function';
}

/**
 * One port set per binding object in this isolate. Every verifier and gate a Worker builds from
 * the same `env.UTS_FEED` then receives the same `{ jwks, feed, bootstrap }` objects, so
 * `createVerifier` shares one UTS trust cache instead of one per call site. A binding is a
 * Worker's own service binding, stable for the isolate's lifetime.
 */
type ReaderSources = UtsFeedSources & { jwks: JwksSourcePort };
const readerSources = new WeakMap<FeedReaderBinding, WeakMap<object, ReaderSources>>();
const readerSourcesNoAuth = new WeakMap<FeedReaderBinding, ReaderSources>();

/**
 * The feed, bootstrap and key-set ports over a `FeedReader` service binding, for Worker
 * verifiers. `auth`, when given, supplies a raw STS bearer token per call as the trailing
 * `auth` argument; when omitted (or it resolves `undefined`) every binding call is
 * byte-identical to the legacy tokenless call.
 *
 * The cache is weak at both levels: a per-request `auth` closure is keyed only by the
 * closure itself in a `WeakMap`, so discarding it releases its port set instead of
 * leaking one entry per distinct provider for the isolate's lifetime. The token is
 * fetched inside the RPC call (after `rpcCall`'s `throwIfAborted`, raced against
 * `signal` by `rpcCall`), so a hung token provider cannot stall a read past the
 * caller's verifier deadline: an abort settles the read while the provider is still
 * pending, and the binding is never called without a token.
 */
export function feedReaderSources(
  binding: FeedReaderBinding,
  auth?: (signal: AbortSignal) => Promise<string | undefined>
): ReaderSources {
  if (auth === undefined) {
    const noAuthCached = readerSourcesNoAuth.get(binding);
    if (noAuthCached !== undefined) return noAuthCached;
  } else {
    let byAuth = readerSources.get(binding);
    if (byAuth === undefined) {
      byAuth = new WeakMap();
      readerSources.set(binding, byAuth);
    }
    const cached = byAuth.get(auth);
    if (cached !== undefined) return cached;
  }
  const token = async (signal: AbortSignal): Promise<string | undefined> => {
    signal.throwIfAborted();
    if (auth === undefined) return undefined;
    const authorization = await auth(signal);
    // A provider that ignores `signal` can resolve after the caller aborted:
    // re-check before any binding call so the binding is never reached post-abort.
    signal.throwIfAborted();
    return authorization;
  };
  async function head(signal: AbortSignal): Promise<string>;
  async function head(
    signal: AbortSignal,
    heldListHash?: string
  ): Promise<RevocationFeedHeadAnswerPort>;
  async function head(signal: AbortSignal, heldListHash?: string) {
    // Ask for the changed list inline only when the caller holds a list: a feed Worker of
    // an earlier release ignores the argument and answers head-only, which the schema
    // above accepts exactly as before. Unasked, the answer is the legacy head string.
    const read = await rpcCall(
      async () => {
        const authToken = await token(signal);
        return authToken === undefined
          ? heldListHash === undefined
            ? binding.head()
            : binding.head({ heldListHash })
          : binding.head(heldListHash === undefined ? undefined : { heldListHash }, authToken);
      },
      FeedReaderHeadSchema,
      signal
    );
    if (read.status !== 'ok') throw new Error(`feed head ${read.status}`);
    return read.list === undefined || read.list.byteLength > FEED_INLINE_LIST_MAX_BYTES
      ? read.head
      : { head: read.head, list: copyBytes(read.list) };
  }
  async function readList(listHash: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const read = await rpcCall(
      async () => {
        const authToken = await token(signal);
        return authToken === undefined ? binding.list(listHash) : binding.list(listHash, authToken);
      },
      FeedReaderListSchema,
      signal
    );
    if (read.status !== 'ok') throw new Error(`feed list ${read.status}`);
    return copyBytes(read.list);
  }
  async function readLists(
    withLists: FeedReaderBindingWithLists,
    listHashes: readonly string[],
    signal: AbortSignal
  ): Promise<readonly Uint8Array<ArrayBuffer>[]> {
    const read = await rpcCall(
      async () => {
        const authToken = await token(signal);
        // Call the method on the stub itself: workerd rejects a detached method copy.
        return authToken === undefined
          ? withLists.lists(listHashes)
          : withLists.lists(listHashes, authToken);
      },
      FeedReaderListsSchema,
      signal
    );
    if (read.status !== 'ok') throw new Error(`feed lists ${read.status}`);
    if (read.lists.length !== listHashes.length) {
      throw new Error('feed lists answered the wrong number of lists');
    }
    const lists: Uint8Array<ArrayBuffer>[] = [];
    for (const entry of read.lists) {
      if (entry.status !== 'ok') throw new Error(`feed list ${entry.status}`);
      lists.push(copyBytes(entry.list));
    }
    return lists;
  }
  const sources: ReaderSources = {
    feed: {
      head,
      list: readList,
      async lists(listHashes, signal) {
        if (listHashes.length === 0) return [];
        if (supportsLists(binding)) {
          try {
            return await readLists(binding, listHashes, signal);
          } catch (error) {
            if (!isRpcMethodUnavailable(error, 'lists')) throw error;
          }
        }
        // An earlier feed Worker has no batched read: one by one, with the same bound the
        // verifier used before batching so the fallback never bursts all shards at once.
        return await mapBounded(
          listHashes,
          FEED_LIST_FALLBACK_CONCURRENCY,
          signal,
          (hash, stageSignal) => readList(hash, stageSignal)
        );
      },
    },
    async bootstrap(signal) {
      const read = await rpcCall(
        async () => {
          const authToken = await token(signal);
          return authToken === undefined
            ? binding.bootstrap({ incompleteSigners: true })
            : binding.bootstrap({ incompleteSigners: true }, authToken);
        },
        FeedReaderBootstrapSchema,
        signal
      );
      if (read.status !== 'ok') throw new Error(`bootstrap ${read.status}`);
      return {
        jwks: read.jwks,
        keyAges: read.keyAges,
        head: read.head,
        list: copyBytes(read.list),
        ...(read.incompleteSigners === undefined
          ? {}
          : { incompleteSigners: read.incompleteSigners }),
      };
    },
    async jwks(signal) {
      const read = await rpcCall(
        async () => {
          const authToken = await token(signal);
          return authToken === undefined
            ? binding.jwks({ incompleteSigners: true })
            : binding.jwks({ incompleteSigners: true }, authToken);
        },
        FeedReaderJwksSchema,
        signal
      );
      if (read.status !== 'ok') throw new Error(`key set ${read.status}`);
      return {
        body: read.jwks,
        age: read.keyAges.newest,
        oldestAge: read.keyAges.oldest,
        ...(read.incompleteSigners === undefined
          ? {}
          : { incompleteSigners: read.incompleteSigners }),
      };
    },
  };
  if (auth === undefined) {
    readerSourcesNoAuth.set(binding, sources);
  } else {
    readerSources.get(binding)?.set(auth, sources);
  }
  return sources;
}

/**
 * The subset of `fetch` the HTTPS sources use. Every feed, head, list and bootstrap request needs
 * `Authorization: Bearer <STS token>` for `UTS_FEED_AUDIENCE` and `UTS_FEED_READ_SCOPE`; the
 * caller's fetcher adds it to `init.headers`, from its service-token client, on each call.
 */
export type FeedFetch = (
  url: string,
  init: { signal: AbortSignal; headers: Record<string, string> }
) => Promise<Response>;

async function rejectNonOk(response: Response): Promise<never> {
  const retry =
    response.status === 429 || response.status === 503 ? response.headers.get('Retry-After') : null;
  const error = new Error(`feed answered HTTP ${response.status}`);
  await response.body?.cancel().catch(() => undefined);
  if (retry !== null && /^\d+$/.test(retry)) {
    throw Object.assign(error, { retryAfterSeconds: Math.max(1, Math.min(60, Number(retry))) });
  }
  throw error;
}

/**
 * The signer indices a `Kilo-Key-Set-Incomplete-Signers` header names: sorted and unique, `null`
 * when the header is absent. A value that is not comma-separated signer indices fails the fetch,
 * as a malformed `Age` does, so a bad answer never replaces a good held set.
 */
export function incompleteSignersHeader(headers: Headers): number[] | null {
  return parseIncompleteSignersHeader(headers);
}

async function okResponse(
  fetcher: FeedFetch,
  url: string,
  accept: string,
  signal: AbortSignal
): Promise<Response> {
  const response = await fetcher(url, { signal, headers: { accept } });
  if (response.status !== 200) return await rejectNonOk(response);
  return response;
}

/**
 * Byte bounds of the HTTPS feed bodies, checked while they stream in: a signed head is a short
 * JWS, and a list at the 50,000-entry feed cap is a few megabytes (a bootstrap carries it as
 * base64url beside the key set), so these leave headroom and still bound an isolate's memory.
 */
const HEAD_BODY_LIMIT = 16 * 1024;
const LIST_BODY_LIMIT = UTS_FEED_LIST_BODY_LIMIT;
const BATCH_RESPONSE_LIMIT = FEED_LISTS_MAX_TOTAL_BYTES + FEED_SHARD_COUNT * 5;

/**
 * The feed and bootstrap ports over HTTPS on the feed Worker's origin, for Vercel and Fly
 * verifiers. A non-200 answer or a body of the wrong shape is a failed fetch. The head is asked
 * for with the `ETag` of the last head this source read (`If-None-Match`); a 304 answers that
 * head again, so an unchanged head costs no body. Only an answer to a later request replaces the
 * held head, so a late answer never brings back an older one.
 */
export function httpsFeedSources(feedOrigin: string, fetcher: FeedFetch): UtsFeedSources {
  const origin = feedOrigin.replace(/\/+$/, '');
  let held: { etag: string; head: string; request: number } | null = null;
  let requests = 0;
  async function readList(listHash: string, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const hash = FeedListHashSchema.parse(listHash);
    const response = await okResponse(
      fetcher,
      `${origin}${UTS_FEED_LIST_PATH_PREFIX}${hash}`,
      'application/json',
      signal
    );
    return await readCapped(response, LIST_BODY_LIMIT);
  }
  async function readLists(
    listHashes: readonly string[],
    signal: AbortSignal
  ): Promise<readonly Uint8Array<ArrayBuffer>[]> {
    const hashes = FeedListHashesSchema.parse(listHashes);
    const response = await fetcher(`${origin}${UTS_FEED_LISTS_PATH}?hashes=${hashes.join(',')}`, {
      signal,
      headers: { accept: 'application/x-ndjson' },
    });
    if (response.status === 404 || response.status === 405) {
      // An earlier feed Worker does not serve the batched path: one by one, with the same
      // bound the verifier used before batching so the fallback never bursts all shards.
      await response.body?.cancel().catch(() => undefined);
      return await mapBounded(hashes, FEED_LIST_FALLBACK_CONCURRENCY, signal, (hash, stageSignal) =>
        readList(hash, stageSignal)
      );
    }
    if (response.status !== 200) return await rejectNonOk(response);
    const bytes = await readCapped(response, BATCH_RESPONSE_LIMIT);
    // Count the newline-delimited segments first, so a wrong line count keeps precedence
    // over per-line content errors and an excess answer fails before it is examined.
    let start = 0;
    let lineCount = 0;
    for (;;) {
      lineCount += 1;
      if (lineCount > hashes.length) {
        throw new Error('feed lists answered the wrong number of lists');
      }
      const newline = bytes.indexOf(0x0a, start);
      if (newline === -1) break;
      start = newline + 1;
    }
    if (lineCount !== hashes.length) {
      throw new Error('feed lists answered the wrong number of lists');
    }
    const lists: Uint8Array<ArrayBuffer>[] = [];
    start = 0;
    for (let index = 0; index < hashes.length; index++) {
      const newline = bytes.indexOf(0x0a, start);
      const end = newline === -1 ? bytes.byteLength : newline;
      const list = bytes.subarray(start, end);
      if (isNullLine(list)) throw new Error('feed list not_found');
      if (list.byteLength === 0) throw new Error('feed lists answer is malformed');
      if (list.byteLength > UTS_FEED_LIST_BODY_LIMIT) {
        throw new Error('feed list exceeds the list body limit');
      }
      lists.push(list);
      start = end + 1;
    }
    return lists;
  }
  return {
    feed: {
      async head(signal) {
        requests += 1;
        const request = requests;
        const condition = held;
        const response = await fetcher(`${origin}${UTS_FEED_HEAD_PATH}`, {
          signal,
          headers: {
            accept: 'application/jwt',
            ...(condition === null ? {} : { 'if-none-match': condition.etag }),
          },
        });
        if (response.status === 304 && condition !== null) {
          await response.body?.cancel();
          return condition.head;
        }
        if (response.status !== 200) return await rejectNonOk(response);
        const head = z
          .string()
          .min(1)
          .parse(new TextDecoder().decode(await readCapped(response, HEAD_BODY_LIMIT)));
        const etag = response.headers.get('etag');
        if (etag !== null && (held === null || held.request < request)) {
          held = { etag, head, request };
        }
        return head;
      },
      list: readList,
      lists: readLists,
    },
    async bootstrap(signal) {
      const response = await okResponse(
        fetcher,
        `${origin}${UTS_BOOTSTRAP_PATH}`,
        'application/json',
        signal
      );
      const body = UtsBootstrapWireSchema.parse(
        JSON.parse(new TextDecoder().decode(await readCapped(response, LIST_BODY_LIMIT)))
      );
      // The body keeps the shape every reader release accepts; only the header names the
      // signers this set carries no fresh answer for.
      const incompleteSigners = incompleteSignersHeader(response.headers);
      return {
        jwks: body.jwks,
        keyAges: body.key_ages,
        head: body.head,
        list: decodeBase64Url(body.list),
        ...(incompleteSigners === null ? {} : { incompleteSigners }),
      };
    },
  };
}

function isNullLine(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength === 4 &&
    bytes[0] === 0x6e &&
    bytes[1] === 0x75 &&
    bytes[2] === 0x6c &&
    bytes[3] === 0x6c
  );
}

const BASE64URL_TEXT_DECODER = new TextDecoder();
const BASE64URL_ALPHABET = new TextEncoder().encode(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
);

/** Base64url without padding (RFC 4648 section 5), as the bootstrap body and list hashes use. */
export function encodeBase64Url(bytes: Uint8Array): string {
  const len = bytes.length;
  const full = len - (len % 3);
  const rem = len - full;
  const out = new Uint8Array((full / 3) * 4 + (rem === 0 ? 0 : rem + 1));
  let o = 0;
  for (let i = 0; i < full; i += 3) {
    const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out[o++] = BASE64URL_ALPHABET[n >>> 18] ?? 0;
    out[o++] = BASE64URL_ALPHABET[(n >>> 12) & 63] ?? 0;
    out[o++] = BASE64URL_ALPHABET[(n >>> 6) & 63] ?? 0;
    out[o++] = BASE64URL_ALPHABET[n & 63] ?? 0;
  }
  if (rem === 1) {
    const n = bytes[full] ?? 0;
    out[o++] = BASE64URL_ALPHABET[n >>> 2] ?? 0;
    out[o++] = BASE64URL_ALPHABET[(n & 3) << 4] ?? 0;
  } else if (rem === 2) {
    const n = ((bytes[full] ?? 0) << 8) | (bytes[full + 1] ?? 0);
    out[o++] = BASE64URL_ALPHABET[n >>> 10] ?? 0;
    out[o++] = BASE64URL_ALPHABET[(n >>> 4) & 63] ?? 0;
    out[o++] = BASE64URL_ALPHABET[(n & 15) << 2] ?? 0;
  }
  return BASE64URL_TEXT_DECODER.decode(out);
}

export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The list hash of `bytes`: the base64url SHA-256 the head carries as `list_hash`. */
export async function feedListHash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return encodeBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
