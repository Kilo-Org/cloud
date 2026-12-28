import {
  WidgetGrantRevocationsSchema,
  WidgetGrantStatusOptionsSchema,
  WidgetGrantStatusSidsSchema,
  type WidgetGrantReadsBinding,
} from '@kilocode/uts-contracts';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { CONNECT_DEADLINE_MS, OPERATION_DEADLINE_MS, withIdentityStore } from './db/client';
import { readConfig, type Env } from './env';
import { admitFeedRpcCaller } from './feed-rpc-auth';
import { widgetGrantStates } from './widget-grant-status';

/**
 * The feed Worker's read of widget-grant state (bound as `UTS_WIDGET_GRANTS`). A widget grant
 * lives for days, so its revocation cannot ride the shared short-lived feed: this reads the grant
 * rows themselves, the same authoritative store `refresh_first_party` checks. `held` is returned
 * only when the caller asks for it, so a feed Worker of an earlier release, which parses the
 * answer strictly, keeps accepting one that omits it. Such an older caller cannot suppress a held
 * grant on its own, so a chunk that holds one answers `unavailable` instead of a revocation list
 * it would act on.
 */
/** Isolate bulkhead: concurrent status reads past this answer retryable `unavailable`. */
const MAX_IN_FLIGHT_STATUS_READS = 4;

/**
 * How long a status read holds its in-flight slot at most: twice the combined connect and
 * operation deadline of one identity-store call. Workers cancels work that outlives its request
 * without running `finally`, so a lease older than this no longer counts; keeping it past the
 * store deadline means a slow read cannot release its slot while it may still hold a primary
 * PostgreSQL connection.
 */
export const WIDGET_GRANT_STATUS_LEASE_MS = 2 * (CONNECT_DEADLINE_MS + OPERATION_DEADLINE_MS);

/**
 * In-flight widget-grant status reads of one isolate, as plain data: each lease is keyed by a
 * number and names when it started.
 */
export type WidgetGrantStatusLimiter = {
  leases: Map<number, number>;
  nextLease: number;
};

export function widgetGrantStatusLimiter(): WidgetGrantStatusLimiter {
  return { leases: new Map(), nextLease: 0 };
}

const WIDGET_GRANT_STATUS_LIMITER = widgetGrantStatusLimiter();

export class WidgetGrantReads extends WorkerEntrypoint<Env> implements WidgetGrantReadsBinding {
  async status(sids: unknown, options?: unknown, auth?: unknown): Promise<unknown> {
    const admission = await admitFeedRpcCaller(
      this.env,
      readConfig(this.env),
      this.ctx.props,
      { entrypoint: 'WidgetGrantReads', method: 'status' },
      auth
    );
    if (admission.status !== 'admitted') return admission;
    const parsed = WidgetGrantStatusSidsSchema.safeParse(sids);
    if (!parsed.success) return { status: 'misconfigured' };
    const withHeld = WidgetGrantStatusOptionsSchema.safeParse(options).data?.held === true;
    const binding = this.env.IDENTITY_STORE;
    if (binding === undefined) return { status: 'unavailable' };
    const limiter = WIDGET_GRANT_STATUS_LIMITER;
    const now = Date.now();
    // A read whose Workers request was cancelled may never run its `finally`; drop its lapsed
    // lease before admission so it cannot permanently occupy a slot.
    for (const [lease, startedAt] of limiter.leases) {
      if (now - startedAt >= WIDGET_GRANT_STATUS_LEASE_MS) limiter.leases.delete(lease);
    }
    if (limiter.leases.size >= MAX_IN_FLIGHT_STATUS_READS) return { status: 'unavailable' };
    const lease = limiter.nextLease;
    limiter.nextLease += 1;
    limiter.leases.set(lease, now);
    try {
      return await this.#status(parsed.data, withHeld, binding);
    } finally {
      limiter.leases.delete(lease);
    }
  }

  async #status(
    sids: string[],
    withHeld: boolean,
    binding: NonNullable<Env['IDENTITY_STORE']>
  ): Promise<unknown> {
    try {
      const states = await withIdentityStore(binding.connectionString, this.ctx, store =>
        widgetGrantStates(store, sids)
      );
      // An older feed Worker cannot express `held` separately, so it would wake a held grant's
      // device from the `ok` answer. Answering `unavailable` for this chunk alone suppresses that
      // wake without retiring any token: the read is retryable and resumes once the hold aborts.
      if (!withHeld && states.held.length > 0) return { status: 'unavailable' };
      return WidgetGrantRevocationsSchema.parse({
        status: 'ok',
        revoked: states.revoked,
        ...(withHeld ? { held: states.held } : {}),
      });
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'uts.widget_grant_reads.failed',
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
      return { status: 'unavailable' };
    }
  }
}
