/* eslint-disable max-lines -- factory function assembles all SDK callbacks; splitting would scatter related transport logic across files */
import type { createTRPCClient } from '@trpc/client';
import { z } from 'zod';
import {
  buildStreamTicketRequestBody,
  CLOUD_AGENT_STREAM_TICKET_PATH,
  createBrowserLifecycleHooks,
  createSessionManager,
  parseStreamTicketResponse,
  readStreamTicketRefusalMessage,
} from '@kilocode/cloud-agent-sdk';
import type {
  CloudAgentSessionId,
  CreateSessionManagerConfig,
  FetchedSessionData,
  JotaiStore,
  KiloSessionId,
  KiloSdkMessageHistory,
  KiloSdkMessageHistoryPage,
  ResolvedSession,
  SessionManager,
  SessionSnapshotPage,
  SessionSnapshotPageOutcome,
  UserWebConnection,
} from '@kilocode/cloud-agent-sdk';
import type { MobileRouter, inferRouterOutputs } from '@kilocode/trpc/mobile';
import type { ExtensionUtsScope } from './uts-scopes';
import { EXTENSION_UTS_SCOPES } from './uts-scopes';
import { rememberToolImage } from './agent-tool-images';
import { getCloudAgentWsUrl } from './cloud-agent-config';

/** Flat 1s cadence — same budget as the session-detail route's spawned retry. */
const FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS = 1000;
/** Match the mobile `SPAWNED_NOT_FOUND_MAX_ATTEMPTS` for NOT_FOUND retry parity. */
const SPAWNED_NOT_FOUND_MAX_ATTEMPTS = 8;
/**
 * Initial and maximum delay for the snapshot history and liveness polling
 * loops. Delays double per attempt up to the cap so a long-running or idle
 * empty page issues far fewer repeated reads while initial recovery stays fast.
 */
const SNAPSHOT_RETRY_INITIAL_DELAY_MS = 1000;
const SNAPSHOT_RETRY_MAX_DELAY_MS = 8000;
/** Short freshness window for per-manager session and active-session caches. */
const SESSION_METADATA_CACHE_TTL_MS = 5000;
const SESSION_KIND_CACHE_TTL_MS = 5000;
const ACTIVE_SESSIONS_CACHE_TTL_MS = 5000;
const SESSION_METADATA_CACHE_MAX_ENTRIES = 100;
const SESSION_KIND_CACHE_MAX_ENTRIES = 100;
const ACTIVE_SESSIONS_CACHE_MAX_ENTRIES = 8;
/**
 * Safety cap for the running-session history retry. With the bounded
 * exponential backoff below this keeps the original roughly two-minute
 * recovery window while issuing far fewer repeated transcript reads. Keep it
 * a multiple of `ACTIVE_HISTORY_RECHECK_INTERVAL` so the final read still
 * rechecks liveness and runs the end-grace window instead of returning the
 * raw empty page.
 */
const ACTIVE_HISTORY_MAX_RETRIES = 15;
/** Re-verify the session is still running every N retry reads. */
const ACTIVE_HISTORY_RECHECK_INTERVAL = 5;
/**
 * Extra reads after the session stops running. The CLI batches session-ingest
 * until the turn completes, and the ingest can land a moment after the
 * busy→idle status change, so keep polling briefly before applying the empty
 * page.
 */
const ACTIVE_HISTORY_END_GRACE_READS = 5;
/**
 * Bound for the not-yet-listed liveness probe. A running session can miss
 * its own row in `activeSessions.list` while the row registers or while the
 * active-sessions read model refreshes. A one-shot miss would latch an empty
 * page for a session that is actually running, so the gate re-checks liveness
 * for this many reads before treating the session as inactive.
 */
const ACTIVE_HISTORY_LIVENESS_GRACE_READS = 3;

const skipBatchOptions = { context: { skipBatch: true } } as const;

type TrpcClient = ReturnType<typeof createTRPCClient<MobileRouter>>;

/** Shape of the paged `getSessionMessagesPage` query result. */
type SessionMessagesPageResult = Awaited<
  ReturnType<TrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>
>;
/** Shape of the `activeSessions.list` query result used for liveness rechecks. */
export type ExtensionActiveSessionsResult = Awaited<
  ReturnType<TrpcClient['activeSessions']['list']['query']>
>;
type ActiveSessionsResult = ExtensionActiveSessionsResult;

interface ActiveSessionsLiveness {
  readonly sessions: readonly { readonly id: string; readonly status: string }[];
}

function snapshotRetryDelayMs(attempt: number): number {
  return Math.min(SNAPSHOT_RETRY_INITIAL_DELAY_MS * 2 ** attempt, SNAPSHOT_RETRY_MAX_DELAY_MS);
}

interface CacheEntry<Value> {
  readonly expiresAt: number;
  readonly value: Value;
}

function evictCacheEntries<Value>(
  entries: Map<string, CacheEntry<Value>>,
  now: number,
  maxEntries: number
): void {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) {
      entries.delete(key);
    }
  }
  while (entries.size >= maxEntries) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    entries.delete(oldest);
  }
}

const stringSchema = z.string();

function isObject(value: unknown): value is Record<string, unknown> {
  return value instanceof Object;
}

function asString(value: unknown): string | undefined {
  const result = stringSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

/**
 * Walk tRPC error shapes for a code string.
 * Extension-owned copy; mirrors `readFetchSessionErrorCode` from the mobile
 * session-manager so the extension has no dependency on mobile internals.
 */
export function readFetchSessionErrorCode(error: unknown): string | undefined {
  if (!isObject(error)) {
    return undefined;
  }
  const { data } = error;
  if (isObject(data)) {
    const code = asString(data['code']);
    if (code !== undefined) {
      return code;
    }
  }
  const { shape } = error;
  if (isObject(shape)) {
    const shapeData = shape['data'];
    if (isObject(shapeData)) {
      const code = asString(shapeData['code']);
      if (code !== undefined) {
        return code;
      }
    }
  }
  return asString(error['code']);
}

type SessionWithRuntimeState =
  inferRouterOutputs<MobileRouter>['cliSessionsV2']['getWithRuntimeState'];

export async function fetchSessionWithNotFoundRetry(
  kiloSessionId: KiloSessionId,
  options: {
    query: (id: KiloSessionId) => Promise<SessionWithRuntimeState>;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<SessionWithRuntimeState> {
  const sleep = options.sleep ?? defaultFetchSessionSleep;
  let attempt = 0;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- intentional sequential retry loop
      return await options.query(kiloSessionId);
    } catch (error) {
      if (
        readFetchSessionErrorCode(error) !== 'NOT_FOUND' ||
        attempt >= SPAWNED_NOT_FOUND_MAX_ATTEMPTS
      ) {
        throw error;
      }
      attempt += 1;
      // eslint-disable-next-line no-await-in-loop -- intentional sequential retry delay
      await sleep(FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS);
    }
  }
}

async function defaultFetchSessionSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    // eslint-disable-next-line promise/avoid-new -- setTimeout wrapper is the simplest cross-runtime sleep
    await new Promise<void>(resolve => {
      setTimeout(resolve, ms);
    });
    return;
  }
  signal.throwIfAborted();
  // eslint-disable-next-line promise/avoid-new -- setTimeout wrapper is the simplest cross-runtime sleep
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      // eslint-disable-next-line typescript/prefer-promise-reject-errors -- propagate the AbortSignal's exact abort reason
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function hasWatermarkEventId(result: SessionMessagesPageResult): boolean {
  return result.watermarkEventId !== null && result.watermarkEventId !== undefined;
}

function isHistoryPage(history: KiloSdkMessageHistory): history is KiloSdkMessageHistoryPage {
  return 'messages' in history && Array.isArray(history.messages);
}

/**
 * True when the page carries no persisted SDK messages yet.
 *
 * Both a `null` history (the ingest DO has no session or message rows) and a
 * page with zero messages (a session row exists but no message has been
 * materialized) mean session-ingest persistence is still catching up while a
 * live CLI turn runs. Typed failure variants are not "empty" — they pass
 * through so the caller can surface retry semantics.
 */
function isPageWithoutPersistedMessages(history: KiloSdkMessageHistory | null): boolean {
  if (history === null) {
    return true;
  }
  return isHistoryPage(history) && history.messages.length === 0;
}

/**
 * Read the paged query's history in its server-validated shape. The tRPC
 * result carries typed failure variants alongside the page, so the shape is
 * narrowed at the transport boundary.
 */
function pageHistory(result: SessionMessagesPageResult): KiloSdkMessageHistory | null {
  // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- tRPC result shape is server-validated
  return result.history as KiloSdkMessageHistory | null;
}

/**
 * Keep reading a running session's history page until it carries persisted
 * messages, the session stops running, or the safety bound is reached.
 */
async function readActiveHistoryWithRetry(
  initialResult: SessionMessagesPageResult,
  {
    fetchActiveSessions,
    isSessionWorking,
    queryPage,
    signal,
  }: {
    queryPage: () => Promise<SessionMessagesPageResult>;
    fetchActiveSessions: (forceRefresh: boolean) => Promise<ActiveSessionsLiveness>;
    isSessionWorking: (active: ActiveSessionsLiveness) => boolean;
    signal?: AbortSignal | undefined;
  }
): Promise<SessionMessagesPageResult> {
  let result = initialResult;
  for (let attempt = 0; attempt < ACTIVE_HISTORY_MAX_RETRIES; attempt += 1) {
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- retry persistence after a backoff delay
    await defaultFetchSessionSleep(snapshotRetryDelayMs(attempt), signal);
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- retries must observe ordered history
    result = await queryPage();
    signal?.throwIfAborted();
    if (!isPageWithoutPersistedMessages(pageHistory(result)) || hasWatermarkEventId(result)) {
      return result;
    }
    if ((attempt + 1) % ACTIVE_HISTORY_RECHECK_INTERVAL === 0) {
      // eslint-disable-next-line no-await-in-loop -- ordered liveness recheck between retries
      const current = await fetchActiveSessions(true);
      signal?.throwIfAborted();
      if (!isSessionWorking(current)) {
        return readPageInEndGraceWindow(result, queryPage, signal);
      }
    }
  }
  return result;
}

/**
 * Extra reads after the session stops running. The CLI batches session-ingest
 * until the turn completes, and the ingest can land a moment after the
 * busy→idle status change, so keep polling briefly before applying the empty
 * page.
 */
async function readPageInEndGraceWindow(
  initialResult: SessionMessagesPageResult,
  queryPage: () => Promise<SessionMessagesPageResult>,
  signal?: AbortSignal
): Promise<SessionMessagesPageResult> {
  let result = initialResult;
  for (let grace = 0; grace < ACTIVE_HISTORY_END_GRACE_READS; grace += 1) {
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- bounded grace reads after turn end
    await defaultFetchSessionSleep(SNAPSHOT_RETRY_INITIAL_DELAY_MS, signal);
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- bounded grace reads after turn end
    result = await queryPage();
    signal?.throwIfAborted();
    if (!isPageWithoutPersistedMessages(pageHistory(result)) || hasWatermarkEventId(result)) {
      break;
    }
  }
  return result;
}

/**
 * Re-read liveness briefly when the initial page is empty and the session is
 * not confirmed working.
 *
 * A reopened running session can be listed idle or miss its active row while
 * the active-sessions read model refreshes or while the CLI batches
 * session-ingest until the turn completes. A one-shot idle or missing read
 * would latch an empty transcript that later persistence can never fill. This
 * bounded probe re-checks `activeSessions.list` for a fixed number of reads:
 * the session becomes busy → run the full active-history retry; the session
 * stays stably idle (or stays absent) for the whole window → resolve the empty
 * page. A rejected liveness read leaves the working state unknown, so the
 * empty page resolves without the probe. It re-reads liveness only; the
 * history page is not re-read here, so an inactive session still resolves its
 * empty page without a page retry.
 */
async function readActiveHistoryWithLivenessGrace(
  initialResult: SessionMessagesPageResult,
  {
    fetchActiveSessions,
    isSessionWorking,
    queryPage,
    signal,
  }: {
    fetchActiveSessions: (forceRefresh: boolean) => Promise<ActiveSessionsLiveness>;
    isSessionWorking: (active: ActiveSessionsLiveness) => boolean;
    queryPage: () => Promise<SessionMessagesPageResult>;
    signal?: AbortSignal | undefined;
  }
): Promise<SessionMessagesPageResult> {
  for (let attempt = 0; attempt < ACTIVE_HISTORY_LIVENESS_GRACE_READS; attempt += 1) {
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- bounded liveness re-reads before latching empty
    await defaultFetchSessionSleep(snapshotRetryDelayMs(attempt), signal);
    signal?.throwIfAborted();
    /*
     * A rejected grace liveness read leaves the session's working state
     * unknown. Resolve the original empty page without the probe, matching
     * the rejected initial probe behavior, instead of letting the probe
     * rejection block the transcript.
     */
    // eslint-disable-next-line no-await-in-loop -- bounded liveness re-reads before latching empty
    const current = await fetchActiveSessions(true).catch((error: unknown) => {
      if (signal?.aborted === true) {
        throw error;
      }
      return null;
    });
    signal?.throwIfAborted();
    if (current === null) {
      return initialResult;
    }
    if (isSessionWorking(current)) {
      return readActiveHistoryWithRetry(initialResult, {
        fetchActiveSessions,
        isSessionWorking,
        queryPage,
        signal,
      });
    }
  }
  return initialResult;
}

/**
 * Pin a replayed page to the active kilo session.
 *
 * The manager renders the root transcript only for messages whose
 * `sessionID` equals the adopted root session id, which `onSessionCreated`
 * seeds from the page's `info.id`. The session-ingest worker can persist
 * messages under a session id that differs from the one the extension opened
 * (the session-scoped page fetch is authoritative for the viewer), so without
 * this normalization every replayed message is filtered out and the reopened
 * live transcript renders empty. Rewriting the page id and each message and
 * part session id to the requested `kiloSessionId` keeps live and replayed
 * messages in the same root transcript while leaving the pagination cursor
 * and older-message behavior untouched.
 */
function pinPageToSession(
  page: SessionSnapshotPage & { kind: 'success' },
  kiloSessionId: KiloSessionId
): SessionSnapshotPage & { kind: 'success' } {
  return {
    ...page,
    info: { ...page.info, id: kiloSessionId },
    messages: page.messages.map(message => ({
      info: { ...message.info, sessionID: kiloSessionId },
      parts: message.parts.map(part => ({ ...part, sessionID: kiloSessionId })),
    })),
  };
}

/**
 * Adapt `cliSessionsV2.getSessionMessagesPage` result to the SDK's
 * `SessionSnapshotPageOutcome` union. Extension-owned; mirrors the mobile
 * `fetchMobileSessionSnapshotPage` adapter and pins the replayed page to the
 * requested `kiloSessionId` so the manager's root transcript filter keeps the
 * loaded history on screen.
 *
 * A running CLI session can read empty for a long stretch: the CLI batches
 * session-ingest until the turn completes, so the persisted page lags the
 * live turn. A confirmed-running session resolves that empty page
 * immediately only when the page carries a usable event-log watermark: the
 * transport seeds `fromId=0` and replays every stored event from the start,
 * so the snapshot (and the session switch) is not held for up to
 * `ACTIVE_HISTORY_MAX_RETRIES` seconds while the page stays empty for the
 * whole turn. Without a watermark there is no transport replay path, so the
 * bounded history recovery keeps reading until the page carries the persisted
 * messages or the session stops running. The liveness-grace recovery still
 * runs for a session that is not yet confirmed working and turns busy within
 * the liveness window, where persistence typically catches up quickly.
 *
 * Both page outcomes forward the tRPC result's `watermarkEventId` (when the
 * server returned one) so the transport seeds its first WebSocket connect
 * with `fromId=0` and the ingest DO replays every stored event. That replay
 * renders the persisted transcript for a reopened running session whose page
 * resolved empty.
 */
async function fetchExtensionSessionSnapshotPage(
  trpcClient: TrpcClient,
  kiloSessionId: KiloSessionId,
  options: {
    cursor?: string;
    organizationId: string | null;
    signal?: AbortSignal | undefined;
    /**
     * Read the organization's active-session roster. `forceRefresh` bypasses
     * the short-TTL cache for liveness rechecks inside the retry loops.
     */
    fetchActiveSessions: (
      forceRefresh: boolean,
      signal?: AbortSignal
    ) => Promise<ActiveSessionsLiveness>;
    /** True when resolve/fetch already classified the session as Cloud Agent. */
    isKnownCloudAgentSession: boolean;
  }
): Promise<SessionSnapshotPageOutcome | null> {
  const { signal } = options;
  signal?.throwIfAborted();
  const queryPage = (): Promise<SessionMessagesPageResult> => {
    const input = {
      session_id: kiloSessionId,
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    };
    return signal === undefined
      ? trpcClient.cliSessionsV2.getSessionMessagesPage.query(input)
      : trpcClient.cliSessionsV2.getSessionMessagesPage.query(input, { signal });
  };
  const fetchActiveSessions = (
    forceRefresh: boolean,
    activeSignal?: AbortSignal
  ): Promise<ActiveSessionsLiveness> => {
    if (!options.isKnownCloudAgentSession) {
      return options.fetchActiveSessions(forceRefresh, activeSignal ?? signal);
    }
    /*
     * A known Cloud Agent session's liveness is a single-row lookup. Calling
     * activeSessions.list with includeCloudAgentSessions fans out across the
     * whole organization and session ingest; the session row already carries
     * the status this liveness check needs.
     */
    const input = { session_id: kiloSessionId };
    const query =
      signal === undefined
        ? trpcClient.cliSessionsV2.get.query(input)
        : trpcClient.cliSessionsV2.get.query(input, { signal });
    return query.then(session => {
      /*
       * `cli_sessions_v2.status` syncs asynchronously and can still read idle
       * or null while an agent run is open. `activeSessions.list` derives
       * open-run evidence from a run whose `terminal_at` is null, so use
       * both the latest run status and terminal timestamp as liveness
       * evidence instead of declaring the session idle.
       */
      const runOpen =
        (session.latest_run_status === 'queued' || session.latest_run_status === 'accepted') &&
        (session.latest_run_terminal_at === null || session.latest_run_terminal_at === undefined);
      const storedStatus = session.status ?? 'idle';
      return {
        sessions: [
          {
            id: kiloSessionId,
            status: runOpen ? 'busy' : storedStatus,
          },
        ],
      };
    });
  };
  const isSessionWorking = (active: ActiveSessionsLiveness): boolean =>
    active.sessions.some(session => session.id === kiloSessionId && session.status !== 'idle');

  let result = await queryPage();
  signal?.throwIfAborted();
  if (
    options.cursor === undefined &&
    isPageWithoutPersistedMessages(pageHistory(result)) &&
    !hasWatermarkEventId(result)
  ) {
    /*
     * An empty first page can mean a freshly created idle session (empty by
     * definition, whose first prompt is sent immediately after this page
     * resolves and rendered via the live CLI echo) or a reopened running
     * session whose persisted page has not been materialized yet. The CLI
     * batches session-ingest until the turn completes and the active-sessions
     * read model can briefly list a starting session as idle or omit it, so a
     * single idle or missing liveness read must not latch the empty
     * transcript.
     *
     * A confirmed-working session resolves its empty page immediately only
     * when the page carries a usable event-log watermark: the transport
     * seeds its first WebSocket connect with `fromId=0`, so every stored
     * event replays from the start and the persisted transcript renders
     * without the page retry. Without a watermark there is no replay path —
     * the already persisted messages would stay invisible — so the bounded
     * history recovery keeps reading until the page carries them or the
     * session stops running.
     *
     * A session that is not confirmed working gets the bounded liveness
     * probe: it re-checks `activeSessions.list` for a fixed number of reads
     * and runs the bounded history recovery when the session becomes busy; a
     * stably idle or absent session resolves the empty page when the window
     * expires. A rejected liveness read leaves the working state unknown, so
     * the empty page is resolved without the probe.
     */
    let active: ActiveSessionsLiveness | null = null;
    try {
      active = await fetchActiveSessions(false, signal);
    } catch (error) {
      if (signal?.aborted === true) {
        throw error;
      }
      /*
       * A rejected liveness read leaves the session's working state unknown.
       * Treat it as inactive so the empty page stays usable: resolve the
       * original empty page without a page retry instead of letting the probe
       * rejection block the transcript. Only the probe is guarded here; the
       * initial page query and every later retry page query still propagate
       * their own failures.
       */
    }
    signal?.throwIfAborted();
    if (active !== null && !isSessionWorking(active)) {
      result = await readActiveHistoryWithLivenessGrace(result, {
        fetchActiveSessions,
        isSessionWorking,
        queryPage,
        signal,
      });
      signal?.throwIfAborted();
    } else if (active !== null && isSessionWorking(active)) {
      result = await readActiveHistoryWithRetry(result, {
        fetchActiveSessions,
        isSessionWorking,
        queryPage,
        signal,
      });
      signal?.throwIfAborted();
    }
  }

  const history = pageHistory(result);
  /*
   * Forward the event-log watermark from the tRPC result. A present
   * watermark makes the transport seed its first WebSocket connect with
   * `fromId=0` so the DO replays every stored event from the start, closing
   * the gap between the page snapshot and the live stream when session-ingest
   * materialization lags a running turn. Dropping it here connects with
   * `replay=false`, and a reopened running session's already-persisted user
   * message never reaches the renderer even though the message API carries
   * it. Absent or null watermarks (fresh sessions, failed watermark read)
   * stay absent to keep `replay=false` for sessions with nothing to replay.
   */
  const watermark =
    result.watermarkEventId === null || result.watermarkEventId === undefined
      ? {}
      : { watermarkEventId: result.watermarkEventId };
  if (history === null) {
    return pinPageToSession(
      {
        info: { id: result.kiloSessionId },
        kind: 'success',
        messages: [],
        nextCursor: null,
        omittedItemCount: 0,
        ...watermark,
      },
      kiloSessionId
    );
  }

  if (isHistoryPage(history)) {
    return pinPageToSession(
      {
        info: { id: result.kiloSessionId },
        kind: 'success',
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated shape
        messages: history.messages as SessionSnapshotPage['messages'],
        nextCursor: history.nextCursor,
        omittedItemCount: history.omittedItemCount,
        ...watermark,
      },
      kiloSessionId
    );
  }

  return history;
}

type SessionManagerConfig = CreateSessionManagerConfig;
type SessionManagerApi = SessionManagerConfig['api'];

interface ExtensionSessionManagerDependencies {
  trpcClient: TrpcClient;
  organizationId: string | null;
  apiBaseUrl: string;
  getToken: (scope: ExtensionUtsScope) => string | Promise<string>;
  getCachedActiveSessions?: (() => ExtensionActiveSessionsResult | null | undefined) | undefined;
}

class ExtensionSessionLookup {
  private readonly metadataEntries = new Map<string, CacheEntry<SessionWithRuntimeState>>();
  private readonly kindEntries = new Map<string, CacheEntry<ResolvedSession>>();
  private activeEntries: Map<string, CacheEntry<ActiveSessionsResult>> | undefined;
  private readonly metadataInFlight = new Map<string, Promise<SessionWithRuntimeState>>();
  private activeInFlight: Map<string, Promise<ActiveSessionsResult>> | undefined;
  /** Durable Cloud Agent classification; survives short cache TTL expiry. */
  private readonly knownCloudAgentSessionIds = new Set<string>();
  /** Fences async cache writes and in-flight bookkeeping after `clear()`. */
  private epoch = 0;
  private readonly trpcClient: TrpcClient;
  private readonly organizationId: string | null;
  private readonly apiBaseUrl: string;
  private readonly getToken: (scope: ExtensionUtsScope) => string | Promise<string>;
  private readonly getCachedActiveSessions:
    | (() => ExtensionActiveSessionsResult | null | undefined)
    | undefined;
  private originalDestroy: (() => void) | undefined;
  private readonly activeSessionsCacheKey: string;

  constructor({
    trpcClient,
    organizationId,
    apiBaseUrl,
    getToken,
    getCachedActiveSessions,
  }: ExtensionSessionManagerDependencies) {
    this.trpcClient = trpcClient;
    this.organizationId = organizationId;
    this.apiBaseUrl = apiBaseUrl;
    this.getToken = getToken;
    this.getCachedActiveSessions = getCachedActiveSessions;
    this.activeSessionsCacheKey = organizationId ?? 'personal';
  }

  clear(): void {
    this.epoch += 1;
    this.metadataEntries.clear();
    this.kindEntries.clear();
    this.activeEntries?.clear();
    this.metadataInFlight.clear();
    this.activeInFlight?.clear();
    this.knownCloudAgentSessionIds.clear();
  }

  fetchActiveSessions(forceRefresh: boolean, signal?: AbortSignal): Promise<ActiveSessionsResult> {
    if (!forceRefresh) {
      const cached = this.readActiveSessionsEntry();
      if (cached !== undefined) {
        return Promise.resolve(cached);
      }
      const external = this.getCachedActiveSessions?.();
      if (external !== undefined && external !== null) {
        // Return the host snapshot at its original age; re-stamping it would
        // extend freshness past the host's window and hide later invalidations.
        return Promise.resolve(external);
      }
      if (signal === undefined) {
        const inFlight = this.activeInFlight?.get(this.activeSessionsCacheKey);
        if (inFlight !== undefined) {
          return inFlight;
        }
      }
    }
    const input = (
      this.organizationId === null
        ? { organizationId: null }
        : { organizationId: this.organizationId }
    ) as { organizationId: string | null };
    const query =
      signal === undefined
        ? this.trpcClient.activeSessions.list.query(input)
        : this.trpcClient.activeSessions.list.query(input, { signal });
    const trackInFlight = !forceRefresh && signal === undefined;
    const epoch = this.epoch;
    const pending: { request?: Promise<ActiveSessionsResult> } = {};
    const request = this.trackActiveSessionsRequest(
      query,
      trackInFlight,
      epoch,
      () => this.activeInFlight?.get(this.activeSessionsCacheKey) === pending.request
    );
    if (trackInFlight) {
      pending.request = request;
      (this.activeInFlight ??= new Map<string, Promise<ActiveSessionsResult>>()).set(
        this.activeSessionsCacheKey,
        request
      );
    }
    return request;
  }

  private readActiveSessionsEntry(): ActiveSessionsResult | undefined {
    const entry = this.activeEntries?.get(this.activeSessionsCacheKey);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.activeEntries?.delete(this.activeSessionsCacheKey);
      return undefined;
    }
    return entry.value;
  }

  private cacheActiveSessionsEntry(value: ActiveSessionsResult): void {
    const now = Date.now();
    const entries = (this.activeEntries ??= new Map<string, CacheEntry<ActiveSessionsResult>>());
    entries.delete(this.activeSessionsCacheKey);
    if (entries.size >= ACTIVE_SESSIONS_CACHE_MAX_ENTRIES) {
      evictCacheEntries(entries, now, ACTIVE_SESSIONS_CACHE_MAX_ENTRIES);
    }
    entries.set(this.activeSessionsCacheKey, {
      expiresAt: now + ACTIVE_SESSIONS_CACHE_TTL_MS,
      value,
    });
  }

  private async trackActiveSessionsRequest(
    query: Promise<ActiveSessionsResult>,
    trackInFlight: boolean,
    epoch: number,
    isCurrent: () => boolean
  ): Promise<ActiveSessionsResult> {
    try {
      const result = await query;
      if (epoch === this.epoch) {
        this.cacheActiveSessionsEntry(result);
      }
      return result;
    } finally {
      if (trackInFlight && isCurrent()) {
        this.activeInFlight?.delete(this.activeSessionsCacheKey);
      }
    }
  }

  querySessionMetadata(kiloSessionId: KiloSessionId): Promise<SessionWithRuntimeState> {
    const inFlight = this.metadataInFlight.get(kiloSessionId);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const epoch = this.epoch;
    const pending: { request?: Promise<SessionWithRuntimeState> } = {};
    const request = this.queryAndCacheSessionMetadata(
      kiloSessionId,
      epoch,
      () => this.metadataInFlight.get(kiloSessionId) === pending.request
    );
    pending.request = request;
    this.metadataInFlight.set(kiloSessionId, request);
    return request;
  }

  private async queryAndCacheSessionMetadata(
    kiloSessionId: KiloSessionId,
    epoch: number,
    isCurrent: () => boolean
  ): Promise<SessionWithRuntimeState> {
    try {
      const result = await this.trpcClient.cliSessionsV2.getWithRuntimeState.query({
        session_id: kiloSessionId,
      });
      if (epoch === this.epoch) {
        this.cacheMetadataEntry(kiloSessionId, result);
      }
      return result;
    } finally {
      if (isCurrent()) {
        this.metadataInFlight.delete(kiloSessionId);
      }
    }
  }

  private cacheMetadataEntry(kiloSessionId: KiloSessionId, value: SessionWithRuntimeState): void {
    const now = Date.now();
    this.metadataEntries.delete(kiloSessionId);
    if (this.metadataEntries.size >= SESSION_METADATA_CACHE_MAX_ENTRIES) {
      evictCacheEntries(this.metadataEntries, now, SESSION_METADATA_CACHE_MAX_ENTRIES);
    }
    this.metadataEntries.set(kiloSessionId, {
      expiresAt: now + SESSION_METADATA_CACHE_TTL_MS,
      value,
    });
  }

  private cacheKindEntry(kiloSessionId: KiloSessionId, value: ResolvedSession): void {
    const now = Date.now();
    this.kindEntries.delete(kiloSessionId);
    if (this.kindEntries.size >= SESSION_KIND_CACHE_MAX_ENTRIES) {
      evictCacheEntries(this.kindEntries, now, SESSION_KIND_CACHE_MAX_ENTRIES);
    }
    this.kindEntries.set(kiloSessionId, {
      expiresAt: now + SESSION_KIND_CACHE_TTL_MS,
      value,
    });
  }

  private readMetadataEntry(kiloSessionId: KiloSessionId): SessionWithRuntimeState | undefined {
    const entry = this.metadataEntries.get(kiloSessionId);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.metadataEntries.delete(kiloSessionId);
      return undefined;
    }
    return entry.value;
  }

  private readKindEntry(kiloSessionId: KiloSessionId): ResolvedSession | undefined {
    const entry = this.kindEntries.get(kiloSessionId);
    if (entry === undefined) {
      return undefined;
    }
    if (entry.expiresAt <= Date.now()) {
      this.kindEntries.delete(kiloSessionId);
      return undefined;
    }
    return entry.value;
  }

  takeSessionMetadata(kiloSessionId: KiloSessionId): SessionWithRuntimeState | undefined {
    const entry = this.metadataEntries.get(kiloSessionId);
    if (entry === undefined) {
      return undefined;
    }
    this.metadataEntries.delete(kiloSessionId);
    if (entry.expiresAt <= Date.now()) {
      return undefined;
    }
    return entry.value;
  }

  forgetSessionKind(kiloSessionId: KiloSessionId): void {
    this.kindEntries.delete(kiloSessionId);
    this.knownCloudAgentSessionIds.delete(kiloSessionId);
  }

  rememberCloudAgentKind(kiloSessionId: KiloSessionId, cloudAgentSessionId: string): void {
    this.cacheKindEntry(kiloSessionId, {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
      cloudAgentSessionId: cloudAgentSessionId as CloudAgentSessionId,
      kiloSessionId,
      type: 'cloud-agent',
    });
    this.knownCloudAgentSessionIds.delete(kiloSessionId);
    if (this.knownCloudAgentSessionIds.size >= SESSION_KIND_CACHE_MAX_ENTRIES) {
      const oldest = this.knownCloudAgentSessionIds.values().next().value;
      if (oldest !== undefined) {
        this.knownCloudAgentSessionIds.delete(oldest);
      }
    }
    this.knownCloudAgentSessionIds.add(kiloSessionId);
  }

  isKnownCloudAgentSession(kiloSessionId: KiloSessionId): boolean {
    if (this.knownCloudAgentSessionIds.has(kiloSessionId)) {
      return true;
    }
    if (this.readKindEntry(kiloSessionId)?.type === 'cloud-agent') {
      return true;
    }
    const metadata = this.readMetadataEntry(kiloSessionId);
    return (
      metadata !== undefined &&
      metadata.cloud_agent_session_id !== null &&
      metadata.cloud_agent_session_id !== ''
    );
  }

  private resolveSessionKind(kiloSessionId: KiloSessionId): Promise<ResolvedSession> {
    const cachedKind = this.readKindEntry(kiloSessionId);
    if (cachedKind !== undefined) {
      return Promise.resolve(cachedKind);
    }
    return this.resolveSessionUncached(kiloSessionId);
  }

  private async resolveSessionUncached(kiloSessionId: KiloSessionId): Promise<ResolvedSession> {
    const epoch = this.epoch;
    const session =
      this.readMetadataEntry(kiloSessionId) ?? (await this.querySessionMetadata(kiloSessionId));
    if (session.cloud_agent_session_id !== null && session.cloud_agent_session_id !== '') {
      const resolved: ResolvedSession = {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
        cloudAgentSessionId: session.cloud_agent_session_id as CloudAgentSessionId,
        kiloSessionId,
        type: 'cloud-agent',
      };
      if (epoch === this.epoch) {
        this.rememberCloudAgentKind(kiloSessionId, session.cloud_agent_session_id);
      }
      return resolved;
    }
    const active = await this.fetchActiveSessions(false);
    const activeSession = active.sessions.find(item => item.id === kiloSessionId);
    const resolved: ResolvedSession = activeSession
      ? {
          kiloSessionId,
          type: 'remote',
          ...(activeSession.capabilities ? { capabilities: activeSession.capabilities } : {}),
        }
      : { kiloSessionId, type: 'read-only' };
    if (epoch === this.epoch) {
      this.cacheKindEntry(kiloSessionId, resolved);
      this.knownCloudAgentSessionIds.delete(kiloSessionId);
    }
    return resolved;
  }
  attachManager(manager: SessionManager): void {
    this.originalDestroy = manager.destroy.bind(manager);
    manager.destroy = this.destroyManager.bind(this);
  }

  private destroyManager(): void {
    this.clear();
    this.originalDestroy?.();
  }

  async answer(payload: Parameters<SessionManagerApi['answer']>[0]): Promise<void> {
    const input = {
      answers: payload.answers,
      questionId: payload.requestId,
      sessionId: payload.sessionId,
    };
    if (this.organizationId !== null) {
      await this.trpcClient.organizations.cloudAgentNext.answerQuestion.mutate(
        { ...input, organizationId: this.organizationId },
        skipBatchOptions
      );
      return;
    }
    await this.trpcClient.cloudAgentNext.answerQuestion.mutate(input, skipBatchOptions);
  }

  async interrupt(payload: Parameters<SessionManagerApi['interrupt']>[0]): Promise<void> {
    if (this.organizationId !== null) {
      await this.trpcClient.organizations.cloudAgentNext.interruptSession.mutate(
        { organizationId: this.organizationId, sessionId: payload.sessionId },
        skipBatchOptions
      );
      return;
    }
    await this.trpcClient.cloudAgentNext.interruptSession.mutate(
      { sessionId: payload.sessionId },
      skipBatchOptions
    );
  }

  async reject(payload: Parameters<SessionManagerApi['reject']>[0]): Promise<void> {
    const input = {
      questionId: payload.requestId,
      sessionId: payload.sessionId,
    };
    if (this.organizationId !== null) {
      await this.trpcClient.organizations.cloudAgentNext.rejectQuestion.mutate(
        { ...input, organizationId: this.organizationId },
        skipBatchOptions
      );
      return;
    }
    await this.trpcClient.cloudAgentNext.rejectQuestion.mutate(input, skipBatchOptions);
  }

  async respondToPermission(
    payload: Parameters<SessionManagerApi['respondToPermission']>[0]
  ): Promise<void> {
    const input = {
      permissionId: payload.requestId,
      response: payload.response,
      sessionId: payload.sessionId,
    };
    if (this.organizationId !== null) {
      await this.trpcClient.organizations.cloudAgentNext.answerPermission.mutate(
        { ...input, organizationId: this.organizationId },
        skipBatchOptions
      );
      return;
    }
    await this.trpcClient.cloudAgentNext.answerPermission.mutate(input, skipBatchOptions);
  }

  async send(payload: Parameters<SessionManagerApi['send']>[0]): Promise<void> {
    const baseInput = {
      autoCommit: true,
      cloudAgentSessionId: payload.sessionId as string,
      messageId: payload.messageId,
      payload: payload.payload,
      ...(payload.attachments ? { attachments: payload.attachments } : {}),
    };
    if (this.organizationId !== null) {
      await this.trpcClient.organizations.cloudAgentNext.sendMessage.mutate(
        { ...baseInput, organizationId: this.organizationId },
        skipBatchOptions
      );
      return;
    }
    await this.trpcClient.cloudAgentNext.sendMessage.mutate(baseInput, skipBatchOptions);
  }

  fetchCloudSession(
    sessionId: Parameters<NonNullable<SessionManagerConfig['fetchCloudSession']>>[0]
  ) {
    return this.organizationId === null
      ? this.trpcClient.cloudAgentNext.getSession.query({ cloudAgentSessionId: sessionId })
      : this.trpcClient.organizations.cloudAgentNext.getSession.query({
          cloudAgentSessionId: sessionId,
          organizationId: this.organizationId,
        });
  }

  fetchCloudSnapshotPage(
    sessionId: Parameters<NonNullable<SessionManagerConfig['fetchCloudSnapshotPage']>>[0],
    options: Parameters<NonNullable<SessionManagerConfig['fetchCloudSnapshotPage']>>[1]
  ) {
    return this.organizationId === null
      ? this.trpcClient.cloudAgentNext.getSessionMessagesPage.query({ ...options, sessionId })
      : this.trpcClient.organizations.cloudAgentNext.getSessionMessagesPage.query({
          ...options,
          organizationId: this.organizationId,
          sessionId,
        });
  }

  async fetchSession(kiloSessionId: KiloSessionId): Promise<FetchedSessionData> {
    const epoch = this.epoch;
    const cachedMetadata = this.takeSessionMetadata(kiloSessionId);
    const sessionResult =
      cachedMetadata ??
      (await fetchSessionWithNotFoundRetry(kiloSessionId, {
        query: id => this.querySessionMetadata(id),
      }));
    if (epoch === this.epoch) {
      if (
        sessionResult.cloud_agent_session_id !== null &&
        sessionResult.cloud_agent_session_id !== ''
      ) {
        this.rememberCloudAgentKind(kiloSessionId, sessionResult.cloud_agent_session_id);
      } else {
        this.forgetSessionKind(kiloSessionId);
      }
    }
    const rs = sessionResult.runtimeState;
    return {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- tRPC output type differs from SDK type
      associatedPr: (sessionResult.associatedPr ?? null) as FetchedSessionData['associatedPr'],
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
      cloudAgentSessionId: sessionResult.cloud_agent_session_id as CloudAgentSessionId | null,
      ...(sessionResult.created_on_platform === null
        ? {}
        : { createdOnPlatform: sessionResult.created_on_platform }),
      gitBranch: rs?.upstreamBranch ?? sessionResult.git_branch,
      gitUrl: sessionResult.git_url,
      initialMessageId: rs?.initialMessageId ?? null,
      isInitiated: Boolean(rs?.initiatedAt),
      isPreparingAsync: Boolean(
        rs !== null &&
        (rs.preparedAt === undefined || rs.preparedAt === null || rs.preparedAt === 0)
      ),
      kiloSessionId,
      mode: rs?.mode ?? null,
      model: rs?.model ?? null,
      organizationId: sessionResult.organization_id,
      profileId: sessionResult.profile_id,
      prompt: rs?.prompt ?? null,
      repository: rs?.githubRepo ?? null,
      ...(rs?.runtimeAgents === undefined ? {} : { runtimeAgents: rs.runtimeAgents }),
      title: sessionResult.title,
      ...(sessionResult.total_cost_microdollars === null
        ? {}
        : { totalCostMicrodollars: sessionResult.total_cost_microdollars }),
      variant: rs?.variant ?? null,
    };
  }

  fetchSnapshotPage(
    kiloSessionId: KiloSessionId,
    options: Parameters<NonNullable<SessionManagerConfig['fetchSnapshotPage']>>[1]
  ): Promise<SessionSnapshotPageOutcome | null> {
    return fetchExtensionSessionSnapshotPage(this.trpcClient, kiloSessionId, {
      ...options,
      fetchActiveSessions: this.fetchActiveSessions.bind(this),
      isKnownCloudAgentSession: this.isKnownCloudAgentSession(kiloSessionId),
      organizationId: this.organizationId,
    });
  }

  async getTicket(sessionId: CloudAgentSessionId): Promise<{ ticket: string; expiresAt: number }> {
    const token = await this.getToken(EXTENSION_UTS_SCOPES.cloudAgentRead);
    const response = await fetch(`${this.apiBaseUrl}${CLOUD_AGENT_STREAM_TICKET_PATH}`, {
      body: JSON.stringify(
        buildStreamTicketRequestBody(sessionId, this.organizationId ?? undefined)
      ),
      headers: {
        'Content-Type': 'application/json',
        ...(token === undefined || token === '' ? {} : { Authorization: `Bearer ${token}` }),
      },
      method: 'POST',
    });
    if (!response.ok) {
      throw new Error(
        (await readStreamTicketRefusalMessage(response)) ?? 'Failed to get stream ticket'
      );
    }
    const parsed = parseStreamTicketResponse(await response.json());
    if (!parsed.ok) {
      throw new Error(
        parsed.reason === 'ticket'
          ? 'Missing ticket in stream-ticket response'
          : 'Missing expiresAt in stream-ticket response'
      );
    }
    return { expiresAt: parsed.expiresAt, ticket: parsed.ticket };
  }

  async initiate(input: Parameters<SessionManagerConfig['initiate']>[0]): Promise<void> {
    if (this.organizationId !== null) {
      await this.trpcClient.organizations.cloudAgentNext.initiateFromPreparedSession.mutate(
        { cloudAgentSessionId: input.cloudAgentSessionId, organizationId: this.organizationId },
        skipBatchOptions
      );
      return;
    }
    await this.trpcClient.cloudAgentNext.initiateFromPreparedSession.mutate(
      { cloudAgentSessionId: input.cloudAgentSessionId },
      skipBatchOptions
    );
  }

  async prepare(
    input: Parameters<SessionManagerConfig['prepare']>[0]
  ): Promise<{ cloudAgentSessionId: CloudAgentSessionId; kiloSessionId: KiloSessionId }> {
    // Reject initialPayload with a clear v1 error before any tRPC call.
    if (input.initialPayload) {
      throw new Error(
        'initialPayload is not supported in extension v1 sessions. ' +
          'Start with a plain text prompt or /command instead.'
      );
    }
    const result =
      this.organizationId === null
        ? await this.trpcClient.cloudAgentNext.prepareSession.mutate(
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- SDK input differs from tRPC input
            input as never,
            skipBatchOptions
          )
        : await this.trpcClient.organizations.cloudAgentNext.prepareSession.mutate(
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- org mutation shape differs from SDK input type
            { ...input, organizationId: this.organizationId } as never,
            skipBatchOptions
          );
    return {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
      cloudAgentSessionId: result.cloudAgentSessionId as CloudAgentSessionId,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
      kiloSessionId: result.kiloSessionId as KiloSessionId,
    };
  }

  resolveSession(kiloSessionId: KiloSessionId): Promise<ResolvedSession> {
    return this.resolveSessionKind(kiloSessionId);
  }
}

interface CreateExtensionAgentSessionManagerOptions {
  store: JotaiStore;
  trpcClient: TrpcClient;
  /** Organization context. `null` = personal, a UUID = that organization. */
  organizationId: string | null;
  /** Token getter for auth headers. Returns the current Bearer token. */
  getToken: (scope: ExtensionUtsScope) => string | Promise<string>;
  /** Kilo API base URL (injected so tests can provide a test origin). */
  apiBaseUrl: string;
  userWebConnection: UserWebConnection;
  /**
   * Optional fresh, non-invalidated active-sessions snapshot supplied by the
   * host (for example the side panel's React Query cache). Used only for
   * non-force reads; liveness rechecks always bypass it.
   */
  getCachedActiveSessions?: () => ExtensionActiveSessionsResult | null | undefined;
}

/**
 * Create a cloud-agent session manager for the browser extension.
 *
 * Ports the mobile session-manager's resolve / ticket / snapshot / API /
 * prepare / initiate / fetchSession patterns into extension-owned code with:
 * - injected `trpcClient`, `organizationId`, `getToken`, and `apiBaseUrl`
 * - `createBrowserLifecycleHooks` for extension-side panel lifecycle
 * - extension-owned `readFetchSessionErrorCode` and NOT_FOUND retry
 * - extension-owned page-adapter for paged snapshots
 */
export function createExtensionAgentSessionManager({
  store,
  trpcClient,
  organizationId,
  getToken,
  apiBaseUrl,
  userWebConnection,
  getCachedActiveSessions,
}: Readonly<CreateExtensionAgentSessionManagerOptions>): SessionManager {
  const lookup = new ExtensionSessionLookup({
    apiBaseUrl,
    getCachedActiveSessions,
    getToken,
    organizationId,
    trpcClient,
  });

  const manager = createSessionManager({
    api: {
      answer: lookup.answer.bind(lookup),
      interrupt: lookup.interrupt.bind(lookup),
      reject: lookup.reject.bind(lookup),
      respondToPermission: lookup.respondToPermission.bind(lookup),
      send: lookup.send.bind(lookup),
    },
    fetchCloudSession: lookup.fetchCloudSession.bind(lookup),
    fetchCloudSnapshotPage: lookup.fetchCloudSnapshotPage.bind(lookup),
    fetchSession: lookup.fetchSession.bind(lookup),
    fetchSnapshotPage: lookup.fetchSnapshotPage.bind(lookup),
    getTicket: lookup.getTicket.bind(lookup),
    initiate: lookup.initiate.bind(lookup),
    lifecycleHooks: createBrowserLifecycleHooks(),
    // Tool attachment bytes are stripped before storage; keep the images here.
    onToolAttachment: rememberToolImage,
    prepare: lookup.prepare.bind(lookup),
    resolveSession: lookup.resolveSession.bind(lookup),
    spawnedSessionOpen: { graceMs: 20_000, maxAttempts: 13, retryDelayMs: 1500 },
    store,
    userWebConnection,
    websocketBaseUrl: getCloudAgentWsUrl(),
  });

  lookup.attachManager(manager);
  return manager;
}
