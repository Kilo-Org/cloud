import {
  FEED_DEPLOYMENTS,
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  FeedReadsListsSchema,
  UtsFeedIndexSchema,
  readFeedRpcSecretKeys,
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
import { callerOf } from '../callers';
import { UTS_FEED_DO_CLASS, doRpcAuthParam, feedRpcIdentity, mintDoRpcAuth } from '../dos/rpc-auth';
import { getFeedStub } from '../dos/stubs';
import { readConfig, type Env, type UtsConfig } from '../env';
import { admitFeedRpcCaller } from '../feed-rpc-auth';
import type { UtsFeedDO } from './UtsFeedDO';

/** Let a cold or cross-region head object use most of the feed Worker's 1.4 s head window. */
export const FEED_HEAD_OBJECT_CALL_DEADLINE_MS = 1_100;

/**
 * Total budget for minting the DO RPC bundle plus calling the head object, kept under the feed
 * Worker's 1.4 s head timeout (`FEED_HEAD_TIMEOUT_MS`) so a cold 500 ms mint cannot overrun it.
 */
export const FEED_HEAD_TOTAL_CALL_DEADLINE_MS = 1_350;

/** Per-object call budget for list and lists reads after the DO RPC bundle mint. */
export const FEED_OBJECT_CALL_DEADLINE_MS = 800;

type Refused = { status: 'refused' };

type Prepared =
  | { kind: 'call'; auth: string }
  | {
      kind: 'answer';
      answer: Refused | { status: 'misconfigured' } | { status: 'unavailable' };
    };

const BUCKET_MS = 30_000;
const AUTH_CACHE_MAX_ENTRIES = 64;

/** The end of the current 30-second acceptance bucket; cached auth never outlives it. */
const bucketEndMs = (nowMs: number): number => (Math.floor(nowMs / BUCKET_MS) + 1) * BUCKET_MS;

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

const stsBindingIds = new WeakMap<object, number>();
let nextStsBindingId = 1;

/** Active DO RPC secret source: direct Worker secrets win, else the STS/local bundle identity. */
function doRpcSecretSource(env: Env): string {
  const primary = env.UTS_DO_RPC_HMAC_KEY;
  const previous = env.UTS_DO_RPC_HMAC_KEY_PREVIOUS;
  if ((primary?.trim() ?? '') !== '' || (previous?.trim() ?? '') !== '') {
    return JSON.stringify(['direct', primary ?? '', previous ?? '']);
  }
  if (env.STS !== undefined) {
    let id = stsBindingIds.get(env.STS);
    if (id === undefined) {
      id = nextStsBindingId++;
      stsBindingIds.set(env.STS, id);
    }
    return JSON.stringify(['sts', String(id)]);
  }
  return JSON.stringify(['local', env.UTS_LOCAL_SECRETS ?? '']);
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
  if (auth !== 'unavailable') doRpcTokens.set(key, auth, bucketEndMs(startedAt), generation);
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
  const caller = callerOf(props);
  const feedSecrets = readFeedRpcSecretKeys(env);
  const eligibleCaller = caller !== null && caller === FEED_DEPLOYMENTS[config.environment];
  const hasPresentedProof = typeof feedAuth === 'string' && feedAuth.length > 0;
  const admissionKey =
    eligibleCaller &&
    feedSecrets.status === 'configured' &&
    typeof feedAuth === 'string' &&
    feedAuth.length > 0
      ? await cacheFingerprint([
          config.environment,
          caller,
          operation.entrypoint,
          operation.method,
          ...feedSecrets.keys,
          feedAuth,
        ])
      : null;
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
  const admissionCanSucceed =
    eligibleCaller &&
    (feedSecrets.status === 'configured'
      ? hasPresentedProof
      : feedSecrets.status === 'absent' && config.environment !== 'production');
  const mintPromise =
    index.success && admissionCanSucceed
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
    method === 'head' ? startedAt + FEED_HEAD_TOTAL_CALL_DEADLINE_MS : undefined;
  const prepare = async (signal?: AbortSignal): Promise<Prepared> => {
    const admission = await admissionPromise;
    if (signal?.aborted) return { kind: 'answer', answer: { status: 'unavailable' } };
    if (admission.status !== 'admitted') return { kind: 'answer', answer: admission };
    if (!index.success) return { kind: 'answer', answer: { status: 'misconfigured' } };
    if (admissionKey !== null && cachedAdmission !== true) {
      feedProofAdmissions.set(admissionKey, true, bucketEndMs(startedAt), admissionGeneration);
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
    return { kind: 'call', auth };
  };
  try {
    const prepared =
      headDeadlineAt === undefined
        ? await prepare()
        : await withCallScope({ deadlineAt: headDeadlineAt }, signal => prepare(signal));
    if (prepared.kind === 'answer') return prepared.answer;
    if (!index.success) return { status: 'misconfigured' };
    const now = Date.now();
    const deadlineAt =
      headDeadlineAt !== undefined
        ? Math.min(headDeadlineAt, now + FEED_HEAD_OBJECT_CALL_DEADLINE_MS)
        : now + FEED_OBJECT_CALL_DEADLINE_MS;
    if (deadlineAt <= now) return { status: 'unavailable' };
    return await withCallScope({ deadlineAt }, async signal => {
      if (signal.aborted) throw signal.reason;
      const stub = getFeedStub(env, config, index.data, {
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
