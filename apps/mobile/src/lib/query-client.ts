import {
  CancelledError,
  MutationCache,
  type Query,
  QueryCache,
  QueryClient,
  type QueryFunction,
  type QueryKey,
} from '@tanstack/react-query';
import { z } from 'zod';

import { handleTrpcQueryError } from '@/lib/auth/trpc-unauthorized';
import { raiseBlockedAccountFromRefusal } from '@/lib/auth/blocked-account-raise';
import { reportTrpcError } from '@/lib/force-update-signal';
import * as availableModels from '@/lib/hooks/use-available-models';
import { reportAppError } from '@/lib/telemetry/app-error-reporting';
import { reportMutationCacheError } from '@/lib/query/mutation-error-reporting';
import {
  isPermissionDeniedError,
  isTerminalTrpcCode,
  isTrpcClientError,
  readTrpcErrorField,
} from '@/lib/trpc-error';

const acceptedActiveSessionsDataSchema = z.object({
  sessions: z.array(z.looseObject({ id: z.string() })),
});

/**
 * The session ids of one accepted (non-manual) `activeSessions.list` result,
 * read defensively: a later refactor of the router's output shape must leave
 * the metadata without provenance (surfaces resolve empty) instead of
 * crashing every observer of the query cache.
 */
function acceptedActiveSessionsRowIds(data: unknown): readonly string[] {
  const parsed = acceptedActiveSessionsDataSchema.safeParse(data);
  if (parsed.success) {
    return parsed.data.sessions.map(row => row.id);
  }
  return [];
}

export type ActiveSessionsQueryMetadata = Readonly<{
  acceptedRevision: number;
  /**
   * The session ids the last accepted (non-manual) server answer listed. A
   * later manual cache write (a socket write, the floor poll) replaces the
   * cache without a server answer, so this set is what an empty live cache is
   * compared against: cache empty while these are still listed means the
   * emptiness was never confirmed by the server, and the surface keeps its
   * last rows from the query cache until the confirmation answer lands.
   */
  acceptedSessionIds: ReadonlySet<string>;
  terminalError: Readonly<{
    error: unknown;
    kind: 'retryable' | 'non-retryable';
  }> | null;
}>;

// Old/manual-only cache entries have no server provenance. They cannot establish
// empty success; keep this fallback while those entries can occur.
const EMPTY_SESSION_ID_SET: ReadonlySet<string> = new Set();
const EMPTY_ACTIVE_SESSIONS_METADATA: ActiveSessionsQueryMetadata = {
  acceptedRevision: 0,
  acceptedSessionIds: EMPTY_SESSION_ID_SET,
  terminalError: null,
};
const activeSessionsMetadata = new WeakMap<Query, ActiveSessionsQueryMetadata>();
const activeSessionsListeners = new WeakMap<Query, Set<() => void>>();
function isActiveSessionsQueryKey(queryKey: unknown): boolean {
  if (!Array.isArray(queryKey) || queryKey.length !== 2) {
    return false;
  }
  const path = queryKey[0];
  if (!Array.isArray(path) || path.length !== 2) {
    return false;
  }
  if (path[0] !== 'activeSessions' || path[1] !== 'list') {
    return false;
  }
  const meta = queryKey[1];
  return (
    Object.prototype.toString.call(meta) === '[object Object]' &&
    (meta as { type?: unknown }).type === 'query'
  );
}

export function getActiveSessionsQueryMetadata(
  query: Query | undefined
): ActiveSessionsQueryMetadata {
  return (query && activeSessionsMetadata.get(query)) ?? EMPTY_ACTIVE_SESSIONS_METADATA;
}

export function subscribeActiveSessionsQueryMetadata(
  query: Query | undefined,
  listener: () => void
): () => void {
  if (!query) {
    return () => undefined;
  }
  const listeners = activeSessionsListeners.get(query) ?? new Set<() => void>();
  activeSessionsListeners.set(query, listeners);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function captureActiveSessionsQueryRefresh(client: QueryClient, queryKey: QueryKey) {
  const query = client.getQueryCache().build(client, { queryKey });
  const revision = getActiveSessionsQueryMetadata(query).acceptedRevision;
  const isCurrent = () => client.getQueryCache().get(query.queryHash) === query;
  return {
    isCurrent,
    hasAcceptedResult: () =>
      isCurrent() && getActiveSessionsQueryMetadata(query).acceptedRevision > revision,
  };
}

/**
 * True once this scope settled on something the server said: an accepted
 * `activeSessions.list` result, or a terminal failure. A socket write alone
 * establishes neither — it is a manual cache write, so a scope whose only
 * traffic is socket writes has no outcome and keeps painting its loading
 * placeholder.
 */
export function hasActiveSessionsServerOutcome(client: QueryClient, queryKey: QueryKey): boolean {
  const metadata = getActiveSessionsQueryMetadata(
    client.getQueryCache().build(client, { queryKey })
  );
  return metadata.acceptedRevision > 0 || metadata.terminalError !== null;
}

/** Keep canceled account/attachment work out of Query's success reducer. */
export function fenceActiveSessionsQuery<TData, TKey extends QueryKey>(
  queryFn: QueryFunction<TData, TKey>,
  isCurrent: () => boolean
): QueryFunction<TData, TKey> {
  return async context => {
    if (!isCurrent()) {
      throw new CancelledError({ revert: true });
    }
    const result = await queryFn(context);
    if (!isCurrent()) {
      throw new CancelledError({ revert: true });
    }
    return result;
  };
}

function observeActiveSessionsQueryOutcomes(queryCache: QueryCache): void {
  // This client-lifetime subscription survives QueryClient.clear().
  queryCache.subscribe(event => {
    const query: Query = event.query;
    // Reject events that cannot change active-session provenance before
    // inspecting the query key.
    if (event.type === 'removed') {
      if (!isActiveSessionsQueryKey(query.queryKey)) {
        return;
      }
      activeSessionsMetadata.delete(query);
    } else if (event.type === 'updated') {
      const { action } = event;
      if (action.type === 'success' && !action.manual) {
        if (!isActiveSessionsQueryKey(query.queryKey)) {
          return;
        }
        const previous = getActiveSessionsQueryMetadata(query);
        activeSessionsMetadata.set(query, {
          acceptedRevision: previous.acceptedRevision + 1,
          acceptedSessionIds: new Set(acceptedActiveSessionsRowIds(action.data)),
          terminalError: null,
        });
      } else if (action.type === 'error' && !(action.error instanceof CancelledError)) {
        if (!isActiveSessionsQueryKey(query.queryKey)) {
          return;
        }
        const previous = getActiveSessionsQueryMetadata(query);
        if (previous.terminalError?.error === action.error) {
          return;
        }
        activeSessionsMetadata.set(query, {
          ...previous,
          terminalError: {
            error: action.error,
            kind: isTerminalTrpcCode(readTrpcErrorField(action.error, 'code'))
              ? 'non-retryable'
              : 'retryable',
          },
        });
      } else if (
        // A query reset to its initial state (`resetQueries`) holds no answer at
        // all, so it keeps no provenance either: a surface must load again
        // rather than present the reset cache as an accepted empty result.
        action.type === 'setState' &&
        activeSessionsMetadata.has(query) &&
        query.state.status === 'pending' &&
        query.state.dataUpdatedAt === 0 &&
        query.state.errorUpdatedAt === 0
      ) {
        if (!isActiveSessionsQueryKey(query.queryKey)) {
          return;
        }
        activeSessionsMetadata.delete(query);
      } else {
        return;
      }
    } else {
      return;
    }
    for (const listener of activeSessionsListeners.get(query) ?? []) {
      listener();
    }
  });
}

type QueryKeyInput = { organizationId?: unknown };

const queryKeyMetaSchema = z.object({ input: z.unknown().optional() });

/** The `input` field of a tRPC query key's meta segment, or undefined. */
function queryKeyInput(queryKey: unknown): QueryKeyInput | undefined {
  if (!Array.isArray(queryKey) || queryKey.length < 2) {
    return undefined;
  }
  const parsedMeta = queryKeyMetaSchema.safeParse(queryKey[1]);
  return parsedMeta.success ? (parsedMeta.data.input as QueryKeyInput | undefined) : undefined;
}

/**
 * Drops a permission-denied query from the cache so the next persister save
 * omits it. An org-scoped query is dropped by its org prefix (procedure path +
 * `input.organizationId`), which also covers every sibling variant of that
 * procedure for the same org; a non-org query is dropped by its exact key. A
 * sibling a screen observes keeps its slot — removing it rebuilds and refetches,
 * which fails again for as long as its error screen mounts — and loses only the
 * denied rows, so every other sibling leaves the cache.
 */
function dropPermissionDeniedQuery(
  queryClient: QueryClient,
  error: unknown,
  query: Query<unknown, unknown, unknown>
): void {
  if (!isPermissionDeniedError(error)) {
    return;
  }
  const input = queryKeyInput(query.queryKey);
  const organizationId = input?.organizationId;
  if (organizationId === undefined || organizationId === null) {
    if (query.isActive()) {
      return;
    }
    queryClient.removeQueries({ queryKey: query.queryKey });
    return;
  }
  const orgPrefix = [query.queryKey[0], { input: { organizationId } }];
  queryClient.removeQueries({ queryKey: orgPrefix, type: 'inactive' });
  for (const observed of queryClient.getQueryCache().findAll({
    queryKey: orgPrefix,
    type: 'active',
  })) {
    observed.setState({ data: undefined });
  }
}

/**
 * A permission denial on an org-scoped query can mean the membership itself is
 * gone (the host removed the member) while the cached `organizations.list`
 * still names the org — the provider's reconciliation then has nothing to act
 * on. Invalidate the shared list so it refetches despite its freshness window;
 * when the fresh list drops the org, `OrganizationProvider` switches to the
 * remaining context. A list still holding the org (role-scoped denial, org
 * intact) changes nothing: the fresh snapshot matches the selection's own.
 */

// Coalesce the staggered wave of org-scoped denials per organization.
const ORGANIZATIONS_LIST_REFRESH_WINDOW_MS = 10_000;
const MAX_TRACKED_ORGANIZATIONS = 64;
const organizationsListRefreshTimes = new WeakMap<QueryClient, Map<unknown, number>>();
function shouldRefreshOrganizationsList(
  queryClient: QueryClient,
  organizationId: unknown,
  now: number
): boolean {
  const refreshes = organizationsListRefreshTimes.get(queryClient) ?? new Map<unknown, number>();
  organizationsListRefreshTimes.set(queryClient, refreshes);
  for (const [id, refreshedAt] of refreshes) {
    if (now - refreshedAt >= ORGANIZATIONS_LIST_REFRESH_WINDOW_MS) {
      refreshes.delete(id);
    }
  }
  const lastRefresh = refreshes.get(organizationId);
  if (lastRefresh !== undefined && now - lastRefresh < ORGANIZATIONS_LIST_REFRESH_WINDOW_MS) {
    return false;
  }
  if (refreshes.size >= MAX_TRACKED_ORGANIZATIONS) {
    refreshes.delete(refreshes.keys().next().value);
  }
  refreshes.set(organizationId, now);
  return true;
}

function refreshOrganizationsListOnPermissionLoss(
  queryClient: QueryClient,
  error: unknown,
  query: Query<unknown, unknown, unknown>
): void {
  if (!isPermissionDeniedError(error)) {
    return;
  }
  const organizationId = queryKeyInput(query.queryKey)?.organizationId;
  if (organizationId === undefined || organizationId === null) {
    return;
  }
  if (!shouldRefreshOrganizationsList(queryClient, organizationId, Date.now())) {
    return;
  }
  // `cancelRefetch: false` keeps one in-flight list fetch alive when several
  // org-scoped queries fail around the same time, instead of cancelling and
  // restarting the shared fetch once per denial.
  void queryClient.invalidateQueries(
    { queryKey: [['organizations', 'list']] },
    { cancelRefetch: false }
  );
}

/**
 * Default freshness for app queries. Screens paint persisted-cache rows before
 * the network answers (U4); this keeps a mount or focus regain from re-requesting
 * the same payload for 30 s. Explicit `staleTime: 0` call sites still override it.
 */
const DEFAULT_QUERY_STALE_TIME_MS = 30_000;

export function createKiloAppQueryClient(): QueryClient {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        // Every explicit invalidation path (invalidateQueries, refetchQueries, refetchInterval, pull-to-refresh) still refetches.
        staleTime: DEFAULT_QUERY_STALE_TIME_MS,
        // Foreground freshness is owned per route by useRouteForegroundRefresh mounts; the blanket focusManager refetch also refetched unfocused tabs.
        refetchOnWindowFocus: false,
        retry: (failureCount, error) => {
          // Only a real tRPC envelope carries a server verdict: a client error
          // has `data.code`, a server-shaped one `shape.data.code`, and a
          // validation failure is permanent either way. A bare top-level `code`
          // also appears on filesystem, transport and domain errors, so it never
          // stops a retry. A terminal code can never be fixed by retrying, so
          // surface it immediately instead of sitting on a skeleton through the
          // default retry backoff.
          if (isTrpcClientError(error) && isTerminalTrpcCode(readTrpcErrorField(error, 'code'))) {
            return false;
          }
          return failureCount < 2;
        },
        retryDelay: attempt => Math.min(1000 * 2 ** attempt, 3000),
      },
    },
    queryCache: new QueryCache({
      onError: (error, query) => {
        void handleTrpcQueryError(error);
        // A blocked account's refusal can land on any procedure first: the
        // identity read has its own freshness window, so the surface the
        // person touched must raise the explanation instead of a generic
        // error. The raise is fenced and idempotent (see the module), and the
        // identity read's hook still owns the clear and the reveal.
        raiseBlockedAccountFromRefusal(error);
        reportTrpcError(error);
        reportAppError(error, { source: 'query', queryKey: query.queryKey });
        // A denied query drops its cached rows even while a screen observes it;
        // only the query object survives, so the screen can show the denial.
        dropPermissionDeniedQuery(queryClient, error, query);
        refreshOrganizationsListOnPermissionLoss(queryClient, error, query);
      },
    }),
    mutationCache: new MutationCache({
      onError: error => {
        reportMutationCacheError(error);
      },
    }),
  });
  const queryCache = queryClient.getQueryCache();
  observeActiveSessionsQueryOutcomes(queryCache);
  // Hook suites may replace the available-models module with a partial mock.
  if (Object.hasOwn(availableModels, 'ensureAvailableModelsCatalogObserver')) {
    availableModels.ensureAvailableModelsCatalogObserver(queryCache);
  }
  return queryClient;
}

export const queryClient = createKiloAppQueryClient();
