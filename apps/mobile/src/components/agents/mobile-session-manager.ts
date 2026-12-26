/* eslint-disable max-lines -- fetchSession NOT_FOUND retry helpers stay with the manager (M1). */
import {
  type CloudAgentSessionId,
  type CloudSessionMetadata,
  createSessionManager,
  type FetchedSessionData,
  type JotaiStore,
  type KiloSessionId,
  type ResolvedSession,
  type SessionManager,
  type SessionSnapshotPageOutcome,
  type UserWebConnection,
} from '@kilocode/cloud-agent-sdk';
import { normalizeTransportPayload } from '@/components/agents/mobile-session-transport-payload';
import { withCloudAgentDiagnostics } from '@/components/agents/mobile-session-diagnostics';
import { RequestDeadlineError } from '@kilocode/event-service';
import {
  fetchMobileSessionSnapshotPage,
  readMobileSessionSnapshotPage,
} from '@/components/agents/mobile-session-page-adapter';
import {
  SESSION_HISTORY_FAILURES,
  SessionHistoryFailureError,
} from '@/components/agents/session-history-failures';
import { type AgentMode } from '@/components/agents/mode-normalize';
import { parseCloudAgentSessionId, parseOrganizationScope } from '@/lib/cloud-agent-scope';
import { CLOUD_AGENT_WS_URL, WEB_BASE_URL } from '@/lib/config';
import {
  fetchCloudAgentStreamTicket,
  StreamTicketResponseSchema,
} from '@/lib/cloud-agent-stream-ticket';
import { SPAWNED_NOT_FOUND_MAX_ATTEMPTS } from '@/lib/spawned-not-found-retry';
import { trpcClient } from '@/lib/trpc';
import { CREATION_IN_PROGRESS_MESSAGE } from '@/lib/operation-markers';
import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { readTrpcErrorField } from '@/lib/trpc-error';
import { createNativeUserWebConnectionLifecycleHooks } from '@/lib/user-web-connection-lifecycle';
import { answerSessionPermission } from '@/lib/glanceable/approve-ask';
import { PermissionNotPendingError } from '@/lib/glanceable/permission-not-pending';
import { cacheToolAttachment } from '@/components/agents/tool-card-image-cache';
import { cacheFilePart } from '@/components/agents/file-part-cache';
import {
  clearPendingSendConfirmation,
  persistPendingSendConfirmation,
  readPendingSendConfirmations,
} from '@/lib/persist/pending-send-confirmations';
import {
  persistResolvedDeliveryFailure,
  readResolvedDeliveryFailures,
} from '@/lib/persist/resolved-delivery-failures';
import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

export { StreamTicketResponseSchema };

function assertInteractionPending(result: { success: boolean } | undefined): void {
  if (result?.success === false) {
    throw new PermissionNotPendingError();
  }
}

type SessionWithRuntimeState =
  inferRouterOutputs<MobileRouter>['cliSessionsV2']['getWithRuntimeState'];
type CatalogSession = inferRouterOutputs<MobileRouter>['cliSessionsV2']['get'];
type CatalogRow = SessionWithRuntimeState | CatalogSession;

/** A route-seeded or cached row that already carries the runtime-state payload. */
function isRuntimeStateRow(row: CatalogRow): row is SessionWithRuntimeState {
  return 'runtimeState' in row && 'associatedPr' in row;
}

/** The Cloud Agent metadata payload the SDK derives from a session's runtime state row. */
function toCloudSessionMetadata(
  sessionResult: SessionWithRuntimeState,
  cloudAgentSessionId: CloudAgentSessionId
): CloudSessionMetadata {
  const rs = sessionResult.runtimeState;
  const organizationId = parseOrganizationScope(sessionResult.organization_id);
  return {
    sessionId: cloudAgentSessionId,
    kiloSessionId: sessionResult.session_id,
    ...(organizationId === undefined ? {} : { orgId: organizationId }),
    title: sessionResult.title,
    ...(rs?.githubRepo === undefined ? {} : { githubRepo: rs.githubRepo }),
    ...(sessionResult.git_url === null ? {} : { gitUrl: sessionResult.git_url }),
    ...(sessionResult.git_branch === null ? {} : { branchName: sessionResult.git_branch }),
    ...(rs?.upstreamBranch === undefined ? {} : { upstreamBranch: rs.upstreamBranch }),
    worktreeId: sessionResult.cloud_agent_worktree_id,
    ...(rs?.environmentId === undefined ? {} : { environmentId: rs.environmentId }),
    ...(rs?.mode === undefined ? {} : { mode: rs.mode }),
    ...(rs?.model === undefined ? {} : { model: rs.model }),
    ...(rs?.variant === undefined ? {} : { variant: rs.variant }),
    ...(rs?.preparedAt === undefined ? {} : { preparedAt: rs.preparedAt }),
    ...(rs?.initiatedAt === undefined ? {} : { initiatedAt: rs.initiatedAt }),
    ...(rs?.routeReady === undefined ? {} : { routeReady: rs.routeReady }),
    ...(rs?.hostedStorageLimit === true ? { hostedStorageLimit: true } : {}),
    ...(rs?.prompt === undefined ? {} : { prompt: rs.prompt }),
    ...(rs?.initialMessageId === undefined ? {} : { initialMessageId: rs.initialMessageId }),
    associatedPr: sessionResult.associatedPr ?? rs?.associatedPr ?? null,
    totalCostMicrodollars: rs?.totalCostMicrodollars ?? sessionResult.total_cost_microdollars,
    createdOnPlatform: rs?.createdOnPlatform ?? sessionResult.created_on_platform,
    profileId: sessionResult.profile_id ?? rs?.profileId ?? null,
    ...(rs?.runtimeAgents === undefined ? {} : { runtimeAgents: rs.runtimeAgents }),
  };
}

function toFetchedSessionData(
  kiloSessionId: KiloSessionId,
  sessionResult: SessionWithRuntimeState
): FetchedSessionData {
  const cloudAgentSessionId = parseCloudAgentSessionId(sessionResult.cloud_agent_session_id);
  const rs = sessionResult.runtimeState;
  return {
    kiloSessionId,
    cloudAgentSessionId,
    title: sessionResult.title,
    organizationId: parseOrganizationScope(sessionResult.organization_id) ?? null,
    profileId: sessionResult.profile_id ?? rs?.profileId ?? null,
    gitUrl: sessionResult.git_url,
    gitBranch: rs?.upstreamBranch ?? sessionResult.git_branch,
    mode: rs?.mode ?? null,
    model: rs?.model ?? null,
    variant: rs?.variant ?? null,
    repository: rs?.githubRepo ?? null,
    isInitiated: Boolean(rs?.initiatedAt),
    isPreparingAsync: Boolean(rs && !rs.preparedAt),
    prompt: rs?.prompt ?? null,
    initialMessageId: rs?.initialMessageId ?? null,
    associatedPr: sessionResult.associatedPr ?? rs?.associatedPr ?? null,
    runtimeAgents: rs?.runtimeAgents,
    totalCostMicrodollars: rs?.totalCostMicrodollars ?? sessionResult.total_cost_microdollars,
    createdOnPlatform: rs?.createdOnPlatform ?? sessionResult.created_on_platform,
  };
}

const SESSION_METADATA_TTL_MS = 30_000;

/** Flat 1s cadence — same budget as the session-detail route's spawned retry. */
const FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS = 1000;

/**
 * tRPC error code from a thrown client error. Walks the same shapes the
 * session-detail route and blocking-card classifier use.
 */
export function readFetchSessionErrorCode(error: unknown): string | undefined {
  return readTrpcErrorField(error, 'code');
}

/**
 * True when the failure is the client control-plane deadline firing — the
 * request never got an answer, so the open is stalled rather than failed.
 * tRPC wraps the thrown reason in a `TRPCClientError` whose `cause` chain
 * carries it, so the walk is bounded against malformed chains.
 */
export function isStalledTransportError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth += 1) {
    if (current instanceof RequestDeadlineError) {
      return true;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return false;
}

/**
 * tRPC codes transient enough to keep the same cloud-prepare `operationKey`
 * across a retry. Any other typed code is a terminal rejection and rotates it.
 */
const CLOUD_PREPARE_TRANSIENT_CODES = new Set([
  'INTERNAL_SERVER_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
]);

/** Stable message the ledger returns on a same-key in-flight duplicate (plan P1-A-08b). */
const CLOUD_PREPARE_IN_PROGRESS_MESSAGE = CREATION_IN_PROGRESS_MESSAGE;

/**
 * True when a `prepareSession` failure may be retried with the SAME
 * `operationKey`: `creation_in_progress`, a transient 5xx, or a codeless
 * transport failure (the ledger reconciles the ambiguous prior attempt).
 */
export function isCloudPrepareRetryableError(error: unknown): boolean {
  const code = readFetchSessionErrorCode(error);
  if (code === undefined) {
    return true;
  }
  if (code === 'CONFLICT') {
    return error instanceof Error && error.message === CLOUD_PREPARE_IN_PROGRESS_MESSAGE;
  }
  return CLOUD_PREPARE_TRANSIENT_CODES.has(code);
}

const CANCEL_QUEUED_UPGRADE_REQUIRED_CODE = 'CLI_UPGRADE_REQUIRED';

export function isCancelQueuedUpgradeRequired(error: unknown): boolean {
  return readFetchSessionErrorCode(error) === CANCEL_QUEUED_UPGRADE_REQUIRED_CODE;
}

/* eslint-disable @typescript-eslint/promise-function-async, require-await -- thin tRPC passthrough */
async function defaultFetchSessionQuery(
  sessionId: KiloSessionId
): Promise<SessionWithRuntimeState> {
  return trpcClient.cliSessionsV2.getWithRuntimeState.query({
    session_id: sessionId,
  });
}
/* eslint-enable @typescript-eslint/promise-function-async, require-await */

async function defaultFetchSessionSleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(() => {
      resolve();
    }, ms);
  });
}

/**
 * Query `cliSessionsV2.getWithRuntimeState` with a NOT_FOUND retry so a
 * just-spawned or just-`/new`ed session can open on org routes (where the
 * route-level `cliSessionsV2.get` query is disabled). Personal routes get
 * the same budget harmlessly. Non-NOT_FOUND errors fail immediately.
 *
 * `query` and `sleep` are injectable for unit tests.
 */
export async function fetchSessionWithNotFoundRetry(
  kiloSessionId: KiloSessionId,
  options?: {
    query?: (sessionId: KiloSessionId) => Promise<SessionWithRuntimeState>;
    sleep?: (ms: number) => Promise<void>;
    maxAttempts?: number;
    delayMs?: number;
  }
): Promise<SessionWithRuntimeState> {
  const query = options?.query ?? defaultFetchSessionQuery;
  const sleep = options?.sleep ?? defaultFetchSessionSleep;
  const maxAttempts = options?.maxAttempts ?? SPAWNED_NOT_FOUND_MAX_ATTEMPTS;
  const delayMs = options?.delayMs ?? FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS;

  let attempt = 0;
  for (;;) {
    try {
      // Sequential backoff — each attempt waits for the previous failure.
      // eslint-disable-next-line no-await-in-loop -- NOT_FOUND retry cadence
      return await query(kiloSessionId);
    } catch (error) {
      if (readFetchSessionErrorCode(error) !== 'NOT_FOUND' || attempt >= maxAttempts) {
        throw error;
      }
      attempt += 1;
      // eslint-disable-next-line no-await-in-loop -- flat 1s delay between retries
      await sleep(delayMs);
    }
  }
}

/**
 * Wait `ms`, or return early when `signal` aborts. Answers whether the abort
 * cut the wait short: a cancelled read must not hold its caller open for the
 * rest of a fixed delay, and the caller then skips the work that delay was for.
 */
async function delayOrAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return true;
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  function settle(aborted: boolean): void {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    resolve(aborted);
  }
  function onAbort(): void {
    settle(true);
  }
  const timer = setTimeout(() => {
    settle(false);
  }, ms);
  // No await between the check above and this listener, so an abort cannot be
  // missed in between.
  signal.addEventListener('abort', onAbort, { once: true });
  const cancelled = await promise;
  return cancelled;
}

/**
 * The first page of a session just cloned onto a remote CLI, re-read while it
 * is empty. The CLI answers `create_session` once the clone is in its own
 * database; the transcript reaches session ingest only after the share
 * bootstrap and the debounced full sync that follow. A read in between finds
 * the session row with no history, and the transport reads the first page only
 * once, so that empty page would stay on screen until the session is reopened.
 * A clone always has messages, so an empty page here is never the final state.
 *
 * `signal` is the manager's read scope. When it aborts — the route left, the
 * owner changed, the session was cleared — the wait stops spending its budget:
 * the loop returns the page it already has, because a caller that moved on
 * would only discard a fresher one, and every remaining delay and request is
 * work nobody asked for.
 */
async function fetchClonedSessionFirstPage(
  kiloSessionId: KiloSessionId,
  signal: AbortSignal
): Promise<SessionSnapshotPageOutcome> {
  let page = await fetchMobileSessionSnapshotPage(kiloSessionId, {});
  for (
    let attempt = 0;
    attempt < SPAWNED_NOT_FOUND_MAX_ATTEMPTS &&
    !signal.aborted &&
    page.kind === 'success' &&
    page.messages.length === 0;
    attempt += 1
  ) {
    // eslint-disable-next-line no-await-in-loop -- flat 1s delay between re-reads
    if (await delayOrAbort(FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS, signal)) {
      // The delay was cut short: re-reading now would answer a caller that is
      // already gone.
      break;
    }
    // eslint-disable-next-line no-await-in-loop -- each re-read waits for the previous one
    page = await fetchMobileSessionSnapshotPage(kiloSessionId, {});
  }
  return page;
}

/**
 * The parent session id for a page payload too old to carry it. A current
 * server always projects it (a root session answers `null`), so this read only
 * runs against a server that predates the field; a cancelled scope skips it too.
 */
async function readFallbackParentSessionID(
  kiloSessionId: KiloSessionId,
  signal: AbortSignal
): Promise<string | undefined> {
  if (signal.aborted) {
    return undefined;
  }
  const session = await trpcClient.cliSessionsV2.get.query({ session_id: kiloSessionId });
  return session.parent_session_id ?? undefined;
}

export type InitialCatalogSession = {
  sessionId: KiloSessionId;
  row: CatalogRow;
  updatedAt: number;
};

export type MobileAgentSessionManager = SessionManager & {
  /**
   * Seed route metadata that arrived after the manager mounted. Ignored once
   * the manager has already consumed metadata for its own open.
   */
  seedCatalogSession: (seed: InitialCatalogSession) => void;
};

type CreateMobileAgentSessionManagerOptions = {
  store: JotaiStore;
  userWebConnection: UserWebConnection;
  organizationId?: string;
  /**
   * Route-level metadata already fetched for this session. Seeding the
   * single-entry catalog cache lets a cold open resolve without a second
   * serial `cliSessionsV2.get`, while the entry stays bounded by the row's
   * original TTL deadline.
   */
  initialCatalogSession?: InitialCatalogSession;
  /**
   * The authenticated owner the resolved-delivery-failure memory is scoped to.
   * The manager's own persisted transcript cache is gone, so this scope is only
   * read by that memory; an absent owner skips it rather than writing to a
   * shared anonymous scope.
   */
  userId?: string;
  /** A session just cloned onto a remote CLI: its first page waits for the synced transcript. */
  clonedSessionId?: KiloSessionId;
};

const skipBatchOptions = { context: { skipBatch: true } };

export function createMobileAgentSessionManager({
  store,
  userWebConnection,
  organizationId: initialOrganizationId,
  userId,
  clonedSessionId,
  initialCatalogSession,
}: Readonly<CreateMobileAgentSessionManagerOptions>): MobileAgentSessionManager {
  // Cleared by the first successful read, so reconnect replays never wait.
  let awaitingClonedHistory = clonedSessionId ?? null;
  // The route resolves the session's organization from its metadata read, but
  // that read can be paused (offline) or stalled when the route mounts the
  // session on its persisted transcript, so the scope handed in may still be
  // absent. `fetchSession` learns the same organization a beat later; every
  // request closure below reads this binding at call time, so a scope resolved
  // after mount applies without recreating the manager — and without the route
  // re-keying the provider, which would remount the transcript and drop the
  // composer draft under it. The route hands in a param it does not own, so the
  // scope is validated here too: every org-scoped request below validates it as
  // a UUID, and an invalid value would fail them all with a permanent
  // `BAD_REQUEST` that no retry can fix.
  let organizationId = parseOrganizationScope(initialOrganizationId);
  // The manager's read scope: aborted by `destroy`, so a cloned-session first
  // page that is still waiting between re-reads stops instead of spending its
  // remaining delay and request budget for a caller that has already moved on,
  // and late metadata settlements cannot repopulate caches after teardown.
  const readScope = new AbortController();
  // Last successful `fetchSession` metadata, memoized so `resolveSession` can
  // read `cloud_agent_session_id` without a duplicate serial
  // `cliSessionsV2.get`. It is only consulted when the id matches and is
  // consumed by that resolve; any other resolve keeps the defensive query.
  let fetchedMetadata: {
    sessionId: KiloSessionId;
    cloudAgentSessionId: CloudAgentSessionId | null;
    expiresAt: number;
  } | null = null;
  // The catalog row `resolveSession` just read, so the following `fetchSession`
  // for the same cold open can build its metadata without a second serial
  // `getWithRuntimeState` query. Bounded to one entry, TTL-expiring, consumed
  // once by `fetchSession`.
  let catalogCache: {
    sessionId: KiloSessionId;
    row: CatalogRow;
    expiresAt: number;
  } | null = null;
  // Set once the manager has consumed metadata for this open (via a seed,
  // its own catalog read, or a fetch), so a late route seed cannot replace it.
  let catalogSeedConsumed = false;
  const applyCatalogSeed = (seed: InitialCatalogSession): void => {
    const now = Date.now();
    const { sessionId, row, updatedAt } = seed;
    // The route may hand back a cached row from a previous mount or another
    // session; only a fresh, matching row seeds the cache, and its deadline is
    // capped at the original observation time so it can never slide forward.
    if (row.session_id !== sessionId || updatedAt <= 0) {
      return;
    }
    const expiresAt = Math.min(updatedAt, now) + SESSION_METADATA_TTL_MS;
    if (expiresAt <= now) {
      return;
    }
    catalogCache = { sessionId, row, expiresAt };
  };
  if (initialCatalogSession) {
    applyCatalogSeed(initialCatalogSession);
  }
  // Catalog evidence that a session has no cloud-agent id, retained so the
  // read-only upgrade watcher's repeated `resolveSession` calls do not
  // re-query `cliSessionsV2.get` or surface a transient catalog failure.
  // Bounded to one entry and TTL-expiring, and still consults
  // `activeSessions.list` on each resolve so a live upgrade is not missed.
  // The row feeds a following `fetchSession` fast path after a cached resolve.
  let resolvedReadOnly: {
    sessionId: KiloSessionId;
    row: CatalogRow | null;
    expiresAt: number;
  } | null = null;
  // In-flight `cliSessionsV2.get` queries per session id, so concurrent
  // resolution/loading share one request. Rejected queries are never cached.
  const inFlightCatalog = new Map<KiloSessionId, Promise<CatalogSession>>();
  const readCatalogSession = (sessionId: KiloSessionId): Promise<CatalogSession> => {
    catalogSeedConsumed = true;
    const pending = inFlightCatalog.get(sessionId);
    if (pending) {
      return pending;
    }
    const query = trpcClient.cliSessionsV2.get.query({ session_id: sessionId });
    inFlightCatalog.set(sessionId, query);
    const clear = () => {
      if (inFlightCatalog.get(sessionId) === query) {
        inFlightCatalog.delete(sessionId);
      }
    };
    const trackCatalogQuery = async () => {
      try {
        const row = await query;
        clear();
        if (!readScope.signal.aborted) {
          catalogCache = {
            sessionId,
            row,
            expiresAt: Date.now() + SESSION_METADATA_TTL_MS,
          };
        }
      } catch {
        clear();
      }
    };
    void trackCatalogQuery();
    return query;
  };
  const takeCatalogEntry = (
    sessionId: KiloSessionId
  ): { row: CatalogRow; expiresAt: number } | null => {
    if (catalogCache?.sessionId !== sessionId) {
      return null;
    }
    const entry = catalogCache;
    catalogCache = null;
    catalogSeedConsumed = true;
    return entry.expiresAt > Date.now() ? entry : null;
  };
  const peekCatalogEntry = (
    sessionId: KiloSessionId
  ): { row: CatalogRow; expiresAt: number } | null => {
    if (catalogCache?.sessionId !== sessionId) {
      return null;
    }
    if (catalogCache.expiresAt <= Date.now()) {
      catalogCache = null;
      return null;
    }
    return catalogCache;
  };
  // A `workspace_` session resolves to Cloud Agent, so the SDK takes the
  // Cloud Agent metadata path instead of `fetchSession`. Serve that metadata
  // from an unexpired route seed that already carries its runtime state, so
  // the combined read does not serialize a second `cloudAgentNext.getSession`.
  const takeSeededCloudSessionMetadata = (
    cloudAgentSessionId: CloudAgentSessionId
  ): CloudSessionMetadata | null => {
    const entry = catalogCache;
    if (entry === null) {
      return null;
    }
    if (entry.expiresAt <= Date.now()) {
      catalogCache = null;
      return null;
    }
    if (!isRuntimeStateRow(entry.row) || entry.row.runtimeState === null) {
      return null;
    }
    if (parseCloudAgentSessionId(entry.row.cloud_agent_session_id) !== cloudAgentSessionId) {
      return null;
    }
    catalogCache = null;
    catalogSeedConsumed = true;
    return toCloudSessionMetadata(entry.row, cloudAgentSessionId);
  };
  const rememberResolvedReadOnly = (
    sessionId: KiloSessionId,
    row: CatalogRow | null,
    deadline?: number
  ): void => {
    if (readScope.signal.aborted) {
      return;
    }
    // Keep an unexpired entry's original deadline so the fetch fast path
    // feeding a cached row back cannot slide the TTL forward on every reopen.
    const existing = resolvedReadOnly;
    const now = Date.now();
    const existingDeadline =
      existing?.sessionId === sessionId && existing.expiresAt > now ? existing.expiresAt : null;
    let expiresAt = now + SESSION_METADATA_TTL_MS;
    if (deadline !== undefined) {
      expiresAt = existingDeadline === null ? deadline : Math.min(deadline, existingDeadline);
    } else if (existingDeadline !== null) {
      expiresAt = existingDeadline;
    }
    resolvedReadOnly = { sessionId, row, expiresAt };
  };
  const clearResolvedReadOnly = (sessionId: KiloSessionId): void => {
    if (resolvedReadOnly?.sessionId === sessionId) {
      resolvedReadOnly = null;
    }
  };
  const rememberFetchedMetadata = (
    sessionId: KiloSessionId,
    cloudAgentSessionId: CloudAgentSessionId | null
  ): void => {
    if (!readScope.signal.aborted) {
      fetchedMetadata = {
        sessionId,
        cloudAgentSessionId,
        expiresAt: Date.now() + SESSION_METADATA_TTL_MS,
      };
      if (cloudAgentSessionId === null) {
        rememberResolvedReadOnly(sessionId, null);
      } else {
        clearResolvedReadOnly(sessionId);
      }
    }
  };
  const isReusableCatalogRow = (row: CatalogSession): boolean => {
    const record = row as Record<string, unknown>;
    const cloudAgentSessionId = parseCloudAgentSessionId(record.cloud_agent_session_id);
    if (cloudAgentSessionId?.startsWith('workspace_')) {
      return false;
    }
    if (record.cloud_agent_worktree_id !== null && record.cloud_agent_worktree_id !== undefined) {
      return false;
    }
    if (record.pr_url != null && record.pr_link_verified_at != null) {
      return false;
    }
    return (
      record.session_id !== undefined &&
      record.title !== undefined &&
      record.cloud_agent_session_id !== undefined &&
      record.cloud_agent_worktree_id !== undefined &&
      record.profile_id !== undefined &&
      record.organization_id !== undefined &&
      record.git_url !== undefined &&
      record.git_branch !== undefined &&
      record.created_on_platform !== undefined &&
      record.total_cost_microdollars !== undefined &&
      record.pr_url !== undefined &&
      record.pr_link_verified_at !== undefined
    );
  };
  // The auth epoch this manager was created under. A resolved-delivery-failure
  // write captured before a sign-out/sign-in must not land in the previous
  // account's scope, so the write path re-checks this epoch. An empty owner
  // skips the memory entirely.
  const resolvedDeliveryOwner = { userId: userId ?? '', authEpoch: currentAuthEpoch() };
  const manager = createSessionManager({
    store,
    websocketBaseUrl: CLOUD_AGENT_WS_URL,
    websocketHeaders: { Origin: WEB_BASE_URL },
    lifecycleHooks: createNativeUserWebConnectionLifecycleHooks(),
    userWebConnection,
    // Durable memory of retried delivery failures, so the DO's stored-event
    // replay on the next open cannot restore a footer the retry cleared.
    // eslint-disable-next-line @typescript-eslint/promise-function-async -- passthrough returns the promise directly
    readResolvedDeliveryFailures: (id: KiloSessionId) =>
      readResolvedDeliveryFailures(resolvedDeliveryOwner.userId, id),
    persistResolvedDeliveryFailure: (id: KiloSessionId, messageId: string) => {
      void persistResolvedDeliveryFailure(resolvedDeliveryOwner, id, messageId);
    },
    // Durable memory of sends whose outcome the transport could not confirm:
    // the route that sent one may be gone before the server's record arrives,
    // and the draft the composer restored survives that teardown.
    // eslint-disable-next-line @typescript-eslint/promise-function-async -- passthrough returns the promise directly
    readPendingSendConfirmations: (id: KiloSessionId) =>
      readPendingSendConfirmations(resolvedDeliveryOwner.userId, id),
    persistPendingSendConfirmation: (id: KiloSessionId, messageId: string, text: string) => {
      void persistPendingSendConfirmation({
        owner: resolvedDeliveryOwner,
        sessionId: id,
        messageId,
        text,
      });
    },
    clearPendingSendConfirmation: (id: KiloSessionId, messageId: string) => {
      void clearPendingSendConfirmation({
        owner: resolvedDeliveryOwner,
        sessionId: id,
        messageId,
      });
    },
    // A tRPC call whose client control-plane deadline expired never got an
    // answer: the open is stalled, not failed. The manager keeps the skeleton
    // (then the slow-load state with Retry) instead of a premature error
    // screen. Unwrapped from the TRPCClientError tRPC layers over it.
    // The composer materializes presigned GET parts and sends them as
    // `attachmentParts`, so the `supportsAttachments` gate may report a remote
    // session supported before its CLI advertises the capability. Consumers
    // that know only the cloud-only `attachments` field (web) omit this and
    // keep remote sessions unsupported.
    supportsRemoteAttachmentParts: true,
    isStalledTransportError,
    onToolAttachment: (partId, attachment) => {
      cacheToolAttachment(partId, attachment);
    },
    onFilePart: (partId, file) => {
      cacheFilePart(partId, file);
    },
    resolveSession: async (kiloSessionId: KiloSessionId): Promise<ResolvedSession> => {
      catalogSeedConsumed = true;
      // `fetchSession` already read this row through `getWithRuntimeState`, so
      // reuse its cloud-agent id instead of a duplicate serial
      // `cliSessionsV2.get`. Any other resolve (no matching memo) keeps the
      // query: read-only is only ever returned once we have successful
      // evidence the session isn't cloud-agent or remote, and a failed query
      // here must propagate so it lands in the retryable error state instead
      // of being silently misclassified as read-only.
      const memo = fetchedMetadata;
      let cloudAgentSessionId: CloudAgentSessionId | null = null;
      let fromMemo = false;
      if (memo?.sessionId === kiloSessionId) {
        fetchedMetadata = null;
        if (memo.expiresAt > Date.now()) {
          cloudAgentSessionId = memo.cloudAgentSessionId;
          fromMemo = true;
          if (cloudAgentSessionId === null) {
            rememberResolvedReadOnly(kiloSessionId, null);
          } else {
            clearResolvedReadOnly(kiloSessionId);
          }
        }
      }
      if (!fromMemo) {
        const cachedReadOnly = resolvedReadOnly;
        if (cachedReadOnly?.sessionId === kiloSessionId && cachedReadOnly.expiresAt > Date.now()) {
          cloudAgentSessionId = null;
          if (cachedReadOnly.row !== null) {
            organizationId ??= parseOrganizationScope(cachedReadOnly.row.organization_id);
            // Keep the following fetchSession on the catalog fast path instead
            // of falling back to the runtime query.
            catalogCache = {
              sessionId: kiloSessionId,
              row: cachedReadOnly.row,
              expiresAt: cachedReadOnly.expiresAt,
            };
          }
        } else {
          const catalogEntry = peekCatalogEntry(kiloSessionId);
          const session = catalogEntry?.row ?? (await readCatalogSession(kiloSessionId));
          organizationId ??= parseOrganizationScope(session.organization_id);
          cloudAgentSessionId = parseCloudAgentSessionId(session.cloud_agent_session_id);
          if (cloudAgentSessionId === null) {
            rememberResolvedReadOnly(kiloSessionId, session, catalogEntry?.expiresAt);
          } else {
            clearResolvedReadOnly(kiloSessionId);
          }
        }
      }
      if (cloudAgentSessionId) {
        return {
          type: 'cloud-agent',
          kiloSessionId,
          cloudAgentSessionId,
        };
      }
      const active = await trpcClient.activeSessions.list.query({ sessionId: kiloSessionId });
      const activeSession = active.sessions.find(s => s.id === kiloSessionId);
      if (!activeSession) {
        return { type: 'read-only', kiloSessionId };
      }
      // Surface the owning CLI's per-session capabilities so the initial
      // `supportsAttachments` gate reflects whatever the mobile adapter
      // observed at resolution time. Heartbeat upgrades / downgrades
      // arrive later via `onTransportCapabilitiesChange` from the
      // cli-live-transport; the seed here just covers the window before
      // the first heartbeat lands.
      return {
        type: 'remote',
        kiloSessionId,
        ...(activeSession.capabilities ? { capabilities: activeSession.capabilities } : {}),
      };
    },
    getTicket: async (
      sessionId: CloudAgentSessionId
    ): Promise<{ ticket: string; expiresAt: number }> => {
      const result = await withCloudAgentDiagnostics('getTicket', organizationId, async () => {
        const ticket = await fetchCloudAgentStreamTicket(sessionId, organizationId);
        return ticket;
      });
      return result;
    },
    fetchSnapshot: async (id: KiloSessionId) => {
      // Bounded fallback: the transports prefer `fetchSnapshotPage`, and this
      // legacy seam now reads the same newest page instead of exporting the
      // whole session (`getSessionMessages`), which timed out on long sessions.
      // The parent id rides that page payload, so the snapshot needs one read;
      // `readFallbackParentSessionID` is the read for a server older than it.
      const { outcome: page, parentSessionId } = await readMobileSessionSnapshotPage(id, {});
      if (page.kind !== 'success') {
        throw new SessionHistoryFailureError(SESSION_HISTORY_FAILURES[page.kind]);
      }
      // `null` from the payload means a root session: no fallback read then.
      const fallbackParentID =
        parentSessionId === undefined
          ? await readFallbackParentSessionID(id, readScope.signal)
          : undefined;
      // The paged read already projects the goal from the session metadata, so
      // the fixed goal section survives a snapshot replay.
      return {
        info: {
          id: page.info.id,
          parentID: parentSessionId ?? fallbackParentID,
          ...(page.info.model ? { model: page.info.model } : {}),
          ...(page.info.goal === undefined ? {} : { goal: page.info.goal }),
        },
        messages: page.messages,
      };
    },
    fetchSnapshotPage: async (id: KiloSessionId, options: { cursor?: string }) => {
      if (!options.cursor && id === awaitingClonedHistory) {
        const firstPage = await fetchClonedSessionFirstPage(id, readScope.signal);
        if (firstPage.kind === 'success') {
          awaitingClonedHistory = null;
        }
        return firstPage;
      }
      const outcome = await fetchMobileSessionSnapshotPage(id, options);
      return outcome;
    },
    fetchCloudSnapshotPage: async (sessionId, options) => {
      const page = organizationId
        ? await trpcClient.organizations.cloudAgentNext.getSessionMessagesPage.query({
            sessionId,
            ...options,
            organizationId,
          })
        : await trpcClient.cloudAgentNext.getSessionMessagesPage.query({ sessionId, ...options });
      return page;
    },
    fetchCloudSession: async sessionId => {
      // `resolveSession` reports `type: 'cloud-agent'` only for an id, so the
      // SDK never asks for the metadata of a session that has none. A call
      // without one is a contract violation, and sending it would be an input
      // the procedure rejects as invalid (`cloudAgentSessionId` is required):
      // the open would then spend its retries on a failure no retry can fix.
      // Refusing it here keeps such a request off the network.
      const cloudAgentSessionId = parseCloudAgentSessionId(sessionId);
      if (cloudAgentSessionId === null) {
        throw new Error('Cloud Agent session metadata requires a session id');
      }
      const seededMetadata = takeSeededCloudSessionMetadata(cloudAgentSessionId);
      if (seededMetadata !== null) {
        return seededMetadata;
      }
      const metadata = organizationId
        ? await trpcClient.organizations.cloudAgentNext.getSession.query({
            cloudAgentSessionId,
            organizationId,
          })
        : await trpcClient.cloudAgentNext.getSession.query({ cloudAgentSessionId });
      return metadata;
    },
    api: {
      send: async input => {
        await withCloudAgentDiagnostics('send', organizationId, async () => {
          const baseInput = {
            cloudAgentSessionId: input.sessionId as string,
            payload: input.payload,
            messageId: input.messageId,
            ...(input.attachments ? { attachments: input.attachments } : {}),
          };
          if (organizationId) {
            await trpcClient.organizations.cloudAgentNext.sendMessage.mutate(
              { ...baseInput, organizationId },
              skipBatchOptions
            );
            return;
          }
          await trpcClient.cloudAgentNext.sendMessage.mutate(baseInput, skipBatchOptions);
        });
      },
      /* eslint-disable @typescript-eslint/promise-function-async, require-await -- thin tRPC passthrough */
      cancelQueuedMessage: async input =>
        withCloudAgentDiagnostics('cancelQueuedMessage', organizationId, async () => {
          if (organizationId) {
            return trpcClient.organizations.cloudAgentNext.cancelQueuedMessage.mutate(
              { sessionId: input.sessionId, messageId: input.messageId, organizationId },
              skipBatchOptions
            );
          }
          return trpcClient.cloudAgentNext.cancelQueuedMessage.mutate(
            { sessionId: input.sessionId, messageId: input.messageId },
            skipBatchOptions
          );
        }),
      /* eslint-enable @typescript-eslint/promise-function-async, require-await */
      interrupt: async payload => {
        await withCloudAgentDiagnostics('interrupt', organizationId, async () => {
          if (organizationId) {
            await trpcClient.organizations.cloudAgentNext.interruptSession.mutate(
              { organizationId, sessionId: payload.sessionId },
              skipBatchOptions
            );
            return;
          }
          await trpcClient.cloudAgentNext.interruptSession.mutate(
            { sessionId: payload.sessionId },
            skipBatchOptions
          );
        });
      },
      answer: async payload => {
        await withCloudAgentDiagnostics('answer', organizationId, async () => {
          const input = {
            sessionId: payload.sessionId,
            questionId: payload.requestId,
            answers: payload.answers,
          };
          const answered = organizationId
            ? await trpcClient.organizations.cloudAgentNext.answerQuestion.mutate(
                { ...input, organizationId },
                skipBatchOptions
              )
            : await trpcClient.cloudAgentNext.answerQuestion.mutate(input, skipBatchOptions);
          assertInteractionPending(answered);
        });
      },
      reject: async payload => {
        await withCloudAgentDiagnostics('reject', organizationId, async () => {
          const input = {
            sessionId: payload.sessionId,
            questionId: payload.requestId,
          };
          const rejected = organizationId
            ? await trpcClient.organizations.cloudAgentNext.rejectQuestion.mutate(
                { ...input, organizationId },
                skipBatchOptions
              )
            : await trpcClient.cloudAgentNext.rejectQuestion.mutate(input, skipBatchOptions);
          assertInteractionPending(rejected);
        });
      },
      respondToPermission: async payload => {
        await withCloudAgentDiagnostics('permission', organizationId, async () => {
          // The one answer path: the activity action runs the same body
          // (`runGlanceableApprove` -> `answerSessionPermission`).
          const answered = await answerSessionPermission({
            cloudAgentSessionId: payload.sessionId,
            organizationId,
            requestId: payload.requestId,
            response: payload.response,
          });
          assertInteractionPending(answered);
        });
      },
    },
    prepare: async input => {
      const prepared = await withCloudAgentDiagnostics('prepare', organizationId, async () => {
        const castInput = {
          ...input,
          initialPayload: input.initialPayload
            ? normalizeTransportPayload(input.initialPayload)
            : undefined,
          mode: input.mode as AgentMode,
        };
        const result = organizationId
          ? await trpcClient.organizations.cloudAgentNext.prepareSession.mutate(
              { ...castInput, organizationId },
              skipBatchOptions
            )
          : await trpcClient.cloudAgentNext.prepareSession.mutate(castInput, skipBatchOptions);
        return {
          cloudAgentSessionId: result.cloudAgentSessionId as CloudAgentSessionId,
          kiloSessionId: result.kiloSessionId as KiloSessionId,
        };
      });
      return prepared;
    },
    initiate: async input => {
      await withCloudAgentDiagnostics('initiate', organizationId, async () => {
        if (organizationId) {
          await trpcClient.organizations.cloudAgentNext.initiateFromPreparedSession.mutate(
            { cloudAgentSessionId: input.cloudAgentSessionId, organizationId },
            skipBatchOptions
          );
          return;
        }
        await trpcClient.cloudAgentNext.initiateFromPreparedSession.mutate(
          { cloudAgentSessionId: input.cloudAgentSessionId },
          skipBatchOptions
        );
      });
    },
    // The SDK states a failed send itself: `send` calls this hook and then
    // sets an error status indicator (packages/cloud-agent-sdk/src/
    // session-manager.ts:2606-2623) that mobile renders translated above the
    // composer. That indicator is written for every failure except a
    // connection-level one while the agent is already disconnected, where the
    // preserved "Agent connection lost" line is the failure — so no failed send
    // is left without a surface. A toast here would restate the failure as raw
    // developer text (HTTP status plus the server message), so the hook stays
    // silent — the SDK's indicator is the single failed-send surface.
    // oxlint-disable-next-line no-empty-function -- the SDK's status indicator owns the failed-send surface
    onSendFailed: () => {},
    fetchSession: async (kiloSessionId: KiloSessionId): Promise<FetchedSessionData> => {
      catalogSeedConsumed = true;
      const catalogEntry = takeCatalogEntry(kiloSessionId);
      let catalogRow = catalogEntry?.row ?? null;
      let catalogDeadline = catalogEntry?.expiresAt;
      if (catalogRow === null) {
        const pending = inFlightCatalog.get(kiloSessionId);
        if (pending) {
          try {
            catalogRow = await pending;
          } catch {
            // Fall through to the retrying read so a transient startup miss
            // still gets its full NOT_FOUND budget.
            catalogRow = null;
          }
          // The in-flight settlement stored the row; fetching consumes it.
          if (catalogCache?.sessionId === kiloSessionId) {
            catalogDeadline = catalogCache.expiresAt;
            catalogCache = null;
          }
        }
      }
      if (catalogRow?.session_id === kiloSessionId) {
        if (isRuntimeStateRow(catalogRow)) {
          const cloudAgentSessionId = parseCloudAgentSessionId(catalogRow.cloud_agent_session_id);
          organizationId ??= parseOrganizationScope(catalogRow.organization_id);
          if (cloudAgentSessionId === null) {
            rememberResolvedReadOnly(kiloSessionId, catalogRow, catalogDeadline);
          } else {
            clearResolvedReadOnly(kiloSessionId);
          }
          return toFetchedSessionData(kiloSessionId, catalogRow);
        }
        if (isReusableCatalogRow(catalogRow)) {
          const cloudAgentSessionId = parseCloudAgentSessionId(catalogRow.cloud_agent_session_id);
          const organizationScope = parseOrganizationScope(catalogRow.organization_id);
          organizationId ??= organizationScope;
          if (cloudAgentSessionId === null) {
            rememberResolvedReadOnly(kiloSessionId, catalogRow, catalogDeadline);
          } else {
            clearResolvedReadOnly(kiloSessionId);
          }
          return {
            kiloSessionId,
            cloudAgentSessionId,
            title: catalogRow.title,
            organizationId: organizationScope ?? null,
            profileId: catalogRow.profile_id,
            gitUrl: catalogRow.git_url,
            gitBranch: catalogRow.git_branch,
            mode: null,
            model: null,
            variant: null,
            repository: null,
            isInitiated: false,
            isPreparingAsync: false,
            prompt: null,
            initialMessageId: null,
            associatedPr: null,
            totalCostMicrodollars: catalogRow.total_cost_microdollars,
            createdOnPlatform: catalogRow.created_on_platform,
          };
        }
      }
      const sessionResult = await fetchSessionWithNotFoundRetry(kiloSessionId);
      // The route mounted before its metadata read could settle (offline or
      // stalled): adopt the organization this read resolves so org-scoped
      // requests carry it. An explicit route scope always wins.
      organizationId ??= parseOrganizationScope(sessionResult.organization_id);
      const cloudAgentSessionId = parseCloudAgentSessionId(sessionResult.cloud_agent_session_id);
      // Memoize the metadata `resolveSession` needs so it never re-reads the row.
      rememberFetchedMetadata(kiloSessionId, cloudAgentSessionId);
      return toFetchedSessionData(kiloSessionId, sessionResult);
    },
  });
  // The provider destroys this manager when the route unmounts, the owner
  // changes, or the credentials are revoked; nothing is reading a page for it
  // afterwards, so the scope ends with the manager.
  return {
    ...manager,
    seedCatalogSession: (seed: InitialCatalogSession): void => {
      if (readScope.signal.aborted || catalogSeedConsumed) {
        return;
      }
      applyCatalogSeed(seed);
    },
    destroy: () => {
      readScope.abort();
      catalogCache = null;
      resolvedReadOnly = null;
      fetchedMetadata = null;
      inFlightCatalog.clear();
      manager.destroy();
    },
  };
}
