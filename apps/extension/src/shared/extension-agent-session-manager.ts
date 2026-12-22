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
 * Safety cap for the running-session history retry. The retry normally ends
 * when the persisted page carries messages or the session stops running (see
 * `ACTIVE_HISTORY_RECHECK_INTERVAL`); this bound only limits how long a
 * genuinely long-running turn can hold the initial history read open.
 */
const ACTIVE_HISTORY_MAX_RETRIES = 20;
/** Initial snapshot polling delay; subsequent polls use bounded exponential backoff. */
const ACTIVE_HISTORY_RETRY_INITIAL_DELAY_MS = 1000;
/** Upper bound for the snapshot polling backoff. */
const ACTIVE_HISTORY_RETRY_MAX_DELAY_MS = 8000;
/** Short-lived per-manager caches for session-open reads. */
const SESSION_RESULT_CACHE_TTL_MS = 5000;
const SESSION_RESULT_CACHE_MAX_ENTRIES = 32;
const ACTIVE_SESSIONS_CACHE_TTL_MS = 5000;
const ACTIVE_SESSIONS_CACHE_MAX_ENTRIES = 8;
/**
 * Re-verify the session is still running every N retry reads. Three reads put
 * the first recheck after the 1s+2s+4s backoff (~7s), leaving room for the
 * end-grace window inside the CLI transport's 15s snapshot deadline.
 */
const ACTIVE_HISTORY_RECHECK_INTERVAL = 3;
/**
 * Extra reads after the session stops running. The CLI batches session-ingest
 * until the turn completes, and the ingest can land a moment after the
 * busy→idle status change, so keep polling briefly before applying the empty
 * page.
 */
const ACTIVE_HISTORY_END_GRACE_READS = 5;
/**
 * Cap each end-grace delay so the five-read grace window stays at five seconds
 * and finishes inside the CLI transport's 15s snapshot deadline even after the
 * retry backoff before the idle recheck.
 */
const ACTIVE_HISTORY_END_GRACE_MAX_DELAY_MS = 1000;
/**
 * Bound for the not-yet-listed liveness probe. A running session can miss
 * its own row in `activeSessions.list` while the row registers or while the
 * active-sessions read model refreshes. A one-shot miss would latch an empty
 * page for a session that is actually running, so the gate re-checks liveness
 * for this many reads before treating the session as inactive.
 */
const ACTIVE_HISTORY_LIVENESS_GRACE_READS = 3;

const skipBatchOptions = { context: { skipBatch: true } } as const;

function activeHistoryRetryDelayMs(attempt: number): number {
  return Math.min(
    ACTIVE_HISTORY_RETRY_MAX_DELAY_MS,
    ACTIVE_HISTORY_RETRY_INITIAL_DELAY_MS * 2 ** attempt
  );
}

interface TimedCacheEntry<TValue> {
  expiresAt: number;
  value: TValue;
}

function createBoundedTtlCache<TValue>(ttlMs: number, maxEntries: number) {
  const entries = new Map<string, TimedCacheEntry<TValue>>();
  return {
    clear(): void {
      entries.clear();
    },
    delete(key: string): void {
      entries.delete(key);
    },
    get(key: string): TValue | undefined {
      const entry = entries.get(key);
      if (entry === undefined) {
        return undefined;
      }
      if (Date.now() >= entry.expiresAt) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set(key: string, value: TValue): void {
      if (entries.has(key)) {
        entries.delete(key);
      }
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        entries.delete(oldest);
      }
      entries.set(key, { expiresAt: Date.now() + ttlMs, value });
    },
  };
}

function linkAbortSignals(sources: (AbortSignal | undefined)[]) {
  const controller = new AbortController();
  const cleanups: (() => void)[] = [];
  for (const source of sources) {
    if (source !== undefined) {
      if (source.aborted) {
        controller.abort(source.reason);
        break;
      }
      const onAbort = (): void => {
        controller.abort(source.reason);
      };
      source.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => {
        source.removeEventListener('abort', onAbort);
      });
    }
  }
  return {
    cleanup: () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    },
    signal: controller.signal,
  };
}

async function waitForPromiseWithSignal<TValue>(
  promise: Promise<TValue>,
  signal: AbortSignal | undefined
): Promise<TValue> {
  if (signal === undefined) {
    return promise;
  }
  signal.throwIfAborted();
  let rejectOnAbort: ((reason: unknown) => void) | undefined = undefined;
  // eslint-disable-next-line promise/avoid-new -- race the shared lookup against the caller's abort signal
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = reject;
  });
  const onAbort = (): void => {
    rejectOnAbort?.(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

type TrpcClient = ReturnType<typeof createTRPCClient<MobileRouter>>;

/** Shape of the paged `getSessionMessagesPage` query result. */
type SessionMessagesPageResult = Awaited<
  ReturnType<TrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>
>;
/** Shape of the `activeSessions.list` query result used for liveness rechecks. */
type ActiveSessionsResult = Awaited<ReturnType<TrpcClient['activeSessions']['list']['query']>>;

interface ActiveSessionsInFlightEntry {
  controller: AbortController;
  promise: Promise<ActiveSessionsResult>;
  waiters: number;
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
    query: (
      id: KiloSessionId,
      requestOptions?: { signal?: AbortSignal }
    ) => Promise<SessionWithRuntimeState>;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal | undefined;
  }
): Promise<SessionWithRuntimeState> {
  const sleep = options.sleep ?? defaultFetchSessionSleep;
  const { signal } = options;
  const requestOptions = signal === undefined ? undefined : { signal };
  let attempt = 0;
  for (;;) {
    signal?.throwIfAborted();
    try {
      // eslint-disable-next-line no-await-in-loop -- intentional sequential retry loop
      const result = await options.query(kiloSessionId, requestOptions);
      signal?.throwIfAborted();
      return result;
    } catch (error) {
      if (signal?.aborted === true) {
        throw error;
      }
      if (
        readFetchSessionErrorCode(error) !== 'NOT_FOUND' ||
        attempt >= SPAWNED_NOT_FOUND_MAX_ATTEMPTS
      ) {
        throw error;
      }
      attempt += 1;
      // eslint-disable-next-line no-await-in-loop -- intentional sequential retry delay
      await (signal === undefined
        ? sleep(FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS)
        : sleep(FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS, signal));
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
    fetchActiveSessions: () => Promise<ActiveSessionsResult>;
    isSessionWorking: (active: ActiveSessionsResult) => boolean;
    signal?: AbortSignal | undefined;
  }
): Promise<SessionMessagesPageResult> {
  let result = initialResult;
  for (let attempt = 0; attempt < ACTIVE_HISTORY_MAX_RETRIES; attempt += 1) {
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- retry persistence with bounded backoff
    await defaultFetchSessionSleep(activeHistoryRetryDelayMs(attempt), signal);
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- retries must observe ordered history
    result = await queryPage();
    signal?.throwIfAborted();
    if (!isPageWithoutPersistedMessages(pageHistory(result)) || hasWatermarkEventId(result)) {
      return result;
    }
    if ((attempt + 1) % ACTIVE_HISTORY_RECHECK_INTERVAL === 0) {
      // eslint-disable-next-line no-await-in-loop -- ordered liveness recheck between retries
      const current = await fetchActiveSessions();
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
    await defaultFetchSessionSleep(
      Math.min(ACTIVE_HISTORY_END_GRACE_MAX_DELAY_MS, activeHistoryRetryDelayMs(grace)),
      signal
    );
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
    fetchActiveSessions: () => Promise<ActiveSessionsResult>;
    isSessionWorking: (active: ActiveSessionsResult) => boolean;
    queryPage: () => Promise<SessionMessagesPageResult>;
    signal?: AbortSignal | undefined;
  }
): Promise<SessionMessagesPageResult> {
  for (let attempt = 0; attempt < ACTIVE_HISTORY_LIVENESS_GRACE_READS; attempt += 1) {
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- bounded liveness re-reads before latching empty
    await defaultFetchSessionSleep(activeHistoryRetryDelayMs(attempt), signal);
    signal?.throwIfAborted();
    /*
     * A rejected grace liveness read leaves the session's working state
     * unknown. Resolve the original empty page without the probe, matching
     * the rejected initial probe behavior, instead of letting the probe
     * rejection block the transcript.
     */
    // eslint-disable-next-line no-await-in-loop -- bounded liveness re-reads before latching empty
    const current = await fetchActiveSessions().catch((error: unknown) => {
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
    loadInitialActiveSessions: (signal: AbortSignal | undefined) => Promise<ActiveSessionsResult>;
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
  const fetchActiveSessions = (): Promise<ActiveSessionsResult> => {
    const input = {
      organizationId: options.organizationId,
    };
    return signal === undefined
      ? trpcClient.activeSessions.list.query(input)
      : trpcClient.activeSessions.list.query(input, { signal });
  };
  const isSessionWorking = (active: ActiveSessionsResult): boolean =>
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
    let active: ActiveSessionsResult | null = null;
    try {
      active = await options.loadInitialActiveSessions(signal);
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
}: Readonly<CreateExtensionAgentSessionManagerOptions>): SessionManager {
  let managerAbortController = new AbortController();
  const sessionResultCache = createBoundedTtlCache<SessionWithRuntimeState>(
    SESSION_RESULT_CACHE_TTL_MS,
    SESSION_RESULT_CACHE_MAX_ENTRIES
  );
  const activeSessionsCache = createBoundedTtlCache<ActiveSessionsResult>(
    ACTIVE_SESSIONS_CACHE_TTL_MS,
    ACTIVE_SESSIONS_CACHE_MAX_ENTRIES
  );
  const activeSessionsInFlight = new Map<string, ActiveSessionsInFlightEntry>();
  const activeSessionsCacheKey = organizationId ?? 'personal';
  let currentInitialSnapshotAbort: AbortController | null = null;

  const clearManagerState = (): void => {
    sessionResultCache.clear();
    activeSessionsCache.clear();
    activeSessionsInFlight.clear();
  };

  const startActiveSessionsRequest = (): ActiveSessionsInFlightEntry => {
    const controller = new AbortController();
    const managerSignal = managerAbortController.signal;
    const onManagerAbort = (): void => {
      controller.abort(managerSignal.reason);
    };
    if (managerSignal.aborted) {
      controller.abort(managerSignal.reason);
    } else {
      managerSignal.addEventListener('abort', onManagerAbort, { once: true });
    }
    const input = { organizationId };
    let entry: ActiveSessionsInFlightEntry | undefined = undefined;
    const isCurrentRequest = (): boolean =>
      entry !== undefined && activeSessionsInFlight.get(activeSessionsCacheKey) === entry;
    const promise = (async (): Promise<ActiveSessionsResult> => {
      try {
        const result = await trpcClient.activeSessions.list.query(input, {
          signal: controller.signal,
        });
        controller.signal.throwIfAborted();
        if (isCurrentRequest()) {
          activeSessionsCache.set(activeSessionsCacheKey, result);
        }
        return result;
      } catch (error) {
        if (isCurrentRequest()) {
          activeSessionsCache.delete(activeSessionsCacheKey);
        }
        throw error;
      } finally {
        managerSignal.removeEventListener('abort', onManagerAbort);
        if (isCurrentRequest()) {
          activeSessionsInFlight.delete(activeSessionsCacheKey);
        }
      }
    })();
    entry = { controller, promise, waiters: 0 };
    activeSessionsInFlight.set(activeSessionsCacheKey, entry);
    return entry;
  };

  const joinActiveSessionsRequest = (
    entry: ActiveSessionsInFlightEntry,
    signal: AbortSignal | undefined
  ): Promise<ActiveSessionsResult> => {
    entry.waiters += 1;
    let released = false;
    let onAbort: (() => void) | undefined = undefined;
    const release = (aborted: boolean): void => {
      if (released) {
        return;
      }
      released = true;
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort);
      }
      entry.waiters -= 1;
      if (aborted && entry.waiters === 0) {
        if (activeSessionsInFlight.get(activeSessionsCacheKey) === entry) {
          activeSessionsInFlight.delete(activeSessionsCacheKey);
        }
        activeSessionsCache.delete(activeSessionsCacheKey);
        entry.controller.abort(signal?.reason);
      }
    };
    if (signal !== undefined) {
      onAbort = (): void => {
        release(true);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    return waitForPromiseWithSignal(entry.promise, signal).finally(() => {
      release(false);
    });
  };

  const loadActiveSessionsCached = (
    signal: AbortSignal | undefined,
    options: { fresh?: boolean } = {}
  ): Promise<ActiveSessionsResult> => {
    signal?.throwIfAborted();
    // An in-flight lookup takes precedence over a stale completed value so a
    // Snapshot arriving during a refresh shares the refresh instead of reading
    // The old list.
    const pending = activeSessionsInFlight.get(activeSessionsCacheKey);
    if (pending !== undefined) {
      return joinActiveSessionsRequest(pending, signal);
    }
    if (options.fresh !== true) {
      const cached = activeSessionsCache.get(activeSessionsCacheKey);
      if (cached !== undefined) {
        return Promise.resolve(cached);
      }
    }
    return joinActiveSessionsRequest(startActiveSessionsRequest(), signal);
  };

  const querySessionWithRuntimeState = (
    kiloSessionId: KiloSessionId,
    signal?: AbortSignal
  ): Promise<SessionWithRuntimeState> =>
    signal === undefined
      ? trpcClient.cliSessionsV2.getWithRuntimeState.query({ session_id: kiloSessionId })
      : trpcClient.cliSessionsV2.getWithRuntimeState.query(
          { session_id: kiloSessionId },
          { signal }
        );

  const manager = createSessionManager({
    api: {
      answer: async payload => {
        const input = {
          answers: payload.answers,
          questionId: payload.requestId,
          sessionId: payload.sessionId,
        };
        if (organizationId !== null) {
          await trpcClient.organizations.cloudAgentNext.answerQuestion.mutate(
            { ...input, organizationId },
            skipBatchOptions
          );
          return;
        }
        await trpcClient.cloudAgentNext.answerQuestion.mutate(input, skipBatchOptions);
      },
      interrupt: async payload => {
        if (organizationId !== null) {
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
      },
      reject: async payload => {
        const input = {
          questionId: payload.requestId,
          sessionId: payload.sessionId,
        };
        if (organizationId !== null) {
          await trpcClient.organizations.cloudAgentNext.rejectQuestion.mutate(
            { ...input, organizationId },
            skipBatchOptions
          );
          return;
        }
        await trpcClient.cloudAgentNext.rejectQuestion.mutate(input, skipBatchOptions);
      },
      respondToPermission: async payload => {
        const input = {
          permissionId: payload.requestId,
          response: payload.response,
          sessionId: payload.sessionId,
        };
        if (organizationId !== null) {
          await trpcClient.organizations.cloudAgentNext.answerPermission.mutate(
            { ...input, organizationId },
            skipBatchOptions
          );
          return;
        }
        await trpcClient.cloudAgentNext.answerPermission.mutate(input, skipBatchOptions);
      },
      send: async input => {
        const baseInput = {
          autoCommit: true,
          cloudAgentSessionId: input.sessionId as string,
          messageId: input.messageId,
          payload: input.payload,
          ...(input.attachments ? { attachments: input.attachments } : {}),
        };
        if (organizationId !== null) {
          await trpcClient.organizations.cloudAgentNext.sendMessage.mutate(
            { ...baseInput, organizationId },
            skipBatchOptions
          );
          return;
        }
        await trpcClient.cloudAgentNext.sendMessage.mutate(baseInput, skipBatchOptions);
      },
    },

    fetchCloudSession: sessionId =>
      organizationId === null
        ? trpcClient.cloudAgentNext.getSession.query({ cloudAgentSessionId: sessionId })
        : trpcClient.organizations.cloudAgentNext.getSession.query({
            cloudAgentSessionId: sessionId,
            organizationId,
          }),

    fetchCloudSnapshotPage: (sessionId, options) =>
      organizationId === null
        ? trpcClient.cloudAgentNext.getSessionMessagesPage.query({ ...options, sessionId })
        : trpcClient.organizations.cloudAgentNext.getSessionMessagesPage.query({
            ...options,
            organizationId,
            sessionId,
          }),

    fetchSession: async (kiloSessionId: KiloSessionId): Promise<FetchedSessionData> => {
      const managerSignal = managerAbortController.signal;
      managerSignal.throwIfAborted();
      // Consume the resolveSession -> fetchSession handoff once. Later
      // Explicit fetches must read fresh state instead of a stale cache.
      let sessionResult = sessionResultCache.get(kiloSessionId);
      if (sessionResult !== undefined) {
        sessionResultCache.delete(kiloSessionId);
      }
      if (sessionResult === undefined) {
        try {
          sessionResult = await fetchSessionWithNotFoundRetry(kiloSessionId, {
            query: (id, requestOptions) =>
              querySessionWithRuntimeState(id, requestOptions?.signal ?? managerSignal),
            signal: managerSignal,
          });
        } catch (error) {
          sessionResultCache.delete(kiloSessionId);
          throw error;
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
    },

    fetchSnapshotPage: (kiloSessionId, options) => {
      if (options.signal?.aborted === true) {
        // eslint-disable-next-line typescript/prefer-promise-reject-errors -- propagate the caller's exact abort reason
        return Promise.reject(options.signal.reason);
      }
      let initialSnapshotAbort: AbortController | null = null;
      if (options.cursor === undefined) {
        currentInitialSnapshotAbort?.abort(new Error('Snapshot open superseded'));
        initialSnapshotAbort = new AbortController();
        currentInitialSnapshotAbort = initialSnapshotAbort;
      }
      const linkedSignal = linkAbortSignals([
        options.signal,
        managerAbortController.signal,
        initialSnapshotAbort?.signal,
      ]);
      return fetchExtensionSessionSnapshotPage(trpcClient, kiloSessionId, {
        ...options,
        loadInitialActiveSessions: loadActiveSessionsCached,
        organizationId,
        signal: linkedSignal.signal,
      }).finally(() => {
        linkedSignal.cleanup();
        if (initialSnapshotAbort !== null && currentInitialSnapshotAbort === initialSnapshotAbort) {
          currentInitialSnapshotAbort = null;
        }
      });
    },

    getTicket: async (
      sessionId: CloudAgentSessionId
    ): Promise<{ ticket: string; expiresAt: number }> => {
      const token = await getToken(EXTENSION_UTS_SCOPES.cloudAgentRead);
      const response = await fetch(`${apiBaseUrl}${CLOUD_AGENT_STREAM_TICKET_PATH}`, {
        body: JSON.stringify(buildStreamTicketRequestBody(sessionId, organizationId ?? undefined)),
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
    },

    initiate: async input => {
      if (organizationId !== null) {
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
    },

    lifecycleHooks: createBrowserLifecycleHooks(),

    // Tool attachment bytes are stripped before storage; keep the images here.
    onToolAttachment: rememberToolImage,

    prepare: async input => {
      // Reject initialPayload with a clear v1 error before any tRPC call.
      if (input.initialPayload) {
        throw new Error(
          'initialPayload is not supported in extension v1 sessions. ' +
            'Start with a plain text prompt or /command instead.'
        );
      }
      const result =
        organizationId === null
          ? // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- SDK input differs from tRPC input
            await trpcClient.cloudAgentNext.prepareSession.mutate(input as never, skipBatchOptions)
          : // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- org endpoint adds organizationId
            await trpcClient.organizations.cloudAgentNext.prepareSession.mutate(
              // eslint-disable-next-line typescript-eslint/no-unsafe-type-assertion -- org mutation shape differs from SDK input type
              { ...input, organizationId } as never,
              skipBatchOptions
            );
      return {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
        cloudAgentSessionId: result.cloudAgentSessionId as CloudAgentSessionId,
        // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
        kiloSessionId: result.kiloSessionId as KiloSessionId,
      };
    },

    resolveSession: async (kiloSessionId: KiloSessionId): Promise<ResolvedSession> => {
      // GetWithRuntimeState first. A failed query propagates — it must NOT
      // Be silently classified as read-only.
      const managerSignal = managerAbortController.signal;
      managerSignal.throwIfAborted();
      try {
        const session = await querySessionWithRuntimeState(kiloSessionId, managerSignal);
        managerSignal.throwIfAborted();
        if (session.cloud_agent_session_id !== null && session.cloud_agent_session_id !== '') {
          // Publish the resolveSession -> fetchSession handoff only after the
          // Whole resolution succeeds so a failed open cannot leak a session to
          // The next fetchSession and its TTL starts when resolveSession returns.
          sessionResultCache.set(kiloSessionId, session);
          return {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
            cloudAgentSessionId: session.cloud_agent_session_id as CloudAgentSessionId,
            kiloSessionId,
            type: 'cloud-agent',
          };
        }
        // Same-org activeSessions.list. A new session open must not reuse an
        // Earlier open's cached list; the fresh result still hands off to the
        // Initial snapshot liveness gate through the short-lived cache.
        const active = await loadActiveSessionsCached(managerSignal, { fresh: true });
        managerSignal.throwIfAborted();
        const activeSession = active.sessions.find(item => item.id === kiloSessionId);
        const resolved: ResolvedSession = activeSession
          ? {
              kiloSessionId,
              type: 'remote',
              ...(activeSession.capabilities ? { capabilities: activeSession.capabilities } : {}),
            }
          : { kiloSessionId, type: 'read-only' };
        sessionResultCache.set(kiloSessionId, session);
        return resolved;
      } catch (error) {
        sessionResultCache.delete(kiloSessionId);
        throw error;
      }
    },

    spawnedSessionOpen: { graceMs: 20_000, maxAttempts: 13, retryDelayMs: 1500 },
    store,
    userWebConnection,
    websocketBaseUrl: getCloudAgentWsUrl(),
  });

  const destroyManager = manager.destroy.bind(manager);
  manager.destroy = () => {
    // The extension reuses one manager instance across session views (the view
    // calls destroy() on unmount), so abort only work started under the old
    // controller and replace it before any subsequent switchSession call.
    const destroyedController = managerAbortController;
    managerAbortController = new AbortController();
    currentInitialSnapshotAbort?.abort(new Error('Session manager destroyed'));
    currentInitialSnapshotAbort = null;
    clearManagerState();
    destroyedController.abort(new Error('Session manager destroyed'));
    destroyManager();
  };
  return manager;
}
