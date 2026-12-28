import {
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  FeedReadsListsSchema,
  UTS_FEED_CALL_DEADLINE_HEADROOM_MS,
  UTS_FEED_CALL_DEADLINE_MARGIN_MS,
  UTS_FEED_HEAD_BACKFILL_WAIT_MS,
  UTS_FEED_HEAD_TIMEOUT_MS,
  UTS_FEED_OBJECT_TIMEOUT_MS,
  UtsFeedIndexSchema,
  utsRpcAuthBucketEndMs,
  withRpcResult,
  type FeedHeadOptions,
  type FeedReadsBinding,
  type FeedReadsHead,
  type FeedReadsList,
  type FeedReadsLists,
  type FeedRpcOperation,
} from '@kilocode/uts-contracts';
import {
  MIN_STUB_RETRY_TIMEOUT_MS,
  stubRetryForDeadline,
  withCallScope,
} from '@kilocode/worker-utils';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { z } from 'zod';
import {
  KEYS_READ_TIMEOUT_MS,
  UTS_FEED_DO_CLASS,
  doRpcAuthParam,
  doRpcSecretSource,
  feedRpcIdentity,
  mintDoRpcAuth,
} from '../dos/rpc-auth';
import { getFeedStub } from '../dos/stubs';
import { readConfig, type Env, type UtsConfig } from '../env';
import { admitFeedRpcCaller, planFeedRpcAdmission } from '../feed-rpc-auth';
import type { UtsFeedDO } from './UtsFeedDO';

/**
 * Headroom between the head object's deadline and the outer head call deadline for schema
 * parsing, RPC return transit, and result disposal before the outer call scope aborts.
 */
export const FEED_HEAD_OBJECT_DEADLINE_MARGIN_MS = UTS_FEED_CALL_DEADLINE_MARGIN_MS;

/**
 * Total budget for admission, minting the DO RPC bundle, and calling the head object, kept under
 * the feed Worker's 1.4 s head timeout (`FEED_HEAD_TIMEOUT_MS`) so cold prep cannot overrun it.
 */
export const FEED_HEAD_TOTAL_CALL_DEADLINE_MS =
  UTS_FEED_HEAD_TIMEOUT_MS - UTS_FEED_CALL_DEADLINE_HEADROOM_MS;

/**
 * Head object call budget ceiling, kept exported for existing callers and tests. It equals
 * `FEED_HEAD_TOTAL_CALL_DEADLINE_MS`, so preparation time is not re-granted as a fresh head call
 * budget.
 */
export const FEED_HEAD_OBJECT_CALL_DEADLINE_MS = FEED_HEAD_TOTAL_CALL_DEADLINE_MS;

/**
 * Total budget for admission, minting the DO RPC bundle, and calling a list or lists object, kept
 * 50 ms under the feed Worker's 1 s object timeout (`FEED_OBJECT_TIMEOUT_MS`) so cold prep cannot
 * overrun it.
 */
export const FEED_OBJECT_CALL_DEADLINE_MS =
  UTS_FEED_OBJECT_TIMEOUT_MS - UTS_FEED_CALL_DEADLINE_HEADROOM_MS;

/** Upper bound on the DO RPC bundle read a feed call may trigger before its own deadline. */
export const FEED_DO_RPC_MINT_TIMEOUT_MS = KEYS_READ_TIMEOUT_MS;

/**
 * Minimum time reserved for the head object call and its cold startup backfill wait (`UtsFeedDO`'s
 * 600 ms `HEAD_BACKFILL_WAIT_MS` plus its 100 ms deadline margin) plus 100 ms of outer return
 * headroom, covering cross-region transit, cold object load, DO-side auth verification, and RPC
 * overhead before an uncached DO RPC token mint may consume the head budget.
 */
export const FEED_HEAD_MIN_OBJECT_CALL_RESERVE_MS =
  UTS_FEED_HEAD_BACKFILL_WAIT_MS +
  UTS_FEED_CALL_DEADLINE_MARGIN_MS +
  FEED_HEAD_OBJECT_DEADLINE_MARGIN_MS;

/**
 * Minimum time reserved for a list or lists object call and its native retry window
 * (`MIN_STUB_RETRY_TIMEOUT_MS`), plus headroom for cross-region transit, cold object load,
 * DO-side auth verification, and RPC overhead, before an uncached DO RPC token mint may consume
 * the object budget.
 */
export const FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS =
  MIN_STUB_RETRY_TIMEOUT_MS + UTS_FEED_CALL_DEADLINE_MARGIN_MS;

type Refused = { status: 'refused' };

type Prepared =
  | { kind: 'call'; auth: string; feedIndex: number }
  | {
      kind: 'answer';
      answer: Refused | { status: 'misconfigured' } | { status: 'unavailable' };
    };

const AUTH_CACHE_MAX_ENTRIES = 64;

/** A bounded LRU map whose entries carry an absolute expiry and are invalidated explicitly. */
class BucketCache<T> {
  readonly #entries = new Map<string, { value: T; expiresAt: number }>();
  #generation = 0;

  constructor(readonly maxEntries: number) {}

  /** The current invalidation generation; captures prevent in-flight writes after a clear. */
  get generation(): number {
    return this.#generation;
  }

  get(key: string, nowMs: number): T | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(
    key: string,
    value: T,
    expiresAt: number,
    generation: number,
    nowMs: number = Date.now()
  ): void {
    if (generation !== this.#generation || expiresAt <= nowMs) return;
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt });
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  invalidate(): void {
    this.#generation += 1;
    this.#entries.clear();
  }
}

const feedProofAdmissions = new BucketCache<true>(AUTH_CACHE_MAX_ENTRIES);
const doRpcTokens = new BucketCache<string>(AUTH_CACHE_MAX_ENTRIES);

const encoder = new TextEncoder();

/**
 * A collision-free cache fingerprint of the given parts. The map keys hold only this digest, never
 * a plaintext secret or proof, and JSON encoding prevents delimiter collisions between parts.
 */
async function cacheFingerprint(parts: readonly string[]): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(parts)))
  );
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Explicit invalidation for the feed-read admission and DO token caches. */
export function invalidateFeedReadsAuthCaches(): void {
  feedProofAdmissions.invalidate();
  doRpcTokens.invalidate();
}

/** Mints one DO RPC token per target, secret source and bucket, caching only successes. */
async function mintDoRpcToken(
  env: Env,
  config: UtsConfig,
  ctx: ExecutionContext,
  target: { class: string; method: string; object: string },
  startedAt: number,
  generation: number,
  totalDeadlineAt: number
): Promise<string> {
  const key = await cacheFingerprint([
    target.class,
    target.method,
    target.object,
    doRpcSecretSource(env),
  ]);
  const cached = doRpcTokens.get(key, startedAt);
  if (cached !== undefined) return cached;
  const remainingMs = totalDeadlineAt - Date.now();
  const reserveMs =
    target.method === 'head'
      ? FEED_HEAD_MIN_OBJECT_CALL_RESERVE_MS
      : FEED_OBJECT_MIN_OBJECT_CALL_RESERVE_MS;
  const mintBudgetMs = remainingMs - reserveMs;
  if (mintBudgetMs <= 0) return 'unavailable';
  const minted = await mintDoRpcAuth(env, config, ctx, target, {
    nowMs: startedAt,
    bundleTimeoutMs: Math.min(FEED_DO_RPC_MINT_TIMEOUT_MS, mintBudgetMs),
  });
  const auth = doRpcAuthParam(minted);
  if (auth !== 'unavailable') {
    doRpcTokens.set(key, auth, utsRpcAuthBucketEndMs(startedAt), generation);
  }
  return auth;
}

/**
 * Runs one call on feed object `feed` for the binding whose props are `props`. Only the feed
 * Worker of this environment is answered; a feed index outside the two is the caller's deploy
 * error. The result is validated against its contract and copied out of the RPC result, which is
 * then disposed. A call that fails until its deadline is `unavailable`.
 */
export async function feedCall<
  Schema extends z.ZodType<FeedReadsHead | FeedReadsList | FeedReadsLists>,
>(
  env: Env,
  config: UtsConfig,
  ctx: ExecutionContext,
  props: unknown,
  feed: unknown,
  schema: Schema,
  name: string,
  method: 'head' | 'list' | 'lists',
  call: (stub: DurableObjectStub<UtsFeedDO>, auth: string, deadlineAt: number) => Promise<unknown>,
  feedAuth?: unknown
): Promise<z.output<Schema> | Refused | { status: 'misconfigured' } | { status: 'unavailable' }> {
  const startedAt = Date.now();
  const totalDeadlineAt =
    startedAt +
    (method === 'head' ? FEED_HEAD_TOTAL_CALL_DEADLINE_MS : FEED_OBJECT_CALL_DEADLINE_MS);
  const admissionGeneration = feedProofAdmissions.generation;
  const tokenGeneration = doRpcTokens.generation;
  const operation: FeedRpcOperation = { entrypoint: 'FeedReads', method };
  const admissionPlan = planFeedRpcAdmission(env, config, props, operation, feedAuth);
  const admissionKey =
    admissionPlan.cacheKeyParts === null
      ? null
      : await cacheFingerprint(admissionPlan.cacheKeyParts);
  const cachedAdmission =
    admissionKey === null ? undefined : feedProofAdmissions.get(admissionKey, startedAt);
  const admissionPromise =
    cachedAdmission === true
      ? Promise.resolve({ status: 'admitted' as const })
      : admitFeedRpcCaller(env, config, props, operation, feedAuth);
  const index = UtsFeedIndexSchema.safeParse(feed);
  // Only a caller that can be admitted by configuration and a valid feed index may start
  // minting: a wrong caller, malformed/missing production feed key, or bad feed index does no
  // speculative DO RPC work. For an eligible request, the proof check and token mint overlap.
  const mintPromise =
    index.success && admissionPlan.speculativeMint
      ? mintDoRpcToken(
          env,
          config,
          ctx,
          {
            class: UTS_FEED_DO_CLASS,
            method,
            object: feedRpcIdentity(config, index.data),
          },
          startedAt,
          tokenGeneration,
          totalDeadlineAt
        )
      : null;
  if (mintPromise !== null) void mintPromise.catch(() => undefined);
  const prepare = async (signal?: AbortSignal): Promise<Prepared> => {
    const admission = await admissionPromise;
    if (signal?.aborted) return { kind: 'answer', answer: { status: 'unavailable' } };
    if (admission.status !== 'admitted') return { kind: 'answer', answer: admission };
    if (!index.success) return { kind: 'answer', answer: { status: 'misconfigured' } };
    if (admissionKey !== null && cachedAdmission !== true) {
      feedProofAdmissions.set(
        admissionKey,
        true,
        utsRpcAuthBucketEndMs(startedAt),
        admissionGeneration
      );
    }
    if (signal?.aborted) return { kind: 'answer', answer: { status: 'unavailable' } };
    const tokenPromise =
      mintPromise ??
      mintDoRpcToken(
        env,
        config,
        ctx,
        {
          class: UTS_FEED_DO_CLASS,
          method,
          object: feedRpcIdentity(config, index.data),
        },
        startedAt,
        tokenGeneration,
        totalDeadlineAt
      );
    const auth = await tokenPromise;
    if (signal?.aborted) return { kind: 'answer', answer: { status: 'unavailable' } };
    if (auth === 'unavailable') return { kind: 'answer', answer: { status: 'unavailable' } };
    return { kind: 'call', auth, feedIndex: index.data };
  };
  try {
    const prepared = await withCallScope({ deadlineAt: totalDeadlineAt }, signal =>
      prepare(signal)
    );
    if (prepared.kind === 'answer') return prepared.answer;
    const now = Date.now();
    const deadlineAt = totalDeadlineAt;
    if (deadlineAt <= now) return { status: 'unavailable' };
    return await withCallScope({ deadlineAt }, async signal => {
      if (signal.aborted) throw signal.reason;
      const stub = getFeedStub(env, config, prepared.feedIndex, {
        retry: stubRetryForDeadline(deadlineAt - UTS_FEED_CALL_DEADLINE_MARGIN_MS),
      });
      const result = await call(stub, prepared.auth, deadlineAt);
      return withRpcResult(result, raw => schema.parse(raw));
    });
  } catch (error) {
    console.error(
      JSON.stringify({ event: `${name}_failed`, feed: index.data, error: String(error) })
    );
    return { status: 'unavailable' };
  }
}

/**
 * The named entrypoint through which the feed Worker reads the two feed objects
 * (`UTS_FEED_READS_ENTRYPOINT`), bound with the feed Worker's deployed name as `props.caller`.
 * It reads only; writes come from the mint Worker's own revoking statements
 * (src/revocation/publish.ts), and no other Worker binds the feed objects. Placement does not
 * apply to a named entrypoint, so it runs where the feed Worker runs.
 */
export class FeedReads extends WorkerEntrypoint<Env> implements FeedReadsBinding {
  async head(feed: unknown, options?: FeedHeadOptions, auth?: unknown): Promise<FeedReadsHead> {
    // Only a caller that asks for the list (`{ list: true }`) passes it to the object, so a
    // caller that never asks — every earlier feed Worker release — gets a head-only answer in
    // the exact shape its strict schema accepts, from this Worker and from the object alike.
    const withList = options?.list === true;
    return await feedCall(
      this.env,
      readConfig(this.env),
      this.ctx,
      this.ctx.props,
      feed,
      FeedReadsHeadSchema,
      'uts.feed_reads.head',
      'head',
      (stub, doAuth, deadlineAt) => {
        const objectDeadlineAt = deadlineAt - FEED_HEAD_OBJECT_DEADLINE_MARGIN_MS;
        return withList
          ? stub.head({ list: true, deadlineAt: objectDeadlineAt }, doAuth)
          : stub.head({ deadlineAt: objectDeadlineAt }, doAuth);
      },
      auth
    );
  }

  async list(feed: unknown, listHash: unknown, auth?: unknown): Promise<FeedReadsList> {
    return await feedCall(
      this.env,
      readConfig(this.env),
      this.ctx,
      this.ctx.props,
      feed,
      FeedReadsListSchema,
      'uts.feed_reads.list',
      'list',
      (stub, doAuth, deadlineAt) =>
        stub.list(listHash, doAuth, deadlineAt - UTS_FEED_CALL_DEADLINE_MARGIN_MS),
      auth
    );
  }

  async lists(feed: unknown, listHashes: unknown, auth?: unknown): Promise<FeedReadsLists> {
    return await feedCall(
      this.env,
      readConfig(this.env),
      this.ctx,
      this.ctx.props,
      feed,
      FeedReadsListsSchema,
      'uts.feed_reads.list',
      'lists',
      (stub, doAuth, deadlineAt) =>
        stub.lists(listHashes, doAuth, deadlineAt - UTS_FEED_CALL_DEADLINE_MARGIN_MS),
      auth
    );
  }
}
