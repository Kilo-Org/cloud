import {
  FeedReadsHeadSchema,
  FeedReadsListSchema,
  UtsFeedIndexSchema,
  withRpcResult,
  type FeedHeadOptions,
  type FeedReadsBinding,
  type FeedReadsHead,
  type FeedReadsList,
} from '@kilocode/uts-contracts';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import { WorkerEntrypoint } from 'cloudflare:workers';
import type { z } from 'zod';
import { callerOf } from '../callers';
import {
  UTS_FEED_DO_CLASS,
  doRpcAuthParam,
  feedRpcIdentity,
  mintDoRpcAuth,
  type DoRpcMintResult,
} from '../dos/rpc-auth';
import { getFeedStub } from '../dos/stubs';
import { FEED_DEPLOYMENTS, readConfig, type Env, type UtsConfig } from '../env';
import type { UtsFeedDO } from './UtsFeedDO';

/**
 * Each call to a feed object, retries included, ends by this deadline, measured from the moment
 * the feed call arrives: the caller-auth mint runs inside it, so a cold bundle read (up to the
 * 500 ms auth cap) cannot push the answer past the 1 second the feed Worker gives the object
 * (design 5.6). It ends 50 ms before that second to leave the service-binding return, so a failed
 * call reaches the feed Worker as an answer instead of a timeout, and a read the feed Worker could
 * still use is not cut short: after a mint that used its whole cap the object reads for at least
 * 450 ms.
 */
export const FEED_OBJECT_CALL_DEADLINE_MS = 950;

type Refused = { status: 'refused' };

/**
 * Runs one call on feed object `feed` for the binding whose props are `props`. Only the feed
 * Worker of this environment is answered; a feed index outside the two is the caller's deploy
 * error. The result is validated against its contract and copied out of the RPC result, which is
 * then disposed. A call that fails until its deadline is `unavailable`. `mint` is the caller-auth
 * read, injectable so a test can make it slow.
 */
export async function feedCall<Schema extends z.ZodType<FeedReadsHead | FeedReadsList>>(
  env: Env,
  config: UtsConfig,
  ctx: ExecutionContext,
  props: unknown,
  feed: unknown,
  schema: Schema,
  name: string,
  method: 'head' | 'list',
  call: (stub: DurableObjectStub<UtsFeedDO>, auth: string | undefined) => Promise<unknown>,
  mint?: () => Promise<DoRpcMintResult>
): Promise<z.output<Schema> | Refused | { status: 'misconfigured' } | { status: 'unavailable' }> {
  const caller = callerOf(props);
  if (caller !== FEED_DEPLOYMENTS[config.environment]) {
    console.warn(JSON.stringify({ event: 'uts.feed_reads.refused', caller }));
    return { status: 'refused' };
  }
  const index = UtsFeedIndexSchema.safeParse(feed);
  if (!index.success) return { status: 'misconfigured' };
  const startedAt = Date.now();
  try {
    // The mint and the object call share one deadline measured from the call's arrival: the
    // feed Worker gives the object up after 1 second, and a mint that used its whole auth cap
    // must still leave the object time to answer inside that window.
    const minted =
      mint === undefined
        ? await mintDoRpcAuth(env, config, ctx, {
            class: UTS_FEED_DO_CLASS,
            method,
            object: feedRpcIdentity(config, index.data),
          })
        : await mint();
    const auth = doRpcAuthParam(minted);
    if (auth === 'unavailable') return { status: 'unavailable' };
    const deadlineAt = startedAt + FEED_OBJECT_CALL_DEADLINE_MS;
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
  async head(feed: unknown, options?: FeedHeadOptions): Promise<FeedReadsHead> {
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
      (stub, auth) => (withList ? stub.head({ list: true }, auth) : stub.head(undefined, auth))
    );
  }

  async list(feed: unknown, listHash: unknown): Promise<FeedReadsList> {
    return await feedCall(
      this.env,
      readConfig(this.env),
      this.ctx,
      this.ctx.props,
      feed,
      FeedReadsListSchema,
      'uts.feed_reads.list',
      'list',
      (stub, auth) => stub.list(listHash, auth)
    );
  }
}
