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
 * The object call's own deadline, measured from just after the caller-auth mint, retries
 * included: before the feed Worker gives the object up after 1 second (design 5.6), so a failed
 * call reaches it as an answer. It is the same window the feed read had before the mint existed,
 * so the object keeps its native retries.
 */
export const FEED_OBJECT_CALL_DEADLINE_MS = 800;

/**
 * The budget the whole read is sized to: the object's own deadline plus the mint's short
 * dual-accept wait, which ends 50 ms inside the 1 s the feed Worker gives the object (design
 * 5.6). No separate timer enforces it; the two parts are chosen from it, and the object deadline
 * keeps the base's native retries.
 */
export const FEED_CALL_BUDGET_MS = 950;

/** The caller-auth mint's wait in dual-accept: what `FEED_CALL_BUDGET_MS` leaves the object. */
const FEED_MINT_BUDGET_MS = FEED_CALL_BUDGET_MS - FEED_OBJECT_CALL_DEADLINE_MS;

type Refused = { status: 'refused' };

/**
 * Runs one call on feed object `feed` for the binding whose props are `props`. Only the feed
 * Worker of this environment is answered; a feed index outside the two is the caller's deploy
 * error. The result is validated against its contract and copied out of the RPC result, which is
 * then disposed. A call that fails until its deadline is `unavailable`. `mint` is the caller-auth
 * read, injectable so a test can make it slow; it receives the caller's bundle-wait budget, or
 * `undefined` when the mode requires the token.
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
  mint?: (bundleTimeoutMs?: number) => Promise<DoRpcMintResult>
): Promise<z.output<Schema> | Refused | { status: 'misconfigured' } | { status: 'unavailable' }> {
  const caller = callerOf(props);
  if (caller !== FEED_DEPLOYMENTS[config.environment]) {
    console.warn(JSON.stringify({ event: 'uts.feed_reads.refused', caller }));
    return { status: 'refused' };
  }
  const index = UtsFeedIndexSchema.safeParse(feed);
  if (!index.success) return { status: 'misconfigured' };
  // A dual-accept read is admitted without a token, so the mint is optional and may use only
  // what the object's own deadline leaves of the call: the object keeps its full deadline and
  // its native retries, and the call still ends inside the feed Worker's window. In enforce the
  // token is required, so the mint keeps its default cap and the object deadline runs after it,
  // as it did before.
  const mintBudget = config.doRpcAuthMode === 'enforce' ? undefined : FEED_MINT_BUDGET_MS;
  try {
    const minted =
      mint === undefined
        ? await mintDoRpcAuth(
            env,
            config,
            ctx,
            {
              class: UTS_FEED_DO_CLASS,
              method,
              object: feedRpcIdentity(config, index.data),
            },
            { bundleTimeoutMs: mintBudget }
          )
        : await mint(mintBudget);
    const auth = doRpcAuthParam(minted);
    if (auth === 'unavailable') return { status: 'unavailable' };
    const deadlineAt = Date.now() + FEED_OBJECT_CALL_DEADLINE_MS;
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
