import { classifyFailure } from '../oauth/errors';
import {
  type ClientMetadataFetchBudget,
  type MetadataFetchOutcome,
  type MetadataFetcher,
  clientIdUrlProblem,
  fetchClientMetadata,
} from './metadata';
import type { CachedClient, ThirdPartyAccess, ThirdPartyClientRecord } from './store';

/**
 * The third-party client a request names (design 5.9). The identity store caches each Client ID
 * Metadata Document for its HTTP cache time; a missing or stale copy is fetched (a stale copy with
 * its `ETag`) before the client is served, and a blocked client is never fetched again or served.
 *
 * Each isolate fetches one document at a time per client id, and after a failed fetch it does not
 * fetch that id again for 60 seconds, doubling per consecutive failure up to an hour, so a client
 * id that keeps failing costs its host at most one fetch an hour per isolate, whatever the request
 * rate. Every fetch also draws on the isolate's outbound budget (`ClientMetadataFetchBudget`), so
 * a caller rotating source addresses cannot exceed it. A fetch happens before anyone signs in and
 * can store a row, so each fetch also counts against the requesting network's anonymous-write
 * allowance (`fetchRetryAfter`, src/signin/limits.ts); a cached client costs none of these.
 */

export type ClientResolution =
  | { kind: 'client'; client: ThirdPartyClientRecord }
  /** Not a client UTS serves: a bad URL, a document that is missing or refused, or blocked. */
  | { kind: 'refused'; reason: string }
  /** The store or the document host failed; a retry can succeed after `retryAfterSeconds`. */
  | { kind: 'unavailable'; retryAfterSeconds: number }
  /**
   * The requesting network's allowance, or this isolate's outbound fetch budget, is spent; nothing
   * was fetched or stored.
   */
  | { kind: 'rate_limited'; retryAfterSeconds: number };

/** Resolves `clientId` for a request from `address` (`CF-Connecting-IP`, null when absent). */
export type ThirdPartyClients = (
  clientId: string,
  address: string | null
) => Promise<ClientResolution>;

/** After a failed fetch, the client id waits this long before the next fetch in the isolate. */
export const FAILED_FETCH_PAUSE_MS = 60_000;
/** Each further consecutive failure doubles the pause, up to this ceiling. */
export const FAILED_FETCH_MAX_PAUSE_MS = 60 * 60_000;
/** The failure memory holds at most this many ids; past it, the oldest is dropped first. */
const MAX_REMEMBERED_FAILURES = 1_000;

export type ThirdPartyClientsDeps = {
  store: ThirdPartyAccess;
  fetcher: MetadataFetcher;
  now: () => number;
  /** Per isolate: the time until which a client id is not fetched, by id, with its run of failures. */
  failures: Map<string, { until: number; consecutive: number; outcome: ClientResolution }>;
  /** Per isolate: the fetch in flight, by id. */
  inFlight: Map<string, Promise<ClientResolution>>;
  /** Null when `address` may start one more fetch now (and counts it), else the seconds to wait. */
  fetchRetryAfter: (address: string | null) => number | null;
  /** Per isolate: the fetch budget every client id draws from before it starts one. */
  budget: ClientMetadataFetchBudget;
};

function remember(
  deps: ThirdPartyClientsDeps,
  clientId: string,
  outcome: ClientResolution
): ClientResolution {
  // Each consecutive failure doubles the pause, so a host that keeps failing (or a document that
  // keeps being refused) costs one fetch in the first minute, then one in two, up to one an hour.
  const consecutive = (deps.failures.get(clientId)?.consecutive ?? 0) + 1;
  deps.failures.delete(clientId);
  if (deps.failures.size >= MAX_REMEMBERED_FAILURES) {
    const oldest = deps.failures.keys().next();
    if (!oldest.done) deps.failures.delete(oldest.value);
  }
  const pause = Math.min(FAILED_FETCH_MAX_PAUSE_MS, FAILED_FETCH_PAUSE_MS * 2 ** (consecutive - 1));
  const remembered: ClientResolution =
    outcome.kind === 'unavailable'
      ? { kind: 'unavailable', retryAfterSeconds: Math.max(1, Math.ceil(pause / 1000)) }
      : outcome;
  deps.failures.set(clientId, { until: deps.now() + pause, consecutive, outcome: remembered });
  return remembered;
}

function served(cached: CachedClient): ClientResolution {
  return cached.status === 'blocked'
    ? { kind: 'refused', reason: 'blocked' }
    : { kind: 'client', client: cached.record };
}

async function refresh(
  deps: ThirdPartyClientsDeps,
  clientId: string,
  cached: CachedClient | null
): Promise<ClientResolution> {
  const etag = cached?.status === 'active' ? cached.etag : null;
  // The version the fetch started from: the save replaces only that row, so an answer that
  // commits after another fetch's newer document never overwrites it.
  const expectedFetchedAt = cached?.status === 'active' ? cached.fetchedAt : null;
  const fetched: MetadataFetchOutcome = await fetchClientMetadata(clientId, etag, deps.fetcher);
  switch (fetched.kind) {
    case 'not_modified': {
      if (cached?.status !== 'active') {
        return remember(deps, clientId, { kind: 'refused', reason: 'unexpected 304' });
      }
      const extended = await deps.store(store =>
        store.extendClient(clientId, fetched.cacheSeconds, cached.etag)
      );
      deps.failures.delete(clientId);
      // The row the conditional extension read is authoritative: a client blocked or a document
      // replaced while this 304 was in flight answers its current status, never the stale copy.
      return extended === null
        ? remember(deps, clientId, { kind: 'unavailable', retryAfterSeconds: 1 })
        : served(extended);
    }
    case 'document': {
      const saved = await deps.store(store =>
        store.saveClient({
          clientId,
          metadata: fetched.metadata,
          etag: fetched.etag,
          cacheSeconds: fetched.cacheSeconds,
          expectedFetchedAt,
        })
      );
      deps.failures.delete(clientId);
      return served(saved);
    }
    case 'refused':
      console.warn(
        JSON.stringify({ event: 'uts.client_metadata.refused', reason: fetched.reason })
      );
      return remember(deps, clientId, { kind: 'refused', reason: fetched.reason });
    case 'unavailable':
      console.warn(
        JSON.stringify({ event: 'uts.client_metadata.unavailable', reason: fetched.reason })
      );
      return remember(deps, clientId, { kind: 'unavailable', retryAfterSeconds: 1 });
  }
}

export function thirdPartyClients(deps: ThirdPartyClientsDeps): ThirdPartyClients {
  return async (clientId, address) => {
    const problem = clientIdUrlProblem(clientId);
    if (problem !== null) return { kind: 'refused', reason: `client id ${problem}` };
    try {
      const cached = await deps.store(store => store.readClient(clientId));
      if (cached !== null && (cached.status === 'blocked' || cached.fresh)) return served(cached);
      const failed = deps.failures.get(clientId);
      if (failed !== undefined && failed.until > deps.now()) {
        if (failed.outcome.kind === 'unavailable') {
          const remaining = Math.max(1, Math.ceil((failed.until - deps.now()) / 1000));
          return { kind: 'unavailable', retryAfterSeconds: remaining };
        }
        return failed.outcome;
      }
      const running = deps.inFlight.get(clientId);
      if (running !== undefined) return await running;
      // The shared budget is only peeked at first: its refusal must not burn the requesting
      // network's own allowance (`fetchRetryAfter` counts the fetch it allows). The network's
      // allowance goes next — a network that spent it starts no fetch, so it never draws down
      // the shared budget other networks depend on — and the budget is taken last, once both
      // checks passed, in the same synchronous run so the peek cannot go stale in between.
      const budgetCheck = deps.budget.peek(deps.now());
      if (budgetCheck.status === 'spent') {
        return { kind: 'rate_limited', retryAfterSeconds: budgetCheck.retryAfterSeconds };
      }
      const retryAfter = deps.fetchRetryAfter(address);
      if (retryAfter !== null) return { kind: 'rate_limited', retryAfterSeconds: retryAfter };
      const budget = deps.budget.take(deps.now());
      if (budget.status === 'spent') {
        return { kind: 'rate_limited', retryAfterSeconds: budget.retryAfterSeconds };
      }
      const started = refresh(deps, clientId, cached);
      deps.inFlight.set(clientId, started);
      try {
        return await started;
      } finally {
        deps.inFlight.delete(clientId);
      }
    } catch (error) {
      classifyFailure(error, 'client_metadata');
      return { kind: 'unavailable', retryAfterSeconds: Math.ceil(FAILED_FETCH_PAUSE_MS / 1000) };
    }
  };
}
