import {
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  FeedReadsListsSchema,
  UTS_FEED_HEAD_OBJECT_CALL_DEADLINE_MS,
  UTS_FEED_HEAD_TOTAL_CALL_DEADLINE_MS,
  UTS_FEED_OBJECT_CALL_DEADLINE_MS,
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
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { z } from 'zod';
import {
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

/** Let a cold or cross-region head object use most of the feed Worker's 1.4 s head window. */
export { UTS_FEED_HEAD_OBJECT_CALL_DEADLINE_MS as FEED_HEAD_OBJECT_CALL_DEADLINE_MS };

/**
 * Total budget for admission, minting the DO RPC bundle, and calling the head object, kept under
 * the feed Worker's 1.4 s head timeout (`FEED_HEAD_TIMEOUT_MS`) so cold prep cannot overrun it.
 */
export { UTS_FEED_HEAD_TOTAL_CALL_DEADLINE_MS as FEED_HEAD_TOTAL_CALL_DEADLINE_MS };

/** Per-object call budget for list and lists reads after the DO RPC bundle mint. */
export { UTS_FEED_OBJECT_CALL_DEADLINE_MS as FEED_OBJECT_CALL_DEADLINE_MS };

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
  generation: number
): Promise<string> {
  const key = await cacheFingerprint([
    target.class,
    target.method,
    target.object,
    doRpcSecretSource(env),
  ]);
  const cached = doRpcTokens.get(key, startedAt);
  if (cached !== undefined) return cached;
  const minted = await mintDoRpcAuth(env, config, ctx, target, { nowMs: startedAt });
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
  call: (stub: DurableObjectStub<UtsFeedDO>, auth: string) => Promise<unknown>,
  feedAuth?: unknown
): Promise<z.output<Schema> | Refused | { status: 'misconfigured' } | { status: 'unavailable' }> {
  const startedAt = Date.now();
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
          tokenGeneration
        )
      : null;
  if (mintPromise !== null) void mintPromise.catch(() => undefined);
  const headDeadlineAt =
    method === 'head' ? startedAt + UTS_FEED_HEAD_TOTAL_CALL_DEADLINE_MS : undefined;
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
        tokenGeneration
      );
    const auth = await tokenPromise;
    if (signal?.aborted) return { kind: 'answer', answer: { status: 'unavailable' } };
    if (auth === 'unavailable') return { kind: 'answer', answer: { status: 'unavailable' } };
    return { kind: 'call', auth, feedIndex: index.data };
  };
  try {
    const prepared =
      headDeadlineAt === undefined
        ? await prepare()
        : await withCallScope({ deadlineAt: headDeadlineAt }, signal => prepare(signal));
    if (prepared.kind === 'answer') return prepared.answer;
    const now = Date.now();
    const deadlineAt =
      headDeadlineAt !== undefined
        ? Math.min(headDeadlineAt, now + UTS_FEED_HEAD_OBJECT_CALL_DEADLINE_MS)
        : now + UTS_FEED_OBJECT_CALL_DEADLINE_MS;
    if (deadlineAt <= now) return { status: 'unavailable' };
    return await withCallScope({ deadlineAt }, async signal => {
      if (signal.aborted) throw signal.reason;
      const stub = getFeedStub(env, config, prepared.feedIndex, {
        retry: stubRetryForDeadline(deadlineAt),
      });
      const result = await call(stub, prepared.auth);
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
      (stub, doAuth) =>
        withList ? stub.head({ list: true }, doAuth) : stub.head(undefined, doAuth),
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
      (stub, doAuth) => stub.list(listHash, doAuth),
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
      (stub, doAuth) => stub.lists(listHashes, doAuth),
      auth
    );
  }
}
