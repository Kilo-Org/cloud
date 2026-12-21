import {
  isDynamicThirdPartyClientId,
  isPreregisteredThirdPartyClientId,
} from '@kilocode/uts-contracts';
import { classifyFailure } from '../oauth/errors';
import { thirdPartyClientReference } from '../oauth/refusals';
import type { FeedPublish } from '../revocation/publish';
import {
  type ClientMetadataFetchBudget,
  type MetadataFetchOutcome,
  type MetadataFetcher,
  CLIENT_ID_MISMATCH_REASON,
  CLIENT_METADATA_NOT_CACHEABLE_REASON,
  clientIdUrlProblem,
  fetchClientMetadata,
  THIRD_PARTY_CLIENT_ID_MAX_LENGTH,
} from './metadata';
import type { CachedClient, ThirdPartyAccess, ThirdPartyClientRecord } from './store';

/**
 * The third-party client a request names (design 5.9). The identity store caches each Client ID
 * Metadata Document for its HTTP cache time. An expired copy must be revalidated before the
 * client is served. A blocked client is never served. Pre-registered clients only use the
 * identity store and never

 * fetch metadata.
 *
 * After a failed fetch an id is not fetched again for 60 seconds, doubling per consecutive failure
 * up to an hour, so a client id that keeps failing costs its host at most one fetch an hour per
 * isolate, whatever the request rate. Every fetch draws on the isolate's outbound budget, with a
 * quarter reserved for revalidation. A fetch can store a row before sign-in, so it also counts
 * against the requesting network's anonymous-write allowance (`fetchRetryAfter`,
 * src/signin/limits.ts). The resolver keeps no fetch promise: a Worker isolates requests from
 * each other, so a promise could only ever serve one of them.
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

const PUBLIC_CLIENT_REFUSAL_DESCRIPTIONS = new Map<string, string>([
  ['client id too long', `client_id URL exceeds ${THIRD_PARTY_CLIENT_ID_MAX_LENGTH} characters`],
  ['client id not a URL', 'client_id must be a valid HTTPS URL'],
  ['client id not HTTPS', 'client_id must use the https scheme'],
  ['client id not in canonical form', 'client_id URL must be in canonical form'],
  ['client id carries credentials', 'client_id URL must not include user info'],
  ['client id names a port', 'client_id URL must not specify a port'],
  ['client id has a query or fragment', 'client_id URL must not include a query or fragment'],
  ['client id has no path', 'client_id URL must include a non-root path'],
  ['client id names an IP address', 'client_id host must be a domain name, not an IP address'],
  [
    'client id does not name a domain',
    'client_id host must be a public domain name with at least two labels',
  ],
  ['client id names a private host', 'client_id host must be publicly reachable'],
  ['client id names a Kilo host', 'client_id host must not use a Kilo domain'],
  ['redirected', 'client_id metadata document redirected; redirects are not followed'],
  ['not JSON', 'client_id metadata document must have an application/json Content-Type'],
  ['body too large', 'client_id metadata document exceeds 8 KiB'],
  ['body is not UTF-8', 'client_id metadata document must be valid UTF-8'],
  ['body is not JSON', 'client_id metadata document is not valid JSON'],
  ['document does not validate', 'client_id metadata document failed schema validation'],
  [
    CLIENT_ID_MISMATCH_REASON,
    'client_id metadata document client_id does not match the document URL',
  ],
  ['unexpected 304', 'client_id metadata document returned 304 without a cached copy'],
  [
    CLIENT_METADATA_NOT_CACHEABLE_REASON,
    'client_id metadata document may not be stored by a shared cache',
  ],
]);

const REFUSED_CLIENT_HTTP_STATUS = /^status ([124]\d\d)$/;

/**
 * Maps an internal CIMD refusal reason to a safe public `error_description`. Blocked clients and
 * any unrecognized reason collapse to `'unknown client'` so block status is never disclosed.
 */
export function publicClientRefusalDescription(reason: string): string {
  const mapped = PUBLIC_CLIENT_REFUSAL_DESCRIPTIONS.get(reason);
  if (mapped !== undefined) return mapped;
  const statusMatch = REFUSED_CLIENT_HTTP_STATUS.exec(reason);
  if (statusMatch !== null) {
    return `client_id metadata document returned HTTP ${statusMatch[1]}`;
  }
  return 'unknown client';
}

/**
 * Returns a public diagnostic for a URL-shaped `client_id` rejected before metadata fetch, or
 * `'unknown client'` for non-URL client IDs (such as typos of first-party IDs).
 */
export function publicUnknownClientDescription(clientId: string): string {
  if (isDynamicThirdPartyClientId(clientId)) return 'unknown client';
  if (!clientId.includes('://') && clientId.length <= THIRD_PARTY_CLIENT_ID_MAX_LENGTH)
    return 'unknown client';
  const problem = clientIdUrlProblem(clientId);
  return problem === null
    ? 'unknown client'
    : publicClientRefusalDescription(`client id ${problem}`);
}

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
  /** Null when `address` may start one more fetch now (and counts it), else the seconds to wait. */
  fetchRetryAfter: (address: string | null) => number | null;
  /** Per isolate: the fetch budget every client id draws from before it starts one. */
  budget: ClientMetadataFetchBudget;
  /** Writes the feed entries of the families a client id mismatch revoked. */
  publish: FeedPublish;
  /** Ends any held request identity-store connection before external HTTP or feed publishing. */
  releaseStore?: () => void;
};

function remember(
  deps: ThirdPartyClientsDeps,
  clientId: string,
  outcome: ClientResolution,
  expectedConsecutive: number
): ClientResolution {
  const current = deps.failures.get(clientId);
  // A concurrent request from the same retry window already recorded this failure: answering
  // from its entry keeps the pause at one minute instead of compounding to an hour.
  if (
    current !== undefined &&
    current.consecutive > expectedConsecutive &&
    current.until > deps.now()
  ) {
    return outcome.kind === 'unavailable'
      ? {
          kind: 'unavailable',
          retryAfterSeconds: Math.max(1, Math.ceil((current.until - deps.now()) / 1000)),
        }
      : outcome;
  }
  // Each consecutive failure doubles the pause, so a host that keeps failing (or a document that
  // keeps being refused) costs one fetch in the first minute, then one in two, up to one an hour.
  const consecutive = (current?.consecutive ?? 0) + 1;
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

/** Logs a metadata failure without the caller-supplied path: only the validated host and hash. */
async function logMetadataFailure(
  event: 'uts.client_metadata.refused' | 'uts.client_metadata.unavailable',
  clientId: string,
  reason: string
): Promise<void> {
  console.warn(
    JSON.stringify({
      event,
      clientHost: new URL(clientId).hostname,
      clientRef: await thirdPartyClientReference(clientId),
      reason,
    })
  );
}

async function refresh(
  deps: ThirdPartyClientsDeps,
  clientId: string,
  cached: CachedClient | null,
  expectedConsecutive: number
): Promise<ClientResolution> {
  const etag = cached?.status === 'active' ? cached.etag : null;
  // The version the fetch started from: the save replaces only that row, so an answer that
  // commits after another fetch's newer document never overwrites it.
  const expectedFetchedAt = cached?.status === 'active' ? cached.fetchedAt : null;
  // The fetch leaves the Worker for the client's host: end any held identity-store connection
  // before the external request instead of pinning a pooled socket across it.
  deps.releaseStore?.();
  const fetched: MetadataFetchOutcome = await fetchClientMetadata(
    clientId,
    etag,
    deps.fetcher,
    cached?.status === 'active' ? cached.cacheSeconds : null
  );
  switch (fetched.kind) {
    case 'not_modified': {
      if (cached?.status !== 'active') {
        return remember(
          deps,
          clientId,
          { kind: 'refused', reason: 'unexpected 304' },
          expectedConsecutive
        );
      }
      const extended = await deps.store(store =>
        store.extendClient(clientId, fetched.cacheSeconds, cached.etag, fetched.omitEtag)
      );
      deps.failures.delete(clientId);
      // The row the conditional extension read is authoritative: a client blocked or a document
      // replaced while this 304 was in flight answers its current status, never the stale copy.
      return extended === null
        ? remember(
            deps,
            clientId,
            { kind: 'unavailable', retryAfterSeconds: 1 },
            expectedConsecutive
          )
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
      await logMetadataFailure('uts.client_metadata.refused', clientId, fetched.reason);
      // CIMD section 6.1: a stored client whose document now names another client id no longer
      // identifies the client its grants were issued to, so its live families end. A first fetch
      // has no grants, and an outage or any other refusal never revokes.
      if (fetched.reason === CLIENT_ID_MISMATCH_REASON && cached?.status === 'active') {
        const entries = await deps.store(store => store.revokeClientFamilies(clientId));
        console.warn(
          JSON.stringify({ event: 'uts.client_metadata.mismatch_revoked', entries: entries.length })
        );
        deps.releaseStore?.();
        await deps.publish(entries);
      }
      return remember(
        deps,
        clientId,
        { kind: 'refused', reason: fetched.reason },
        expectedConsecutive
      );
    case 'unavailable':
      await logMetadataFailure('uts.client_metadata.unavailable', clientId, fetched.reason);
      return remember(
        deps,
        clientId,
        { kind: 'unavailable', retryAfterSeconds: 1 },
        expectedConsecutive
      );
  }
}

export function thirdPartyClients(deps: ThirdPartyClientsDeps): ThirdPartyClients {
  return async (clientId, address) => {
    const preregistered = isPreregisteredThirdPartyClientId(clientId);
    const dynamic = isDynamicThirdPartyClientId(clientId);
    if (!preregistered && !dynamic) {
      const problem = clientIdUrlProblem(clientId);
      if (problem !== null) return { kind: 'refused', reason: `client id ${problem}` };
    }
    try {
      const cached = await deps.store(store => store.readClient(clientId));
      if (cached?.status === 'blocked') return served(cached);
      if (dynamic) {
        return cached !== null
          ? served(cached)
          : { kind: 'refused', reason: 'registration unavailable' };
      }
      if (cached?.fresh) return served(cached);
      if (preregistered) return { kind: 'refused', reason: 'registration unavailable' };
      const failed = deps.failures.get(clientId);
      if (failed !== undefined && failed.until > deps.now()) {
        if (failed.outcome.kind === 'unavailable') {
          const remaining = Math.max(1, Math.ceil((failed.until - deps.now()) / 1000));
          return { kind: 'unavailable', retryAfterSeconds: remaining };
        }
        return failed.outcome;
      }
      // The shared budget is only peeked at first: its refusal must not burn the requesting
      // network's own allowance (`fetchRetryAfter` counts the fetch it allows). The network's
      // allowance goes next — a network that spent it starts no fetch, so it never draws down
      // the shared budget other networks depend on — and the budget is taken last, once both
      // checks passed.
      const now = deps.now();
      const known = cached !== null;
      const budgetCheck = deps.budget.peek(now, known);
      const retryAfter =
        budgetCheck.status === 'spent'
          ? budgetCheck.retryAfterSeconds
          : deps.fetchRetryAfter(address);
      if (retryAfter !== null) return { kind: 'rate_limited', retryAfterSeconds: retryAfter };
      const taken = deps.budget.take(now, known);
      if (taken.status === 'spent') {
        return { kind: 'rate_limited', retryAfterSeconds: taken.retryAfterSeconds };
      }
      const expectedConsecutive = deps.failures.get(clientId)?.consecutive ?? 0;
      return await refresh(deps, clientId, cached, expectedConsecutive);
    } catch (error) {
      classifyFailure(error, 'client_metadata');
      return { kind: 'unavailable', retryAfterSeconds: Math.ceil(FAILED_FETCH_PAUSE_MS / 1000) };
    }
  };
}
