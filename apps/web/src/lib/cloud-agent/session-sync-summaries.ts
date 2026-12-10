import 'server-only';

import { STS_SESSION_SYNC_SUMMARIES_READ } from '@kilocode/sts-contracts';
import {
  createSessionSyncInternalClient,
  type SessionSyncInternalClient,
} from '@kilocode/worker-utils/session-sync-internal-client';
import {
  SESSION_SYNC_SUMMARY_IDS_MAX,
  type SessionSummary,
  type SessionSyncTenant,
} from '@kilocode/worker-utils/session-sync-internal-contract';
import {
  resolveServiceSenderAuth,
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

type ClientResolution =
  | { kind: 'client'; client: SessionSyncInternalClient }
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
  } catch {
    return { kind: 'failed', failure: { reason: 'credential_unavailable', status: null } };
  }
  return {
    kind: 'client',
    client: createSessionSyncInternalClient({
      origin: SESSION_SYNC_WORKER_URL,
      token,
      timeoutMs: DEFAULT_READ_TIMEOUT_MS,
    }),
  };
}

function failureOf(failure: { status: number | null; code: string }): HostedSummaryFailure {
  const status = failure.status;
  if (status === null) return { reason: 'transport_error', status: null };
  if (failure.code === 'timeout') return { reason: 'timeout', status };
  // A refusal from a receiver is the same outcome for every 4xx: the read did not answer.
  if (status < 500) return { reason: 'rejected', status };
  return { reason: 'http_error', status };
}

export type ListHostedSessionsQuery = HostedSummaryScope & {
  /** Rows with activity at or after this instant, plus sessions waiting on the user. */
  activeOrRecentSince?: number;
  /** Case-insensitive substring of the effective title. */
  search?: string;
  /** Only sessions created by the Cloud Agent control plane. */
  cloudAgentOnly?: boolean;
  limit?: number;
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
  return collectSessionSummaryPages(async cursor => {
    const result = await resolved.client.listSessionSummaries(query.userId, {
      version: 1,
      tenant: hostedSummaryTenant(scope),
      ...(query.activeOrRecentSince === undefined
        ? {}
        : { activeOrRecentSince: query.activeOrRecentSince }),
      ...(query.search === undefined ? {} : { search: query.search }),
      ...(query.cloudAgentOnly === undefined ? {} : { cloudAgentOnly: query.cloudAgentOnly }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
      ...(cursor === undefined ? {} : { cursor }),
    });
    if (!result.ok) {
      const failure = failureOf(result);
      logDegraded('list', failure, scope);
      return { ok: false, failure };
    }
    return { ok: true, value: result.value };
  });
}

/**
 * One batched read for the exact ids the caller already knows. Ids the tenant no longer has
 * (deleted or never created) are simply absent from the answer. Chunked to the contract's per-call
 * bound, and only a few chunks are in flight at a time.
 */
export async function getHostedSessionSummaries(
  scope: HostedSummaryScope,
  sessionIds: readonly string[]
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
  // A workspace read passes every chat id the account owns, so the chunks run a few at a time:
  // one tenant Durable Object must not receive dozens of simultaneous five-second reads.
  for (let index = 0; index < chunks.length; index += CONCURRENT_SUMMARY_BATCHES) {
    const batch = await Promise.all(
      chunks.slice(index, index + CONCURRENT_SUMMARY_BATCHES).map(chunk =>
        resolved.client.getSessionSummaries(scope.userId, {
          version: 1,
          tenant,
          sessionIds: chunk,
        })
      )
    );
    for (const result of batch) {
      if (!result.ok) {
        const failure = failureOf(result);
        logDegraded('get', failure, scope);
        return { ok: false, failure };
      }
      summaries.push(...result.value.summaries);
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
  identity: { sessionId?: string; cloudAgentSessionId?: string }
): Promise<HostedSummaryRead<SessionSummary | null>> {
  if (identity.sessionId === undefined && identity.cloudAgentSessionId === undefined) {
    return { ok: true, value: null };
  }
  const resolved = await resolveClient();
  if (resolved.kind === 'failed') {
    logDegraded('lookup', resolved.failure, scope);
    return { ok: false, failure: resolved.failure };
  }
  const result = await resolved.client.lookupSession(scope.userId, {
    version: 1,
    ...(identity.sessionId === undefined ? {} : { sessionID: identity.sessionId }),
    ...(identity.cloudAgentSessionId === undefined
      ? {}
      : { cloudAgentSessionId: identity.cloudAgentSessionId }),
  });
  if (!result.ok) {
    const failure = failureOf(result);
    logDegraded('lookup', failure, scope);
    return { ok: false, failure };
  }
  return { ok: true, value: result.value };
}
