/* eslint-disable max-lines -- factory function assembles all SDK callbacks; splitting would scatter related transport logic across files */
import type { createTRPCClient } from '@trpc/client';
import { z } from 'zod';
import { createBrowserLifecycleHooks, createSessionManager } from '@kilocode/cloud-agent-sdk';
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
import { rememberToolImage } from './agent-tool-images';
import { getCloudAgentWsUrl } from './cloud-agent-config';

/** Flat 1s cadence — same budget as the session-detail route's spawned retry. */
const FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS = 1000;
/** Match the mobile `SPAWNED_NOT_FOUND_MAX_ATTEMPTS` for NOT_FOUND retry parity. */
const SPAWNED_NOT_FOUND_MAX_ATTEMPTS = 8;
/**
 * Safety cap for the running-session history retry. The retry normally ends
 * when the persisted page carries messages or the session stops running (see
 * `ACTIVE_HISTORY_RECHECK_WAIT_MS`); this budget bounds how long a genuinely
 * long-running turn can hold the initial history read open while exponential
 * backoff keeps the read count low.
 */
const ACTIVE_HISTORY_MAX_RETRIES = 120;
const ACTIVE_HISTORY_MAX_WAIT_MS =
  ACTIVE_HISTORY_MAX_RETRIES * FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS;
/**
 * Re-verify the session is still running on a wall-clock cadence. Retry reads
 * back off up to `POLLING_BACKOFF_MAX_MS`, so counting reads stretched the
 * liveness recheck to ~40s and could hold an ended session's empty page far
 * longer than the grace window.
 */
const ACTIVE_HISTORY_RECHECK_WAIT_MS = 5000;
/**
 * Extra reads after the session stops running. The CLI batches session-ingest
 * until the turn completes, and the ingest can land a moment after the
 * busy→idle status change, so keep polling briefly before applying the empty
 * page.
 */
const ACTIVE_HISTORY_END_GRACE_READS = 5;
const ACTIVE_HISTORY_END_GRACE_WAIT_MS =
  ACTIVE_HISTORY_END_GRACE_READS * FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS;
/**
 * Bound for the not-yet-listed liveness probe. A running session can miss
 * its own row in `activeSessions.list` while the row registers or while the
 * active-sessions read model refreshes. A one-shot miss would latch an empty
 * page for a session that is actually running, so the gate re-checks liveness
 * for this window before treating the session as inactive.
 */
const ACTIVE_HISTORY_LIVENESS_GRACE_READS = 3;
const ACTIVE_HISTORY_LIVENESS_GRACE_WAIT_MS =
  ACTIVE_HISTORY_LIVENESS_GRACE_READS * FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS;
/** Cap for the polling backoff so long-running turns still poll at a bounded cadence. */
const POLLING_BACKOFF_MAX_MS = 8000;
/** TTL/entry bounds for the per-manager session discovery caches. */
const SESSION_IDENTITY_CACHE_TTL_MS = 30_000;
const SESSION_IDENTITY_CACHE_MAX_ENTRIES = 32;
const ACTIVE_SESSIONS_CACHE_TTL_MS = 30_000;
const ACTIVE_SESSIONS_CACHE_MAX_ENTRIES = 8;
const RESOLVED_SESSION_CACHE_TTL_MS = 30_000;
const RESOLVED_SESSION_CACHE_MAX_ENTRIES = 64;
const SESSION_INVALIDATION_EVENTS = [
  'session.created',
  'session.updated',
  'session.status.updated',
  'session.deleted',
] as const;
/** System events that can change the active-session roster membership. */
const ROSTER_INVALIDATION_SYSTEM_EVENTS = new Set([
  'sessions.list',
  'sessions.heartbeat',
  'cli.connected',
  'cli.disconnected',
]);

const skipBatchOptions = { context: { skipBatch: true } } as const;

type TrpcClient = ReturnType<typeof createTRPCClient<MobileRouter>>;

/** Shape of the paged `getSessionMessagesPage` query result. */
type SessionMessagesPageResult = Awaited<
  ReturnType<TrpcClient['cliSessionsV2']['getSessionMessagesPage']['query']>
>;
/** Shape of the `activeSessions.list` query result used for liveness rechecks. */
type ActiveSessionsResult = Awaited<ReturnType<TrpcClient['activeSessions']['list']['query']>>;

const stringSchema = z.string();

function pollingBackoffDelayMs(attempt: number): number {
  const exponent = Math.min(attempt, 10);
  return Math.min(FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS * 2 ** exponent, POLLING_BACKOFF_MAX_MS);
}

interface ExpiringEntry {
  readonly expiresAt: number;
}

interface BoundedCacheEntry<TKey, TValue> {
  readonly cache: Map<TKey, TValue>;
  readonly key: TKey;
  readonly value: TValue;
  readonly maxEntries: number;
}

function readFreshCacheEntry<TKey, TValue extends ExpiringEntry>(
  cache: Map<TKey, TValue>,
  key: TKey
): TValue | undefined {
  const entry = cache.get(key);
  if (entry === undefined) {
    return undefined;
  }
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }
  return entry;
}

function setBoundedCacheEntry<TKey, TValue>({
  cache,
  key,
  value,
  maxEntries,
}: BoundedCacheEntry<TKey, TValue>): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
}

interface SessionIdentityCacheEntry extends ExpiringEntry {
  readonly cloudAgentSessionId: string | null;
}

interface CachedQueryFreshnessOptions {
  readonly freshSince?: number;
}

function normalizeCloudAgentSessionId(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && value !== '' ? value : null;
}

interface ActiveSessionsCacheEntry extends ExpiringEntry {
  readonly value: ActiveSessionsResult;
}

interface ResolvedSessionCacheEntry extends ExpiringEntry {
  readonly result: ResolvedSession;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value instanceof Object;
}

function asString(value: unknown): string | undefined {
  const result = stringSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

function isPromiseLike<TValue>(value: TValue | Promise<TValue>): value is Promise<TValue> {
  return value instanceof Object && 'then' in value;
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
    checkSessionWorking,
    queryPage,
    signal,
  }: {
    queryPage: () => Promise<SessionMessagesPageResult>;
    checkSessionWorking: () => Promise<boolean>;
    signal?: AbortSignal | undefined;
  }
): Promise<SessionMessagesPageResult> {
  let result = initialResult;
  let elapsedMs = 0;
  let nextRecheckElapsedMs = ACTIVE_HISTORY_RECHECK_WAIT_MS;
  for (let attempt = 0; elapsedMs < ACTIVE_HISTORY_MAX_WAIT_MS; attempt += 1) {
    signal?.throwIfAborted();
    const delayMs = Math.min(
      pollingBackoffDelayMs(attempt),
      ACTIVE_HISTORY_MAX_WAIT_MS - elapsedMs
    );
    // eslint-disable-next-line no-await-in-loop -- retry persistence after a backoff delay
    await defaultFetchSessionSleep(delayMs, signal);
    elapsedMs += delayMs;
    signal?.throwIfAborted();
    // eslint-disable-next-line no-await-in-loop -- retries must observe ordered history
    result = await queryPage();
    signal?.throwIfAborted();
    if (!isPageWithoutPersistedMessages(pageHistory(result)) || hasWatermarkEventId(result)) {
      return result;
    }
    if (elapsedMs >= nextRecheckElapsedMs) {
      nextRecheckElapsedMs = elapsedMs + ACTIVE_HISTORY_RECHECK_WAIT_MS;
      // eslint-disable-next-line no-await-in-loop -- ordered liveness recheck between retries
      const working = await checkSessionWorking();
      signal?.throwIfAborted();
      if (!working) {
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
  let elapsedMs = 0;
  for (let attempt = 0; elapsedMs < ACTIVE_HISTORY_END_GRACE_WAIT_MS; attempt += 1) {
    signal?.throwIfAborted();
    const delayMs = Math.min(
      pollingBackoffDelayMs(attempt),
      ACTIVE_HISTORY_END_GRACE_WAIT_MS - elapsedMs
    );
    // eslint-disable-next-line no-await-in-loop -- bounded grace reads after turn end
    await defaultFetchSessionSleep(delayMs, signal);
    elapsedMs += delayMs;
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
 * bounded probe re-checks single-session liveness for the grace window: the
 * session becomes busy → run the full active-history retry; the session stays
 * stably idle (or stays absent) for the whole window → resolve the empty page.
 * A rejected liveness read leaves the working state unknown, so the empty page
 * resolves without the probe. It re-reads liveness only; the history page is
 * not re-read here, so an inactive session still resolves its empty page
 * without a page retry.
 */
async function readActiveHistoryWithLivenessGrace(
  initialResult: SessionMessagesPageResult,
  {
    checkSessionWorking,
    queryPage,
    signal,
  }: {
    checkSessionWorking: () => Promise<boolean>;
    queryPage: () => Promise<SessionMessagesPageResult>;
    signal?: AbortSignal | undefined;
  }
): Promise<SessionMessagesPageResult> {
  let elapsedMs = 0;
  for (let attempt = 0; elapsedMs < ACTIVE_HISTORY_LIVENESS_GRACE_WAIT_MS; attempt += 1) {
    signal?.throwIfAborted();
    const delayMs = Math.min(
      pollingBackoffDelayMs(attempt),
      ACTIVE_HISTORY_LIVENESS_GRACE_WAIT_MS - elapsedMs
    );
    // eslint-disable-next-line no-await-in-loop -- bounded liveness re-reads before latching empty
    await defaultFetchSessionSleep(delayMs, signal);
    elapsedMs += delayMs;
    signal?.throwIfAborted();
    /*
     * A rejected grace liveness read leaves the session's working state
     * unknown. Resolve the original empty page without the probe, matching
     * the rejected initial probe behavior, instead of letting the probe
     * rejection block the transcript.
     */
    // eslint-disable-next-line no-await-in-loop -- bounded liveness re-reads before latching empty
    const working = await checkSessionWorking().catch((error: unknown) => {
      if (signal?.aborted === true) {
        throw error;
      }
      return null;
    });
    signal?.throwIfAborted();
    if (working === null) {
      return initialResult;
    }
    if (working) {
      return readActiveHistoryWithRetry(initialResult, {
        checkSessionWorking,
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

interface CloudSessionLivenessRow {
  readonly cloud_agent_session_id?: string | null;
  readonly status?: string | null;
  readonly latest_run_status?: string | null;
}

/**
 * Only these lifecycle states mean a single session is actively working.
 * `cli_sessions_v2.get` returns rows in any terminal state, so treating every
 * non-`idle` status as working would keep polling an empty page for a
 * completed/failed/stopped session until the retry budget expires.
 */
const ACTIVE_CLI_SESSION_STATUSES = new Set(['busy', 'retry', 'question', 'permission']);
const ACTIVE_CLOUD_RUN_STATUSES = new Set(['queued', 'accepted']);

function isCloudSessionWorking(row: CloudSessionLivenessRow): boolean {
  if (
    row.status !== null &&
    row.status !== undefined &&
    ACTIVE_CLI_SESSION_STATUSES.has(row.status)
  ) {
    return true;
  }
  return (
    row.latest_run_status !== null &&
    row.latest_run_status !== undefined &&
    ACTIVE_CLOUD_RUN_STATUSES.has(row.latest_run_status)
  );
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
 * transport replays every stored event from that watermark, so the snapshot
 * (and the session switch) is not held for up to `ACTIVE_HISTORY_MAX_RETRIES`
 * seconds while the page stays empty for the whole turn. Without a watermark
 * there is no transport replay path, so the bounded history recovery keeps
 * reading until the page carries the persisted messages or the session stops
 * running. The liveness-grace recovery still runs for a session that is not
 * yet confirmed working and turns busy within the liveness window, where
 * persistence typically catches up quickly.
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
    readCloudAgentSessionHint?: () =>
      | Promise<string | null | undefined>
      | string
      | null
      | undefined;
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
  const queryCloudLivenessRow = (): Promise<CloudSessionLivenessRow> => {
    const input = { session_id: kiloSessionId };
    return signal === undefined
      ? trpcClient.cliSessionsV2.get.query(input)
      : trpcClient.cliSessionsV2.get.query(input, { signal });
  };
  /*
   * Resolve the session's liveness transport once per snapshot read. A
   * WebSocket session event can clear the manager caches mid-poll, and a deep
   * link / spawned session may open without any cached identity at all, so
   * re-reading the hint per probe could silently fall through to the CLI-only
   * active-sessions roster for a running Cloud Agent session and stop recovery
   * early. When identity is unknown, probe the targeted single-session row
   * once — it carries `cloud_agent_session_id` alongside the liveness fields.
   */
  let livenessMode: 'cloud' | 'cli' | null = null;
  let pendingCloudRow: CloudSessionLivenessRow | null = null;
  const checkSessionWorking = async (): Promise<boolean> => {
    if (livenessMode === null) {
      const rawHint = options.readCloudAgentSessionHint?.();
      const cloudAgentSessionHint = isPromiseLike(rawHint) ? await rawHint : rawHint;
      if (
        cloudAgentSessionHint !== undefined &&
        cloudAgentSessionHint !== null &&
        cloudAgentSessionHint !== ''
      ) {
        livenessMode = 'cloud';
      } else if (cloudAgentSessionHint === null) {
        livenessMode = 'cli';
      } else {
        const row = await queryCloudLivenessRow();
        if (
          row.cloud_agent_session_id !== null &&
          row.cloud_agent_session_id !== undefined &&
          row.cloud_agent_session_id !== ''
        ) {
          pendingCloudRow = row;
          livenessMode = 'cloud';
        } else {
          livenessMode = 'cli';
        }
      }
    }
    if (livenessMode === 'cloud') {
      const row = pendingCloudRow ?? (await queryCloudLivenessRow());
      pendingCloudRow = null;
      return isCloudSessionWorking(row);
    }
    const input = { organizationId: options.organizationId };
    const active =
      signal === undefined
        ? await trpcClient.activeSessions.list.query(input)
        : await trpcClient.activeSessions.list.query(input, { signal });
    return active.sessions.some(
      session => session.id === kiloSessionId && session.status !== 'idle'
    );
  };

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
     * seeds its first WebSocket connect from that watermark, so every stored
     * event replays and the persisted transcript renders without the page
     * retry. Without a watermark there is no replay path — the already
     * persisted messages would stay invisible — so the bounded history
     * recovery keeps reading until the page carries them or the session stops
     * running.
     *
     * A session that is not confirmed working gets the bounded liveness
     * probe: it re-checks single-session liveness over the grace window and
     * runs the bounded history recovery when the session becomes busy; a
     * stably idle or absent session resolves the empty page when the window
     * expires. A rejected liveness read leaves the working state unknown, so
     * the empty page is resolved without the probe.
     */
    let working: boolean | null = null;
    try {
      working = await checkSessionWorking();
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
    if (working === false) {
      result = await readActiveHistoryWithLivenessGrace(result, {
        checkSessionWorking,
        queryPage,
        signal,
      });
      signal?.throwIfAborted();
    } else if (working === true) {
      result = await readActiveHistoryWithRetry(result, {
        checkSessionWorking,
        queryPage,
        signal,
      });
      signal?.throwIfAborted();
    }
  }

  const history = pageHistory(result);
  /*
   * Forward the event-log watermark from the tRPC result. The transport
   * seeds its first WebSocket connect's `fromId` from the page watermark: a
   * present watermark makes the DO replay every stored event, closing the
   * gap between the page snapshot and the live stream when session-ingest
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
  /**
   * Optional fresh React Query readers wired by the sidepanel provider. Cached
   * identities only choose a transport/avoid redundant reads; `fetchSession`
   * and `fetchSnapshotPage` remain authoritative.
   */
  readCachedCloudSessionId?: (
    kiloSessionId: KiloSessionId,
    options?: CachedQueryFreshnessOptions
  ) => string | null | undefined | Promise<string | null | undefined>;
  readCachedActiveSessions?: (
    organizationId: string | null,
    options?: CachedQueryFreshnessOptions
  ) => ActiveSessionsResult | null | undefined | Promise<ActiveSessionsResult | null | undefined>;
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
  readCachedCloudSessionId,
  readCachedActiveSessions,
}: Readonly<CreateExtensionAgentSessionManagerOptions>): SessionManager {
  const sessionIdentityCache = new Map<KiloSessionId, SessionIdentityCacheEntry>();
  const activeSessionsCache = new Map<string, ActiveSessionsCacheEntry>();
  const resolvedSessionCache = new Map<KiloSessionId, ResolvedSessionCacheEntry>();
  const eventUnsubscribers: (() => void)[] = [];
  const activeSessionsCacheKey = organizationId ?? '__personal__';
  // Fence cache writes from reads that started before an invalidation.
  let cacheGeneration = 0;
  let rosterGeneration = 0;
  let sessionCacheInvalidatedAt = 0;
  let rosterCacheInvalidatedAt = 0;

  const clearCaches = (): void => {
    const invalidatedAt = Date.now();
    cacheGeneration += 1;
    rosterGeneration += 1;
    sessionIdentityCache.clear();
    activeSessionsCache.clear();
    resolvedSessionCache.clear();
    sessionCacheInvalidatedAt = invalidatedAt;
    rosterCacheInvalidatedAt = invalidatedAt;
  };

  const invalidateActiveSessionsCache = (): void => {
    rosterGeneration += 1;
    activeSessionsCache.clear();
    rosterCacheInvalidatedAt = Date.now();
  };

  const rememberSessionIdentity = (
    kiloSessionId: KiloSessionId,
    cloudAgentSessionId: string | null,
    generation: number
  ): void => {
    if (cacheGeneration !== generation) {
      return;
    }
    setBoundedCacheEntry({
      cache: sessionIdentityCache,
      key: kiloSessionId,
      maxEntries: SESSION_IDENTITY_CACHE_MAX_ENTRIES,
      value: {
        cloudAgentSessionId,
        expiresAt: Date.now() + SESSION_IDENTITY_CACHE_TTL_MS,
      },
    });
  };

  const rememberResolvedSession = (
    kiloSessionId: KiloSessionId,
    result: ResolvedSession,
    generation: number
  ): void => {
    if (cacheGeneration !== generation) {
      return;
    }
    setBoundedCacheEntry({
      cache: resolvedSessionCache,
      key: kiloSessionId,
      maxEntries: RESOLVED_SESSION_CACHE_MAX_ENTRIES,
      value: { expiresAt: Date.now() + RESOLVED_SESSION_CACHE_TTL_MS, result },
    });
  };

  const awaitExternalCloudSessionId = async (
    rawHint: Promise<string | null | undefined>,
    generation: number
  ): Promise<string | undefined> => {
    const value = await rawHint;
    return cacheGeneration === generation
      ? (normalizeCloudAgentSessionId(value) ?? undefined)
      : undefined;
  };

  const readExternalCloudSessionId = (
    kiloSessionId: KiloSessionId
  ): string | undefined | Promise<string | undefined> => {
    if (readCachedCloudSessionId === undefined) {
      return undefined;
    }
    const generation = cacheGeneration;
    const rawHint =
      sessionCacheInvalidatedAt === 0
        ? readCachedCloudSessionId(kiloSessionId)
        : readCachedCloudSessionId(kiloSessionId, { freshSince: sessionCacheInvalidatedAt });
    if (isPromiseLike(rawHint)) {
      return awaitExternalCloudSessionId(rawHint, generation);
    }
    /*
     * A cached null history column is not proof of a local CLI session:
     * hosted Cloud Agent rows can carry null while the manifest holds the runtime id.
     */
    return normalizeCloudAgentSessionId(rawHint) ?? undefined;
  };

  const readCachedCloudSessionHint = (
    kiloSessionId: KiloSessionId
  ): string | null | undefined | Promise<string | null | undefined> => {
    const resolved = readFreshCacheEntry(resolvedSessionCache, kiloSessionId);
    if (resolved !== undefined) {
      return resolved.result.type === 'cloud-agent' ? resolved.result.cloudAgentSessionId : null;
    }
    const identity = readFreshCacheEntry(sessionIdentityCache, kiloSessionId);
    if (identity !== undefined) {
      return identity.cloudAgentSessionId;
    }
    return readExternalCloudSessionId(kiloSessionId);
  };

  const fetchActiveSessionsForResolution = async (): Promise<ActiveSessionsResult> => {
    if (readCachedActiveSessions !== undefined) {
      const externalGeneration = rosterGeneration;
      // A session or roster event clears the manager caches.
      // External React Query data may predate that event, so require data refreshed afterward.
      const rawCachedActiveSessions = readCachedActiveSessions(
        organizationId,
        rosterCacheInvalidatedAt === 0 ? undefined : { freshSince: rosterCacheInvalidatedAt }
      );
      const cached = isPromiseLike(rawCachedActiveSessions)
        ? await rawCachedActiveSessions
        : rawCachedActiveSessions;
      if (cached !== undefined && cached !== null && rosterGeneration === externalGeneration) {
        return cached;
      }
    }
    const cachedEntry = readFreshCacheEntry(activeSessionsCache, activeSessionsCacheKey);
    if (cachedEntry !== undefined) {
      return cachedEntry.value;
    }
    const queryGeneration = rosterGeneration;
    try {
      const input = { organizationId };
      const active = await trpcClient.activeSessions.list.query(input);
      if (rosterGeneration === queryGeneration) {
        setBoundedCacheEntry({
          cache: activeSessionsCache,
          key: activeSessionsCacheKey,
          maxEntries: ACTIVE_SESSIONS_CACHE_MAX_ENTRIES,
          value: { expiresAt: Date.now() + ACTIVE_SESSIONS_CACHE_TTL_MS, value: active },
        });
      }
      return active;
    } catch (error) {
      if (rosterGeneration === queryGeneration) {
        activeSessionsCache.clear();
      }
      throw error;
    }
  };

  const subscribeToSessionInvalidation = (): void => {
    for (const event of SESSION_INVALIDATION_EVENTS) {
      // Call through the connection so the method keeps its receiver.
      eventUnsubscribers.push(userWebConnection.onSessionEvent(event, clearCaches));
    }
  };

  const subscribeToRosterInvalidation = (): void => {
    eventUnsubscribers.push(
      userWebConnection.onSystemEvent(event => {
        if (ROSTER_INVALIDATION_SYSTEM_EVENTS.has(event.event)) {
          invalidateActiveSessionsCache();
        }
      })
    );
    eventUnsubscribers.push(
      userWebConnection.onConnectionChange(() => {
        invalidateActiveSessionsCache();
      })
    );
  };

  subscribeToSessionInvalidation();
  subscribeToRosterInvalidation();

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
      const generation = cacheGeneration;
      const sessionResult = await fetchSessionWithNotFoundRetry(kiloSessionId, {
        query: id => trpcClient.cliSessionsV2.getWithRuntimeState.query({ session_id: id }),
      }).catch((error: unknown) => {
        if (cacheGeneration === generation) {
          sessionIdentityCache.delete(kiloSessionId);
        }
        throw error;
      });
      rememberSessionIdentity(
        kiloSessionId,
        normalizeCloudAgentSessionId(sessionResult.cloud_agent_session_id),
        generation
      );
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

    fetchSnapshotPage: (kiloSessionId, options) =>
      fetchExtensionSessionSnapshotPage(trpcClient, kiloSessionId, {
        ...options,
        organizationId,
        readCloudAgentSessionHint: () => readCachedCloudSessionHint(kiloSessionId),
      }),

    getTicket: async (
      sessionId: CloudAgentSessionId
    ): Promise<{ ticket: string; expiresAt: number }> => {
      const token = await getToken('kilo-api:cloud-agent.sessions.read');
      const body = {
        cloudAgentSessionId: sessionId,
        ...(organizationId === null ? {} : { organizationId }),
      };
      const response = await fetch(`${apiBaseUrl}/api/cloud-agent-next/sessions/stream-ticket`, {
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          ...(token === undefined || token === '' ? {} : { Authorization: `Bearer ${token}` }),
        },
        method: 'POST',
      });
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- fetch json is untyped
      const data = (await response.json()) as {
        ticket?: string;
        expiresAt?: number;
        error?: string;
      };
      if (!response.ok) {
        throw new Error(data.error ?? 'Failed to get stream ticket');
      }
      if (data.ticket === undefined) {
        throw new Error('Missing ticket in stream-ticket response');
      }
      if (data.expiresAt === undefined) {
        throw new Error('Missing expiresAt in stream-ticket response');
      }
      return { expiresAt: data.expiresAt, ticket: data.ticket };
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
      const externalGeneration = cacheGeneration;
      const rawCachedCloudSessionId = readExternalCloudSessionId(kiloSessionId);
      const cachedCloudAgentSessionId = isPromiseLike(rawCachedCloudSessionId)
        ? await rawCachedCloudSessionId
        : rawCachedCloudSessionId;
      if (cacheGeneration === externalGeneration && cachedCloudAgentSessionId !== undefined) {
        const resolved: ResolvedSession = {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
          cloudAgentSessionId: cachedCloudAgentSessionId as CloudAgentSessionId,
          kiloSessionId,
          type: 'cloud-agent',
        };
        rememberResolvedSession(kiloSessionId, resolved, externalGeneration);
        return resolved;
      }

      /*
       * A cached null history column is not proof of a local CLI session:
       * hosted Cloud Agent rows can carry null while the manifest supplies the
       * runtime id. Query hosted-aware `cliSessionsV2.get` so retired hosted
       * rows fall back to Session Sync and `workspace_*` opens avoid an unused
       * runtime-state DO read.
       */
      const identityGeneration = cacheGeneration;
      const cachedIdentity = readFreshCacheEntry(sessionIdentityCache, kiloSessionId);
      let cloudAgentSessionId = cachedIdentity?.cloudAgentSessionId ?? null;
      if (cachedIdentity === undefined) {
        try {
          const session = await trpcClient.cliSessionsV2.get.query({
            session_id: kiloSessionId,
          });
          cloudAgentSessionId = normalizeCloudAgentSessionId(session.cloud_agent_session_id);
          rememberSessionIdentity(kiloSessionId, cloudAgentSessionId, identityGeneration);
        } catch (error) {
          if (cacheGeneration === identityGeneration) {
            sessionIdentityCache.delete(kiloSessionId);
            resolvedSessionCache.delete(kiloSessionId);
          }
          throw error;
        }
      }

      if (cloudAgentSessionId !== null) {
        const resolved: ResolvedSession = {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- server-validated branded string
          cloudAgentSessionId: cloudAgentSessionId as CloudAgentSessionId,
          kiloSessionId,
          type: 'cloud-agent',
        };
        rememberResolvedSession(kiloSessionId, resolved, identityGeneration);
        return resolved;
      }

      const activeRosterGeneration = rosterGeneration;
      const active = await fetchActiveSessionsForResolution().catch((error: unknown) => {
        if (cacheGeneration === identityGeneration) {
          resolvedSessionCache.delete(kiloSessionId);
        }
        throw error;
      });
      const activeSession = active.sessions.find(item => item.id === kiloSessionId);
      const resolved: ResolvedSession = activeSession
        ? {
            kiloSessionId,
            type: 'remote',
            ...(activeSession.capabilities ? { capabilities: activeSession.capabilities } : {}),
          }
        : { kiloSessionId, type: 'read-only' };
      if (rosterGeneration === activeRosterGeneration) {
        rememberResolvedSession(kiloSessionId, resolved, identityGeneration);
      }
      return resolved;
    },

    spawnedSessionOpen: { graceMs: 20_000, maxAttempts: 13, retryDelayMs: 1500 },
    store,
    userWebConnection,
    websocketBaseUrl: getCloudAgentWsUrl(),
  });

  const destroyManager = manager.destroy.bind(manager);
  manager.destroy = () => {
    clearCaches();
    for (const unsubscribe of eventUnsubscribers) {
      unsubscribe();
    }
    eventUnsubscribers.length = 0;
    destroyManager();
  };
  return manager;
}
