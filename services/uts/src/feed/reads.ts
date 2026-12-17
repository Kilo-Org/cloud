import {
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  FeedReadsListsSchema,
  UtsFeedIndexSchema,
  withRpcResult,
  type FeedHeadOptions,
  type FeedReadsBinding,
  type FeedReadsHead,
  type FeedReadsList,
  type FeedReadsLists,
} from '@kilocode/uts-contracts';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { z } from 'zod';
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

/** List objects keep the original object window inside the feed Worker's 1 s list timeout. */
export const FEED_OBJECT_CALL_DEADLINE_MS = 800;

type Refused = { status: 'refused' };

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
  const admission = await admitFeedRpcCaller(
    env,
    config,
    props,
    { entrypoint: 'FeedReads', method },
    feedAuth
  );
  if (admission.status !== 'admitted') return admission;
  const index = UtsFeedIndexSchema.safeParse(feed);
  if (!index.success) return { status: 'misconfigured' };
  try {
    const headTotalDeadlineAt =
      method === 'head' ? Date.now() + FEED_HEAD_TOTAL_CALL_DEADLINE_MS : undefined;
    const auth = doRpcAuthParam(
      await mintDoRpcAuth(env, config, ctx, {
        class: UTS_FEED_DO_CLASS,
        method,
        object: feedRpcIdentity(config, index.data),
      })
    );
    if (auth === 'unavailable') return { status: 'unavailable' };
    const now = Date.now();
    const deadlineAt =
      headTotalDeadlineAt !== undefined
        ? Math.min(now + FEED_HEAD_OBJECT_CALL_DEADLINE_MS, headTotalDeadlineAt)
        : now + FEED_OBJECT_CALL_DEADLINE_MS;
    if (deadlineAt <= now) return { status: 'unavailable' };
    return await withCallScope({ deadlineAt }, async () => {
      const stub = getFeedStub(env, config, index.data, {
        retry: stubRetryForDeadline(deadlineAt),
      });
      const result = await call(stub, auth);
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
