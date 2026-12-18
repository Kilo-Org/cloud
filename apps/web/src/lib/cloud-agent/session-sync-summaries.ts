import 'server-only';

import { STS_SESSION_SYNC_SUMMARIES_READ } from '@kilocode/sts-contracts';
import {
  createSessionSyncInternalClient,
  type SessionSyncInternalClient,
  type SessionSyncInternalResult,
} from '@kilocode/worker-utils/session-sync-internal-client';
import {
  SESSION_SYNC_SUMMARY_IDS_MAX,
  isSessionSyncSessionID,
  type SessionIdentityLookupResponse,
  type SessionSummary,
  type SessionSyncTenant,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import type { SessionSyncIdentityReader } from '@kilocode/worker-utils/cloud-agent-session-access';
import {
  resolveServiceSenderAuth,
  ServiceSenderCredentialError,
  serviceSenderHeaders,
  type ServiceSenderAuth,
} from '@kilocode/web-shared/lib/service-sender-auth';
import { SESSION_SYNC_WORKER_URL } from '@/lib/web-config.server';

/**
 * The Web reader of Session Sync's per-user summary index
 * (`/internal/users/:userID/sessions/*`). Hosted Cloud Agent sessions and local CLI v2 sessions
 * live there; the Web app addresses them through the owning user's tenant Durable Object instead
 * of the retired PostgreSQL session row.
 *
 * Every read is best effort. A missing origin, a refused sender, an unavailable credential or a
 * transport failure answers `unavailable` and the caller degrades to what Postgres can still
 * prove, so a Session Sync outage cannot blank the workspace sidebar.
 */

const SESSION_SYNC_PRODUCTION_ORIGIN = 'https://session-sync.kiloapps.io';
const DEFAULT_READ_TIMEOUT_MS = 5_000;
const TRANSIENT_RETRY_DELAY_MS = 100;
/** Only spend a retry when enough caller budget remains for an actual round-trip. */
const MIN_RETRY_TIMEOUT_MS = 250;
/** A bound on one complete list read: the index caps a page, so callers follow `nextCursor`. */
export const HOSTED_SUMMARY_LIST_MAX_ROWS = 2_000;
export const HOSTED_SUMMARY_LIST_MAX_PAGES = 20;
/** How many exact-id chunks one caller sends to the tenant Durable Object at a time. */
const CONCURRENT_SUMMARY_BATCHES = 4;

/** A tenant read that could not answer. `reason` is a fixed code, never a message. */
export type HostedSummaryFailure = {
  reason:
    | 'unconfigured'
    | 'sender_refused'
    | 'credential_unavailable'
    | 'transport_error'
    | 'invalid_response'
    | 'http_error'
    | 'rejected'
    | 'timeout';
  /** The HTTP status when one arrived; null for a transport or configuration failure. */
  status: number | null;
};

export type HostedSummaryRead<T> =
  | { ok: true; value: T }
  | { ok: false; failure: HostedSummaryFailure };

export type HostedSummaryScope = {
  /** The caller, who owns the tenant Durable Object. */
  userId: string;
  /** The live organization scope; null is the personal scope. */
  organizationId: string | null;
};

/** The tenant a scope addresses: a live organization or the caller's personal index. */
export function hostedSummaryTenant(scope: HostedSummaryScope): SessionSyncTenant {
  return scope.organizationId === null
    ? { type: 'user', id: scope.userId }
    : { type: 'organization', id: scope.organizationId };
}

/** The scope kind a log line names; `undefined` is a read across every accessible tenant. */
type HostedSummaryLogScope = { userId: string; organizationId: string | null | undefined };

function summaryScopeLabel(scope: HostedSummaryLogScope): 'personal' | 'organization' | 'all' {
  if (scope.organizationId === undefined) return 'all';
  return scope.organizationId === null ? 'personal' : 'organization';
}

/** Whether this deployment can read Session Sync's summary index at all. */
export function hostedSummariesConfigured(): boolean {
  return SESSION_SYNC_WORKER_URL !== '';
}

/**
 * One structured line per degraded read. It carries no user, session or worktree identifier, only
 * the operation, the fixed reason and the scope kind, so the count of reads still depending on a
 * fallback is measurable from Axiom alone.
 */
function logDegraded(
  operation: 'list' | 'get' | 'lookup',
  failure: HostedSummaryFailure,
  scope: HostedSummaryScope
): void {
  console.warn(
    JSON.stringify({
      event: 'session_sync_summaries_unavailable',
      operation,
      reason: failure.reason,
      status: failure.status,
      scope: summaryScopeLabel(scope),
    })
  );
}

/**
 * One structured line per caller that must fall back. This is the signal the rollout gate counts:
 * a green cutover has zero of these on the normal sidebar, tab and session-open paths.
 */
export function logHostedSummaryFallback(
  operation: 'workspaces' | 'worktree_details' | 'session_list' | 'session_search' | 'session_get',
  scope: HostedSummaryLogScope
): void {
  console.warn(
    JSON.stringify({
      event: 'session_sync_read_fallback',
      operation,
      scope: summaryScopeLabel(scope),
    })
  );
}

/**
 * One structured line when a lookup is not attempted because the id cannot name a Session Sync
 * session. The count separates foreign or legacy input from an ordinary missing summary; it
 * carries no session, user or organization identifier.
 */
function logRejectedLookup(scope: HostedSummaryScope): void {
  console.warn(
    JSON.stringify({
      event: 'session_sync_lookup_rejected',
      reason: 'session_id_outside_namespace',
      scope: summaryScopeLabel(scope),
    })
  );
}

type ClientResolution =
  | { kind: 'client'; createClient: (timeoutMs: number) => SessionSyncInternalClient }
  | { kind: 'failed'; failure: HostedSummaryFailure };

async function resolveClient(): Promise<ClientResolution> {
  if (!SESSION_SYNC_WORKER_URL) {
    return { kind: 'failed', failure: { reason: 'unconfigured', status: null } };
  }
  let sender: ServiceSenderAuth;
  try {
    sender = resolveServiceSenderAuth({
      auth: 'sts',
      url: SESSION_SYNC_WORKER_URL,
      productionOrigin: SESSION_SYNC_PRODUCTION_ORIGIN,
      runtime: process.env,
    });
  } catch {
    return { kind: 'failed', failure: { reason: 'sender_refused', status: null } };
  }
  if (sender.kind === 'refused') {
    return { kind: 'failed', failure: { reason: 'sender_refused', status: null } };
  }
  let token: string;
  try {
    const headers = await serviceSenderHeaders({
      sender,
      variable: 'session sync summaries sender',
      label: 'session sync summaries',
      request: STS_SESSION_SYNC_SUMMARIES_READ,
      // The summaries routes admit only an STS token; there is no legacy credential arm.
      legacyHeaders: async () => ({}),
    });
    const authorization = headers.Authorization;
    if (!authorization?.startsWith('Bearer ')) {
      return { kind: 'failed', failure: { reason: 'credential_unavailable', status: null } };
    }
    token = authorization.slice('Bearer '.length);
  } catch (error) {
    if (error instanceof ServiceSenderCredentialError && error.failure.kind === 'refused') {
      return { kind: 'failed', failure: { reason: 'sender_refused', status: null } };
    }
    return { kind: 'failed', failure: { reason: 'credential_unavailable', status: null } };
  }
  return {
    kind: 'client',
    createClient: timeoutMs =>
      createSessionSyncInternalClient({
        origin: SESSION_SYNC_WORKER_URL,
        token,
        timeoutMs,
      }),
  };
}

function failureOf(failure: { status: number | null; code: string }): HostedSummaryFailure {
  const status = failure.status;
  if (failure.code === 'timeout') return { reason: 'timeout', status };
  if (status === null) return { reason: 'transport_error', status: null };
  if (status >= 500) return { reason: 'http_error', status };
  if (failure.code === 'invalid_response') return { reason: 'invalid_response', status };
  // A refusal from a receiver is the same outcome for every 4xx: the read did not answer.
  return { reason: 'rejected', status };
}

function isRetryableSummaryFailure(failure: HostedSummaryFailure): boolean {
  return (
    failure.reason === 'transport_error' ||
    failure.reason === 'timeout' ||
    failure.reason === 'http_error'
  );
}

function delayMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export type SummaryRetryOptions = {
  /** Optional caller deadline epoch (ms); caps each attempt and skips retry if too little remains. */
  deadlineAt?: number;
  maxTimeoutMs?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * Executes one idempotent Session Sync summary read with at most one bounded retry on transient
 * upstream 5xx, timeout, or transport failures. Refusals (4xx) and configuration errors never retry.
 */
export async function withTransientSummaryRetry<T>(
  execute: (timeoutMs: number) => Promise<SessionSyncInternalResult<T>>,
  options: SummaryRetryOptions = {}
): Promise<HostedSummaryRead<T>> {
  const now = options.now ?? Date.now;
  const maxTimeoutMs = options.maxTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? TRANSIENT_RETRY_DELAY_MS;
  const sleep = options.sleep ?? delayMs;
  // Always bound both attempts to a single total deadline so omitting `deadlineAt` still recovers
  // from fast transient errors without doubling hang latency before fallback.
  const deadlineAt = options.deadlineAt ?? now() + maxTimeoutMs;

  const remainingTimeout = (): number | null => {
    const remaining = deadlineAt - now();
    return remaining > 0 ? Math.min(maxTimeoutMs, remaining) : null;
  };

  const firstTimeout = remainingTimeout();
  if (firstTimeout === null) {
    return { ok: false, failure: { reason: 'timeout', status: null } };
  }
  const first = await execute(firstTimeout);
  if (first.ok) return { ok: true, value: first.value };

  const firstFailure = failureOf(first);
  if (!isRetryableSummaryFailure(firstFailure)) {
    return { ok: false, failure: firstFailure };
  }
  if (deadlineAt - now() <= retryDelayMs + MIN_RETRY_TIMEOUT_MS) {
    return { ok: false, failure: firstFailure };
  }
  if (retryDelayMs > 0) await sleep(retryDelayMs);

  const retryTimeout = remainingTimeout();
  if (retryTimeout === null) {
    return { ok: false, failure: firstFailure };
  }
  const second = await execute(retryTimeout);
  if (second.ok) return { ok: true, value: second.value };
  return { ok: false, failure: failureOf(second) };
}

export type ListHostedSessionsQuery = HostedSummaryScope & {
  /** Rows with activity at or after this instant, plus sessions waiting on the user. */
  activeOrRecentSince?: number;
  /** Case-insensitive substring of the effective title. */
  search?: string;
  /** Only sessions created by the Cloud Agent control plane. */
  cloudAgentOnly?: boolean;
  limit?: number;
  /** Optional caller deadline epoch (ms) capping per-attempt timeouts and retries. */
  deadlineAt?: number;
};

export type HostedListPage = { summaries: SessionSummary[]; nextCursor: string | null };

/**
 * Follows the tenant index's `nextCursor` until it is exhausted or a bound is reached, so a caller
 * never treats one capped page as the complete answer. A failed page fails the whole read: a
 * partial list would silently hide a workspace.
 */
export async function collectSessionSummaryPages(
  fetchPage: (cursor: string | undefined) => Promise<HostedSummaryRead<HostedListPage>>,
  options: { maxRows?: number; maxPages?: number } = {}
): Promise<HostedSummaryRead<SessionSummary[]>> {
  const maxRows = options.maxRows ?? HOSTED_SUMMARY_LIST_MAX_ROWS;
  const maxPages = options.maxPages ?? HOSTED_SUMMARY_LIST_MAX_PAGES;
  const collected: SessionSummary[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const read = await fetchPage(cursor);
    if (!read.ok) return read;
    for (const summary of read.value.summaries) {
      if (seen.has(summary.sessionID)) continue;
      seen.add(summary.sessionID);
      collected.push(summary);
      if (collected.length >= maxRows) {
        console.warn(
          JSON.stringify({
            event: 'session_sync_summaries_truncated',
            reason: 'row_cap',
            rows: maxRows,
          })
        );
        return { ok: true, value: collected };
      }
    }
    if (read.value.nextCursor === null) return { ok: true, value: collected };
    cursor = read.value.nextCursor;
  }
  console.warn(
    JSON.stringify({
      event: 'session_sync_summaries_truncated',
      reason: 'page_cap',
      pages: maxPages,
    })
  );
  return { ok: true, value: collected };
}

/**
 * Every summary a tenant list answers, following the index's pages. The caller gets a complete set
 * for its filter, not one capped page.
 */
export async function listHostedSessionSummaries(
  query: ListHostedSessionsQuery
): Promise<HostedSummaryRead<SessionSummary[]>> {
  const scope: HostedSummaryScope = { userId: query.userId, organizationId: query.organizationId };
  const resolved = await resolveClient();
  if (resolved.kind === 'failed') {
    logDegraded('list', resolved.failure, scope);
    return { ok: false, failure: resolved.failure };
  }
  // One cumulative deadline bounds every page and any retry so sequential pagination never
  // compounds timeouts on a slow upstream.
  const deadlineAt = query.deadlineAt ?? Date.now() + DEFAULT_READ_TIMEOUT_MS;
  return collectSessionSummaryPages(async cursor => {
    const read = await withTransientSummaryRetry(
      timeoutMs =>
        resolved.createClient(timeoutMs).listSessionSummaries(query.userId, {
          version: 1,
          tenant: hostedSummaryTenant(scope),
          ...(query.activeOrRecentSince === undefined
            ? {}
            : { activeOrRecentSince: query.activeOrRecentSince }),
          ...(query.search === undefined ? {} : { search: query.search }),
          ...(query.cloudAgentOnly === undefined ? {} : { cloudAgentOnly: query.cloudAgentOnly }),
          ...(query.limit === undefined ? {} : { limit: query.limit }),
          ...(cursor === undefined ? {} : { cursor }),
        }),
      { deadlineAt }
    );
    if (!read.ok) {
      logDegraded('list', read.failure, scope);
      return read;
    }
    return read;
  });
}

/**
 * One batched read for the exact ids the caller already knows. Ids the tenant no longer has
 * (deleted or never created) are simply absent from the answer. Chunked to the contract's per-call
 * bound, and only a few chunks are in flight at a time.
 */
export async function getHostedSessionSummaries(
  scope: HostedSummaryScope,
  sessionIds: readonly string[],
  options: { deadlineAt?: number } = {}
): Promise<HostedSummaryRead<SessionSummary[]>> {
  const ids = [...new Set(sessionIds)];
  if (ids.length === 0) return { ok: true, value: [] };
  const resolved = await resolveClient();
  if (resolved.kind === 'failed') {
    logDegraded('get', resolved.failure, scope);
    return { ok: false, failure: resolved.failure };
  }
  const tenant = hostedSummaryTenant(scope);
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += SESSION_SYNC_SUMMARY_IDS_MAX) {
    chunks.push(ids.slice(index, index + SESSION_SYNC_SUMMARY_IDS_MAX));
  }
  const summaries: SessionSummary[] = [];
  // One cumulative deadline bounds every sequential batch and any retry.
  const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_READ_TIMEOUT_MS;
  // A workspace read passes every chat id the account owns, so the chunks run a few at a time:
  // one tenant Durable Object must not receive dozens of simultaneous five-second reads.
  for (let index = 0; index < chunks.length; index += CONCURRENT_SUMMARY_BATCHES) {
    const batch = await Promise.all(
      chunks.slice(index, index + CONCURRENT_SUMMARY_BATCHES).map(chunk =>
        withTransientSummaryRetry(
          timeoutMs =>
            resolved.createClient(timeoutMs).getSessionSummaries(scope.userId, {
              version: 1,
              tenant,
              sessionIds: chunk,
            }),
          { deadlineAt }
        )
      )
    );
    for (const read of batch) {
      if (!read.ok) {
        logDegraded('get', read.failure, scope);
        return read;
      }
      summaries.push(...read.value.summaries);
    }
  }
  return { ok: true, value: summaries };
}

/**
 * The one summary a hosted session id resolves to. A missing summary is `ok: true, value: null`,
 * not a failure: the row may legitimately have been deleted.
 */
export async function lookupHostedSessionSummary(
  scope: HostedSummaryScope,
  identity: { sessionId?: string; cloudAgentSessionId?: string },
  options: { deadlineAt?: number } = {}
): Promise<HostedSummaryRead<SessionSummary | null>> {
  // A session id outside Session Sync's id space cannot name a stored session. Treat it like a
  // missing summary instead of sending a lookup the contract rejects, so a caller that received a
  // foreign or legacy id answers not-found rather than a server error.
  const sessionId =
    identity.sessionId !== undefined && isSessionSyncSessionID(identity.sessionId)
      ? identity.sessionId
      : undefined;
  if (sessionId === undefined && identity.cloudAgentSessionId === undefined) {
    if (identity.sessionId !== undefined) logRejectedLookup(scope);
    return { ok: true, value: null };
  }
  const resolved = await resolveClient();
  if (resolved.kind === 'failed') {
    logDegraded('lookup', resolved.failure, scope);
    return { ok: false, failure: resolved.failure };
  }
  const read = await withTransientSummaryRetry(
    timeoutMs =>
      resolved.createClient(timeoutMs).lookupSession(scope.userId, {
        version: 1,
        ...(sessionId === undefined ? {} : { sessionID: sessionId }),
        ...(identity.cloudAgentSessionId === undefined
          ? {}
          : { cloudAgentSessionId: identity.cloudAgentSessionId }),
      }),
    { deadlineAt: options.deadlineAt }
  );
  if (!read.ok) {
    logDegraded('lookup', read.failure, scope);
    return read;
  }
  return read;
}

/**
 * One creator-scoped identity read that keeps tombstones and tenant mismatches visible, for the
 * strict hosted-session resolver. A session id outside Session Sync's namespace answers `absent`
 * (no authoritative record) instead of being sent to the service.
 */
export async function lookupHostedSessionIdentity(
  query: {
    userId: string;
    sessionId?: string;
    cloudAgentSessionId?: string;
    tenant?: SessionSyncTenant;
  },
  options: { deadlineAt?: number } = {}
): Promise<HostedSummaryRead<SessionIdentityLookupResponse>> {
  const scope: HostedSummaryScope = {
    userId: query.userId,
    organizationId: query.tenant?.type === 'organization' ? query.tenant.id : null,
  };
  const sessionId =
    query.sessionId !== undefined && isSessionSyncSessionID(query.sessionId)
      ? query.sessionId
      : undefined;
  if (sessionId === undefined && query.cloudAgentSessionId === undefined) {
    if (query.sessionId !== undefined) logRejectedLookup(scope);
    return { ok: true, value: { outcome: 'absent' } };
  }
  const resolved = await resolveClient();
  if (resolved.kind === 'failed') {
    logDegraded('lookup', resolved.failure, scope);
    return { ok: false, failure: resolved.failure };
  }
  const read = await withTransientSummaryRetry(
    timeoutMs =>
      resolved.createClient(timeoutMs).lookupSessionIdentity(query.userId, {
        version: 1,
        ...(sessionId === undefined ? {} : { sessionID: sessionId }),
        ...(query.cloudAgentSessionId === undefined
          ? {}
          : { cloudAgentSessionId: query.cloudAgentSessionId }),
        ...(query.tenant === undefined ? {} : { tenant: query.tenant }),
      }),
    { deadlineAt: options.deadlineAt }
  );
  if (!read.ok) {
    logDegraded('lookup', read.failure, scope);
    return read;
  }
  return read;
}

/** Adapts the web identity read to the shared resolver's reader contract. */
export const hostedSessionIdentityReader: SessionSyncIdentityReader = async input => {
  const read = await lookupHostedSessionIdentity({
    userId: input.userID,
    ...(input.sessionID === undefined ? {} : { sessionId: input.sessionID }),
    ...(input.cloudAgentSessionId === undefined
      ? {}
      : { cloudAgentSessionId: input.cloudAgentSessionId }),
    ...(input.tenant === undefined ? {} : { tenant: input.tenant }),
  });
  return read.ok
    ? { ok: true, value: read.value }
    : { ok: false, status: read.failure.status, code: read.failure.reason };
};
