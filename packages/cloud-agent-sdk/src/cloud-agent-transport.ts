/**
 * Cloud Agent transport — wraps createConnection to normalize raw wire events
 * and route them to separate chat/service sinks via the Transport interface.
 *
 * Snapshots seed the transcript; WebSocket replay closes the snapshot gap while
 * service-state notifications are batched until bootstrap completes.
 */
import type { ToolDisplayMode } from './tool-detail-marker';
import { createAgentBoardReader } from './agent-board';
import { createBackgroundActivityReader } from './background-activity';
import { setBounded } from './bounded-map';
import { SNAPSHOT_READ_BASE_DELAY_MS, SNAPSHOT_READ_MAX_RETRIES } from './limits';
import { createConnection, type Connection } from './cloud-agent-connection';
import type { ConnectionLifecycleHooks, WebSocketHeaders } from './base-connection';
import { isChatEvent, type NormalizedEvent } from './normalizer';
import { createConversationSourceReader } from './conversation-source';
import type { CloudAgentEvent } from './cloud-conversation-schemas';
import type { CloudSessionSnapshotPage } from './types';
import type { ServiceEvent } from './normalizer';
import {
  isSessionSnapshotFailure,
  replaySnapshotPage,
  replayStoredMessages,
  SESSION_HISTORY_UNAVAILABLE_MESSAGE,
  sessionSnapshotFailureMessage,
  type SessionSnapshotFailure,
  type SessionSnapshotFailureKind,
  snapshotPageFromSnapshot,
} from './snapshot-page';
import {
  cloudMessageInfoSchema,
  cloudMessagePartSchema,
  cloudSessionMessagesPageSchema,
  customerBillingFailureSchema,
} from './schemas';
import type {
  CloudAgentSessionId,
  KiloSessionId,
  QueuedMessageSnapshot,
  SessionSnapshot,
  SessionSnapshotPage,
  SessionSnapshotPageOutcome,
} from './types';
import type {
  CloudAgentApi,
  CloudAgentSendPayload,
  CloudAgentStreamTicketResult,
  TransportFactory,
  TransportSendPayload,
  TransportSink,
} from './transport';

function normalizeCloudAgentPayload(payload: TransportSendPayload): CloudAgentSendPayload {
  if (payload.type === 'command') {
    if (payload.model && payload.model.providerID !== 'kilo') {
      throw new Error('Cloud Agent only supports Kilo models');
    }
    return {
      type: 'command',
      command: payload.command,
      arguments: payload.arguments,
      ...(payload.mode ? { mode: payload.mode } : {}),
      ...(payload.model ? { model: payload.model.modelID } : {}),
      ...(payload.variant ? { variant: payload.variant } : {}),
    };
  }
  if (!payload.mode) throw new Error('Cloud Agent mode is required');
  if (!payload.model) throw new Error('Cloud Agent model is required');
  if (payload.model.providerID !== 'kilo') {
    throw new Error('Cloud Agent only supports Kilo models');
  }

  return {
    type: 'prompt',
    prompt: payload.prompt,
    mode: payload.mode,
    model: payload.model.modelID,
    ...(payload.variant ? { variant: payload.variant } : {}),
  };
}

type CloudAgentTransportConfig = {
  sessionId: CloudAgentSessionId;
  kiloSessionId: KiloSessionId;
  api: CloudAgentApi;
  getTicket: (
    sessionId: CloudAgentSessionId
  ) => CloudAgentStreamTicketResult | Promise<CloudAgentStreamTicketResult>;
  fetchSnapshot?: ((kiloSessionId: KiloSessionId) => Promise<SessionSnapshot>) | undefined;
  fetchCloudSnapshotPage?:
    | ((
        sessionId: CloudAgentSessionId,
        options: { cursor?: string; limit?: number; kiloSessionId?: string }
      ) => Promise<unknown>)
    | undefined;
  /**
   * Page-aware root snapshot fetch. When provided, the transport uses it for
   * its initial bounded read (newest 50) instead of `fetchSnapshot`, and for
   * any reconnect snapshot replays. The transport calls `onInitialPageLoaded`
   * after a successful initial read so the manager can record the cursor.
   *
   * `null` represents an access-not-found outcome (worker returns 404).
   */
  fetchSnapshotPage?: (
    kiloSessionId: KiloSessionId,
    options: { cursor?: string }
  ) => Promise<SessionSnapshotPageOutcome | null>;
  /** An independently authorized read started while session metadata was loading. */
  initialSnapshotRead?: Promise<SnapshotRead> | undefined;
  /** Called after a successful initial bounded page read. */
  onInitialPageLoaded?: ((page: SessionSnapshotPage) => void) | undefined;
  websocketBaseUrl: string;
  onError?: ((message: string, failure?: SessionSnapshotFailure) => void) | undefined;
  lifecycleHooks?: ConnectionLifecycleHooks | undefined;
  websocketHeaders?: WebSocketHeaders | undefined;
  /**
   * `preview` asks historical replay for the same bounded tool projection as
   * history pages. Live events always carry complete data.
   */
  toolDisplay?: ToolDisplayMode | undefined;
};

/** One settled snapshot read. Reads never reject; a failure is a value. */
type SnapshotRead =
  | { kind: 'page'; page: SessionSnapshotPage }
  | { kind: 'typed'; outcome: { kind: SessionSnapshotFailureKind } }
  | { kind: 'missing' }
  | { kind: 'rejected'; error: unknown };

async function readCloudSnapshotPage(
  fetchPage: NonNullable<CloudAgentTransportConfig['fetchCloudSnapshotPage']>,
  sessionId: CloudAgentSessionId
): Promise<SnapshotRead> {
  let payload: unknown;
  try {
    payload = await fetchPage(sessionId, {});
  } catch (error) {
    return { kind: 'rejected', error };
  }
  // A hook can report the typed failure itself instead of a page. Carry that
  // machine kind through, so a retryable or terminal read keeps its class.
  if (isSessionSnapshotFailure(payload)) return { kind: 'typed', outcome: payload };
  // A page that fails the schema is terminal: a retry replays the same
  // persisted page, and its validation text is not a user-facing message.
  // The schema's transform can also throw (a session-identity mismatch), and
  // safeParse does not convert a transform throw into a failure result.
  let parsed: { success: true; data: CloudSessionSnapshotPage | null } | { success: false };
  try {
    parsed = cloudSessionMessagesPageSchema.safeParse(payload);
  } catch {
    return { kind: 'typed', outcome: sessionSnapshotFailureMessage('invalid_data') };
  }
  if (!parsed.success) {
    return { kind: 'typed', outcome: sessionSnapshotFailureMessage('invalid_data') };
  }
  return parsed.data === null ? { kind: 'missing' } : { kind: 'page', page: parsed.data };
}

function snapshotReadFailureMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return SESSION_HISTORY_UNAVAILABLE_MESSAGE;
}
const MAX_EVENT_VERSIONS = 2048;
const MAX_SESSION_INFO_VERSIONS = 1024;

function createCloudAgentTransport(config: CloudAgentTransportConfig): TransportFactory {
  const websocketBaseUrl = config.websocketBaseUrl;
  const workspaceSession = config.sessionId.startsWith('workspace_');
  if (workspaceSession && !config.fetchCloudSnapshotPage) {
    throw new Error('Cloud Agent workspace sessions require fetchCloudSnapshotPage');
  }

  return (sink: TransportSink) => {
    const sources = createConversationSourceReader();
    let connection: Connection | null = null;
    let lifecycleGeneration = 0;
    let stoppedReceived = false;
    let replaying = true;
    let awaitingConnectedSnapshot = true;
    // Last persisted event id seen on the wire (eventId 0 is the synthetic
    // sentinel). Used as a replay cursor on reconnect: the DO replays every
    // stored event after it, so content produced while the socket was dead is
    // re-delivered in order instead of being left to snapshot freshness.
    let lastEventId: number | null = null;
    // True once the manager has been handed an initial page, so a reconnect
    // catch-up can tell whether its page is still the session's only seed.
    let initialPageRecorded = false;
    // Pending bounded retry of a failed snapshot read, and whether this failure
    // episode already reached the error callback (one report per episode).
    let snapshotRetryTimer: ReturnType<typeof setTimeout> | null = null;
    let snapshotFailureReported = false;
    // A replay gap the server reported: events after the client cursor were
    // pruned, so a fresh snapshot page is the only way to reconcile cached
    // rows (a stuck running part whose terminal update was pruned, for one).
    // This episode is deliberately independent of the snapshot catch-up: its
    // timer and reads are not cancelled by an ordinary reconnect, and only a
    // successful reconcile (or a terminal failure, or destroy) ends it.
    let replayGapPending = false;
    let replayGapInFlight = false;
    let replayGapRetryTimer: ReturnType<typeof setTimeout> | null = null;
    // Bumped whenever a snapshot catch-up is superseded (connect, disconnect,
    // reconnect, destroy). A read dispatched under an older epoch is dropped
    // when it settles, so it cannot replay a page over newer live state.
    let snapshotCatchUpEpoch = 0;
    let initialSnapshotRead = config.initialSnapshotRead;
    let backgroundEnabled = false;
    // True once this connection delivered a live event. The socket's own
    // `connected` snapshot carries the current turns, so from then on a seeded
    // page describes an older moment and must not restate them.
    let liveEventsDelivered = false;
    const readActivity = config.api.getBackgroundActivity;
    const background = readActivity
      ? createBackgroundActivityReader({
          sessionID: config.kiloSessionId,
          read: signal => readActivity({ sessionId: config.sessionId, signal }),
          publish: state => sink.onServiceEvent({ type: 'background.activity', state }),
        })
      : undefined;
    const readBoard = config.api.getAgentBoard;
    const board = readBoard
      ? createAgentBoardReader({
          ownerSessionID: config.kiloSessionId,
          read: signal => readBoard({ sessionId: config.sessionId, signal }),
          publish: state => sink.onServiceEvent({ type: 'agent-board.state', state }),
        })
      : undefined;
    const liveReads = {
      start() {
        background?.start();
        board?.start();
      },
      stop() {
        background?.stop();
        board?.stop();
      },
    };
    // True while the connection is live and the route permits background
    // reads. `backgroundEnabled` alone cannot express it: the readers also
    // have to stay down while the socket is disconnected and while the route
    // is preparing or errored, and a v2 page can land long after the connect
    // hooks ran.
    let liveReadsShouldRun = false;

    /** The one place "this session is v2" is recorded. */
    function enableBackgroundActivity(): void {
      if (backgroundEnabled) return;
      backgroundEnabled = true;
      applyLiveReadState();
    }

    function applyLiveReadState(): void {
      if (!backgroundEnabled) return; // v1 sessions never publish activity
      if (liveReadsShouldRun) liveReads.start();
      else liveReads.stop();
    }

    /**
     * Supersede the pending snapshot catch-up: clear the retry timer and
     * invalidate any read it already dispatched. Reconnect, connect,
     * disconnect, and destroy all cancel, so catch-up always restarts from the
     * newest connection's own cursor.
     */
    function cancelSnapshotRetry(): boolean {
      const wasScheduled = snapshotRetryTimer !== null;
      clearTimeout(snapshotRetryTimer ?? undefined);
      snapshotRetryTimer = null;
      snapshotFailureReported = false;
      // Invalidate catch-up reads dispatched earlier: they settle into a void
      // result instead of replaying a page over the new connection's state,
      // and a superseded failure raises no duplicate error report.
      snapshotCatchUpEpoch += 1;
      return wasScheduled;
    }

    function clearReplayGapRetry(): void {
      clearTimeout(replayGapRetryTimer ?? undefined);
      replayGapRetryTimer = null;
    }

    /**
     * One gap-repair read. On success the transport adopts the page's cursor
     * and message order, then hands the page to the session for row
     * reconciliation — never to the replay path, which would emit
     * `session.created` and claim a history replay. Transient failures retry
     * on this episode's own timer; a terminal failure ends the episode and
     * leaves the next connect to repair the gap.
     */
    function dispatchReplayGapRepair(expectedGeneration: number, retry = 0): void {
      if (!replayGapPending || replayGapInFlight) return;
      if (expectedGeneration !== lifecycleGeneration) return;
      clearReplayGapRetry();
      replayGapInFlight = true;
      void readSnapshot().then(read => {
        // A newer connect (or destroy) owns the state now; its own gap, if any,
        // is reconciled by its own read. Do not touch its in-flight flag.
        if (expectedGeneration !== lifecycleGeneration) return;
        replayGapInFlight = false;
        if (!replayGapPending) return;
        if (read.kind === 'page') {
          const { page } = read;
          if (workspaceSession && page.updateCursor !== undefined) {
            lastUpdateCursor = Math.max(lastUpdateCursor, page.updateCursor);
          }
          sources.observeProjected(page.messages);
          const version =
            workspaceSession && page.updateCursor !== undefined
              ? { sourceId: config.sessionId, cursor: page.updateCursor }
              : undefined;
          sink.onSnapshotReconcile?.(page, version);
          replayGapPending = false;
          return;
        }
        if (
          read.kind === 'missing' ||
          (read.kind === 'typed' && read.outcome.kind !== 'retryable_failure')
        ) {
          replayGapPending = false;
          return;
        }
        if (retry >= SNAPSHOT_READ_MAX_RETRIES) return;
        replayGapRetryTimer = setTimeout(
          () => {
            replayGapRetryTimer = null;
            dispatchReplayGapRepair(expectedGeneration, retry + 1);
          },
          SNAPSHOT_READ_BASE_DELAY_MS * 2 ** retry
        );
      });
    }
    let lastUpdateCursor = 0;
    const eventVersions = new Map<number, number>();
    const sessionInfoVersions = new Map<string, number>();

    function deliverEvent(
      raw: CloudAgentEvent,
      event: NormalizedEvent,
      sourceVersion: 'v1' | 'v2'
    ): void {
      if (event.type === 'background.invalidated') {
        background?.invalidate();
        return;
      }
      if (event.type === 'agent-board.invalidated') {
        board?.invalidate();
        return;
      }
      if (
        backgroundEnabled &&
        (event.type.startsWith('question.') ||
          event.type.startsWith('permission.') ||
          event.type === 'session.status')
      )
        background?.invalidate();
      if (event.type === 'cloud.status' && event.cloudStatus !== null) {
        if (event.cloudStatus.type === 'preparing' || event.cloudStatus.type === 'error') {
          liveReadsShouldRun = false;
          applyLiveReadState();
        } else if (event.cloudStatus.type === 'ready') {
          liveReadsShouldRun = true;
          applyLiveReadState();
        }
      }
      if (
        event.type === 'message.part.updated' &&
        event.part.type === 'tool' &&
        event.part.tool.startsWith('background_')
      )
        background?.invalidate();
      if (event.type === 'bootstrap.complete') {
        finishReplay();
        return;
      }
      if (event.type === 'connected') awaitingConnectedSnapshot = false;
      // Pending interactions are restored separately after connected.
      if (
        awaitingConnectedSnapshot &&
        (event.type === 'question.asked' ||
          event.type === 'question.unreadable' ||
          event.type === 'question.replied' ||
          event.type === 'question.rejected' ||
          event.type === 'permission.asked' ||
          event.type === 'permission.unreadable' ||
          event.type === 'permission.replied')
      ) {
        return;
      }

      // Cloud Agent sessions have no command path for accepting or
      // dismissing suggestions, so drop these events before they reach the
      // sink — otherwise the UI would render a card whose buttons throw.
      if (
        event.type === 'suggestion.shown' ||
        event.type === 'suggestion.accepted' ||
        event.type === 'suggestion.dismissed'
      ) {
        return;
      }

      if (event.type === 'stopped') {
        stoppedReceived = true;
      }

      if (isChatEvent(event)) {
        if (!workspaceSession) {
          sink.onChatEvent(event);
          return;
        }
        if (raw.cursor === undefined) return;
        const version = {
          sourceId: config.sessionId,
          eventId: raw.eventId,
          cursor: raw.cursor,
        };
        if (sourceVersion === 'v2') {
          sink.onChatEvent({ ...event, version });
        } else if (event.type === 'message.updated') {
          const info = cloudMessageInfoSchema.safeParse(event.info);
          if (info.success) sink.onChatEvent({ ...event, info: info.data, version });
        } else if (event.type === 'message.part.updated') {
          const part = cloudMessagePartSchema.safeParse(event.part);
          if (part.success) {
            const textOmitted =
              (event.part.type === 'text' || event.part.type === 'reasoning') &&
              !('text' in event.part);
            sink.onChatEvent({
              ...event,
              part: part.data,
              version,
              ...(textOmitted ? { textOmitted: true } : {}),
            });
          }
        } else {
          sink.onChatEvent({ ...event, version });
        }
      } else {
        if (
          workspaceSession &&
          (event.type === 'session.created' || event.type === 'session.updated')
        ) {
          if (raw.cursor === undefined) return;
          const previous = sessionInfoVersions.get(event.info.id);
          if (previous !== undefined && raw.cursor <= previous) return;
          setBounded(sessionInfoVersions, event.info.id, raw.cursor, MAX_SESSION_INFO_VERSIONS);
        }
        sink.onServiceEvent(event);
      }

      if (event.type === 'connected') {
        if (!event.bootstrapPending) finishReplay();
      }
    }

    function startReplay(): void {
      replaying = true;
      awaitingConnectedSnapshot = true;
      stoppedReceived = false;
      sink.onReplayStarted?.();
    }

    function finishReplay(): void {
      if (!replaying) return;
      replaying = false;
      sink.onReplayComplete?.();
    }

    function cancelReplay(): void {
      if (!replaying) return;
      replaying = false;
      stoppedReceived = false;
      sink.onReplayCanceled?.();
    }

    function buildWebsocketUrl(): string {
      const url = new URL('/stream', websocketBaseUrl);
      url.searchParams.set('cloudAgentSessionId', config.sessionId);
      url.searchParams.set('bootstrap', 'true');
      if (config.toolDisplay === 'preview') url.searchParams.set('toolDisplay', 'preview');
      if (workspaceSession) {
        url.searchParams.set('afterCursor', String(lastUpdateCursor));
      } else if (lastEventId !== null) {
        // Reconnect cursor or initial watermark: the DO replays everything
        // after this id — either a live cursor from the wire, or the
        // event-log watermark from the initial bounded page.
        url.searchParams.set('fromId', String(lastEventId));
      } else {
        // No cursor and no watermark: messages are pre-loaded via REST,
        // skip the DO replay.
        url.searchParams.set('replay', 'false');
      }
      return url.toString();
    }

    function closeConnection(mode: 'disconnect' | 'destroy'): void {
      clearReplayGapRetry();
      if (!connection) return;

      if (mode === 'disconnect') {
        connection.disconnect();
      } else {
        connection.destroy();
      }

      connection = null;
    }

    /**
     * Emit the page's completed, failed and pending turns through the service
     * sink exactly as the `connected` snapshot does, so a client that never
     * reaches the socket builds the same pending entries and synthetic rows
     * from the page alone. A socket client's own `connected` snapshot re-sends
     * the same entries, and that duplicate is harmless: `processMessageQueued`
     * and `synthesizeQueuedUserMessage` are idempotent, and `processConnected`
     * clears the non-failed entries before its snapshot re-adds them. A page
     * snapshot carries no retry attempt count, so a failure that is not an
     * interrupt replays as a terminal execution failure.
     */
    function replayQueuedSnapshots(
      queuedMessages: readonly QueuedMessageSnapshot[] | undefined
    ): void {
      for (const queued of queuedMessages ?? []) {
        if (queued.completedAt !== undefined) {
          sink.onServiceEvent({ type: 'cloud.message.completed', messageId: queued.messageId });
          continue;
        }
        const failure = queued.terminalFailure;
        if (failure === undefined) {
          sink.onServiceEvent({
            type: 'cloud.message.queued',
            messageId: queued.messageId,
            content: queued.content,
            createdAt: queued.timestamp,
          });
          // An accepted turn is also the active one; the stream reports the
          // same pair, and the sent event carries the command marker alone.
          if (queued.delivery === 'sent') {
            sink.onServiceEvent({
              type: 'cloud.message.sent',
              messageId: queued.messageId,
              ...(queued.turnType === 'command' ? { turnType: 'command' as const } : {}),
            });
          }
          continue;
        }
        sink.onServiceEvent({
          type: 'cloud.message.queued',
          messageId: queued.messageId,
          content: queued.content,
          createdAt: queued.timestamp,
        });
        const billingFailure =
          failure.billingFailure === undefined
            ? undefined
            : customerBillingFailureSchema.safeParse(failure.billingFailure);
        sink.onServiceEvent({
          type: 'cloud.message.failed',
          messageId: queued.messageId,
          ...(failure.delivery === undefined ? {} : { delivery: failure.delivery }),
          ...(failure.accepted === undefined ? {} : { accepted: failure.accepted }),
          error: failure.error ?? 'Message delivery failed',
          reason:
            failure.status === 'interrupted' || failure.reason === 'interrupted'
              ? 'interrupted'
              : 'execution',
          ...(billingFailure?.success === true ? { billingFailure: billingFailure.data } : {}),
        });
      }
    }

    /**
     * Seed the connection state every snapshot page contributes, whichever path
     * fetched it: the v2 background flag, the workspace update cursor or the
     * event-log watermark, and — for the first page of a connect — the manager's
     * record of it with its completed, pending and failed turns.
     */
    function seedPageState(page: SessionSnapshotPage): void {
      if (page.sourceVersion === 'v2') enableBackgroundActivity();
      // Seed lastEventId from the page's event-log watermark. A present
      // watermark sets the cursor to 0 so the WebSocket connect uses
      // `fromId=0` — the DO replays every stored event, closing the gap when
      // SessionIngest materialization lags behind the event-log high-water
      // mark. A cursor that live events already advanced is never regressed.
      if (workspaceSession && page.updateCursor !== undefined) {
        lastUpdateCursor = Math.max(lastUpdateCursor, page.updateCursor);
      } else if (lastEventId === null && page.watermarkEventId != null) {
        lastEventId = 0;
      }
      // Exactly one page per connect may seed the manager: a reconnect
      // catch-up that lands first wins, and a slower initial retry must not
      // reset the older-pages cursor back to the newest page afterwards.
      if (initialPageRecorded) return;
      initialPageRecorded = true;
      config.onInitialPageLoaded?.(page);
      // The page stands in for the socket only until the socket says anything:
      // once a live event has arrived, its own `connected` snapshot has already
      // carried the current turns, and the page describes a moment that is
      // behind them. Emitting its turns then would re-add a queued badge for a
      // turn the live replay finished, or make a settled turn the active one
      // again.
      if (!liveEventsDelivered) replayQueuedSnapshots(page.queuedMessages);
    }

    function replayInitialPage(page: SessionSnapshotPage): void {
      seedPageState(page);
      // Rows are the only extra step of this path.
      sources.observeProjected(page.messages);
      const version =
        workspaceSession && page.updateCursor !== undefined
          ? { sourceId: config.sessionId, cursor: page.updateCursor }
          : undefined;
      const infoCursor = sessionInfoVersions.get(page.info.id);
      if (!version || infoCursor === undefined || version.cursor >= infoCursor) {
        if (version)
          setBounded(sessionInfoVersions, page.info.id, version.cursor, MAX_SESSION_INFO_VERSIONS);
        replaySnapshotPage(sink, page, version);
      } else {
        replayStoredMessages(page.messages, event => sink.onChatEvent(event), version);
      }
    }

    /**
     * One snapshot read. Never rejects: a failed read is a value the caller
     * reports and retries, so it can never cost the live connection.
     */
    async function readSnapshot(): Promise<SnapshotRead> {
      if (workspaceSession) {
        const fetchPage = config.fetchCloudSnapshotPage;
        if (!fetchPage) {
          return {
            kind: 'rejected',
            error: new Error('Cloud Agent workspace sessions require fetchCloudSnapshotPage'),
          };
        }
        return readCloudSnapshotPage(fetchPage, config.sessionId);
      }
      const fetchPage = config.fetchSnapshotPage;
      if (fetchPage) {
        let outcome: SessionSnapshotPageOutcome | null;
        try {
          outcome = await fetchPage(config.kiloSessionId, {});
        } catch (error) {
          return { kind: 'rejected', error };
        }
        if (outcome === null) return { kind: 'missing' };
        if (outcome.kind === 'success') return { kind: 'page', page: outcome };
        return { kind: 'typed', outcome };
      }
      try {
        if (!config.fetchSnapshot)
          throw new Error('Cloud Agent legacy sessions require fetchSnapshot');
        return {
          kind: 'page',
          page: snapshotPageFromSnapshot(await config.fetchSnapshot(config.kiloSessionId)),
        };
      } catch (error) {
        return { kind: 'rejected', error };
      }
    }

    function reportSnapshotFailure(
      message: string,
      expectedGeneration: number,
      failure?: SessionSnapshotFailure
    ): void {
      if (expectedGeneration !== lifecycleGeneration || snapshotFailureReported) return;
      snapshotFailureReported = true;
      config.onError?.(message, failure);
    }

    /**
     * Handle one settled snapshot read: replay a page, or report a transient
     * failure once per episode while the retry chain keeps running. Returns true
     * when the episode is over, false when the read is worth retrying. A
     * terminal typed failure ends the episode unreported: only the initial read
     * surfaces it, exactly as it did before the retry existed, so a reconnect
     * never raises the session error for history that cannot be loaded at all.
     */
    function applySnapshotRead(
      read: SnapshotRead,
      onPage: (page: SessionSnapshotPage) => void,
      expectedGeneration: number
    ): boolean {
      if (read.kind === 'page') {
        onPage(read.page);
        return true;
      }
      if (read.kind === 'missing') return true;
      if (read.kind === 'typed' && read.outcome.kind !== 'retryable_failure') return true;
      if (read.kind === 'rejected') {
        reportSnapshotFailure(snapshotReadFailureMessage(read.error), expectedGeneration);
        return false;
      }
      const failure = sessionSnapshotFailureMessage(read.outcome.kind);
      reportSnapshotFailure(failure.message, expectedGeneration, failure);
      return false;
    }

    /**
     * Record a superseded snapshot page without replaying its message rows.
     * A reconnect dropped the read that fetched this page, so its rows may be
     * older than the live replay already delivered — but the manager still
     * needs the page's metadata: seeding the first page sets the older-messages
     * cursor. Whether its turns replay is `seedPageState`'s decision, not this
     * path's: they do while no live event has arrived, and they do not once one
     * has, because that replay already carried them.
     */
    function recordInitialPageOnly(page: SessionSnapshotPage): void {
      seedPageState(page);
    }

    /**
     * Settle one catch-up read: drop it when a newer connect or reconnect owns the
     * state, record a superseded page without replaying its rows, or apply it and
     * keep the bounded retry chain alive. This is the one place the generation and
     * episode arbitration of a catch-up read is written.
     */
    function settleCatchUpRead(
      read: SnapshotRead,
      epoch: number,
      expectedGeneration: number,
      onPage: (page: SessionSnapshotPage) => void,
      nextRetry: number
    ): void {
      if (expectedGeneration !== lifecycleGeneration) return;
      if (epoch !== snapshotCatchUpEpoch) {
        if (read.kind === 'page') recordInitialPageOnly(read.page);
        return;
      }
      if (!applySnapshotRead(read, onPage, expectedGeneration)) {
        scheduleSnapshotRetry(onPage, expectedGeneration, nextRetry);
      }
    }

    /**
     * One best-effort page read for a reconnect whose cancel removed a still
     * scheduled catch-up. The reconnect reached only this helper or the
     * no-cursor fallback, so such a read always replays on a cursorless
     * connect; here it is recorded without replaying bounded rows over the
     * reconnect's live socket replay (which this connection owns), and a
     * failed read arms a fresh retry chain.
     */
    function dispatchRetryRead(expectedGeneration: number): void {
      const epoch = snapshotCatchUpEpoch;
      void readSnapshot().then(read => {
        settleCatchUpRead(read, epoch, expectedGeneration, recordInitialPageOnly, 0);
      });
    }

    /**
     * Snapshot catch-up for the no-cursor reconnect fallback: read, replay,
     * and retry as usual. A read that a newer reconnect superseded is dropped
     * before it can replay rows.
     */
    function scheduleSnapshotRetry(
      onPage: (page: SessionSnapshotPage) => void,
      expectedGeneration: number,
      retry: number
    ): void {
      if (retry >= SNAPSHOT_READ_MAX_RETRIES) return;
      clearTimeout(snapshotRetryTimer ?? undefined);
      snapshotRetryTimer = setTimeout(
        () => {
          snapshotRetryTimer = null;
          if (expectedGeneration !== lifecycleGeneration) return;
          const epoch = snapshotCatchUpEpoch;
          void readSnapshot().then(read => {
            // A cancel that raced this read (superseded catch-up) wins: a
            // superseded page is recorded without its rows because its rows
            // may predate the newer live replay, and the chain ends because
            // the superseding connection owns catch-up.
            settleCatchUpRead(read, epoch, expectedGeneration, onPage, retry + 1);
          });
        },
        SNAPSHOT_READ_BASE_DELAY_MS * 2 ** retry
      );
    }

    /**
     * Read the initial bounded page (newest 50) and replay it. The ticket and
     * the read start together, but only a failed ticket stops the connect: a
     * failed read is reported, retried, and the socket opens without it.
     */
    async function fetchAndReplayInitial(
      expectedGeneration: number
    ): Promise<{ ticket: CloudAgentStreamTicketResult } | null> {
      let ticketFailed = false;
      const firstRead = initialSnapshotRead ?? readSnapshot();
      initialSnapshotRead = undefined;
      const [ticket, read] = await Promise.all([
        Promise.resolve(config.getTicket(config.sessionId)).catch(error => {
          ticketFailed = true;
          throw error;
        }),
        firstRead.then(read => {
          // History is independently access-checked. Paint it without waiting for live auth.
          if (!ticketFailed && expectedGeneration === lifecycleGeneration && read.kind === 'page') {
            replayInitialPage(read.page);
          }
          return read;
        }),
      ]);
      if (expectedGeneration !== lifecycleGeneration) return null;
      if (read.kind === 'missing') {
        handleTicketError(new Error('Session not found'), expectedGeneration);
        return null;
      }
      // A terminal typed history failure is reported here, once per open, and
      // still connects: the websocket remains useful for live events.
      if (read.kind === 'typed' && read.outcome.kind !== 'retryable_failure') {
        const failure = sessionSnapshotFailureMessage(read.outcome.kind);
        reportSnapshotFailure(failure.message, expectedGeneration, failure);
      }
      if (!applySnapshotRead(read, () => {}, expectedGeneration)) {
        scheduleSnapshotRetry(replayInitialPage, expectedGeneration, 0);
      }
      return { ticket };
    }

    function connectWebSocket(
      ticket: CloudAgentStreamTicketResult,
      expectedGeneration: number
    ): void {
      if (expectedGeneration !== lifecycleGeneration) return;

      const stoppedEvent: ServiceEvent = { type: 'stopped', reason: 'transport-disconnected' };
      const exhaustedEvent: ServiceEvent = {
        type: 'stopped',
        reason: 'transport-disconnected',
        exhausted: true,
      };
      // The base connection reports exhaustion on both edges. Only the first
      // `true` per connection escalates, so a repeated report never publishes
      // a second terminal stop.
      let exhaustionReported = false;

      const nextConnection = createConnection({
        websocketUrl: buildWebsocketUrl,
        ticket,
        lifecycleHooks: config.lifecycleHooks,
        websocketHeaders: config.websocketHeaders,
        onReconnectExhaustionChange: exhausted => {
          if (expectedGeneration !== lifecycleGeneration) return;
          if (!exhausted) {
            exhaustionReported = false;
            return;
          }
          if (exhaustionReported) return;
          exhaustionReported = true;
          sink.onServiceEvent(exhaustedEvent);
        },
        onEvent: raw => {
          if (expectedGeneration !== lifecycleGeneration || raw.sessionId !== config.sessionId) {
            return;
          }
          if (workspaceSession && raw.cursor !== undefined) {
            lastUpdateCursor = Math.max(lastUpdateCursor, raw.cursor);
            if (raw.eventId > 0) {
              const previous = eventVersions.get(raw.eventId);
              if (previous !== undefined && raw.cursor <= previous) return;
              // Bootstrap ancillary rows need not be cursor-ordered; transcript row guards
              // reject stale payloads even after this recent-event cache evicts them.
              setBounded(eventVersions, raw.eventId, raw.cursor, MAX_EVENT_VERSIONS);
            }
          }
          // Track high-water mark for reconnect fromId only. Do not filter
          // by eventId: the DO entity-upserts tool/message parts under a
          // stable row id and rebroadcasts that same (or older) id with a
          // newer payload. Dropping those left live tools stuck on empty input.
          // eventId 0 is a synthetic sentinel and never advances the cursor.
          if (
            !workspaceSession &&
            raw.eventId > 0 &&
            (lastEventId === null || raw.eventId > lastEventId)
          ) {
            lastEventId = raw.eventId;
          }

          const batch = sources.read(raw);
          if (batch.source.version === 'v2') enableBackgroundActivity();
          liveEventsDelivered = true;
          for (const event of batch.events) deliverEvent(raw, event, batch.source.version);
          // The server could not replay everything after our cursor. Start the
          // gap repair after the `connected` frame has been delivered, so its
          // replay bookkeeping has already finished.
          if (batch.events.some(event => event.type === 'connected' && event.replayGap === true)) {
            replayGapPending = true;
            dispatchReplayGapRepair(expectedGeneration);
          }
        },
        onConnected: () => {
          if (expectedGeneration !== lifecycleGeneration) return;
          liveReadsShouldRun = true;
          startReplay();
          applyLiveReadState();
        },
        onReconnected: () => {
          if (expectedGeneration !== lifecycleGeneration) return;
          // A reconnect owns catch-up: the socket replays from its cursor
          // (fromId / afterCursor), or the no-cursor fallback below reads a
          // fresh page. A retry armed by the initial read must not replay a
          // snapshot page on top of that live state, and a catch-up read that
          // is already in flight is dropped by the epoch bump.
          const hadPendingCatchUp = cancelSnapshotRetry();
          startReplay();
          liveReadsShouldRun = true;
          applyLiveReadState();
          // The gap episode is not the snapshot catch-up this reconnect just
          // cancelled: the new `connected` may carry no gap because the cursor
          // already advanced past the pruned range, yet the repair has not
          // landed. Finish it instead of dropping it.
          if (replayGapPending && !replayGapInFlight) {
            dispatchReplayGapRepair(expectedGeneration);
          }
          // The lost page seed applies to workspace sessions too, with the
          // same row-replay best-effort skip (dispatchRetryRead).
          const usesCursorOnlyReplay = workspaceSession || lastEventId !== null;
          if (usesCursorOnlyReplay) {
            if (hadPendingCatchUp) dispatchRetryRead(expectedGeneration);
            return;
          }
          // Reconnect replays use the bounded page fetch (newest 50) to
          // avoid overwriting older messages the user has already loaded via
          // `loadOlderMessages`. The manager already has the cursor from
          // the initial connect, so `replayInitialPage` only hands this page to
          // the manager when no page seeded the session yet — a reconnect must
          // never reset the user's older-pages cursor back to the latest 50.
          const epoch = snapshotCatchUpEpoch;
          void readSnapshot().then(read => {
            settleCatchUpRead(read, epoch, expectedGeneration, replayInitialPage, 0);
          });
        },
        onDisconnected: () => {
          if (expectedGeneration !== lifecycleGeneration) return;
          liveReadsShouldRun = false;
          applyLiveReadState();
          if (!replaying) return;
          sink.onServiceEvent(stoppedEvent);
          cancelReplay();
          stoppedReceived = true;
        },
        onUnexpectedDisconnect: () => {
          if (expectedGeneration !== lifecycleGeneration) return;
          liveReadsShouldRun = false;
          applyLiveReadState();
          if (stoppedReceived && !replaying) return;
          sink.onServiceEvent(stoppedEvent);
          cancelReplay();
          stoppedReceived = true;
        },
        onError: streamError => {
          if (expectedGeneration !== lifecycleGeneration) return;
          config.onError?.(streamError.message);
        },
        onRefreshTicket: () => Promise.resolve(config.getTicket(config.sessionId)),
      });

      connection = nextConnection;

      if (expectedGeneration !== lifecycleGeneration) {
        closeConnection('destroy');
        return;
      }

      nextConnection.connect();
    }

    function handleTicketError(error: unknown, expectedGeneration: number): void {
      if (expectedGeneration !== lifecycleGeneration) return;
      const message = error instanceof Error ? error.message : 'Failed to get stream ticket';
      config.onError?.(message);
    }

    async function runMutation<T>(mutation: () => Promise<T>): Promise<T> {
      const expectedGeneration = lifecycleGeneration;
      const result = await mutation();
      if (expectedGeneration === lifecycleGeneration) {
        connection?.recoverAfterSuccessfulMutation();
      }
      return result;
    }

    return {
      connect() {
        liveReadsShouldRun = false;
        applyLiveReadState();
        closeConnection('destroy');
        cancelSnapshotRetry();
        lifecycleGeneration += 1;
        // A read from the previous lifecycle can no longer own the flag; a new
        // lifecycle's own gap starts its own read.
        replayGapInFlight = false;
        stoppedReceived = false;
        replaying = true;
        awaitingConnectedSnapshot = true;
        initialPageRecorded = false;
        liveEventsDelivered = false;
        const expectedGeneration = lifecycleGeneration;

        void fetchAndReplayInitial(expectedGeneration)
          .then(result => {
            if (!result) return;
            connectWebSocket(result.ticket, expectedGeneration);
          })
          .catch(error => {
            handleTicketError(error, expectedGeneration);
          });
      },

      disconnect() {
        liveReadsShouldRun = false;
        applyLiveReadState();
        cancelReplay();
        cancelSnapshotRetry();
        lifecycleGeneration += 1;
        closeConnection('disconnect');
      },

      destroy() {
        liveReadsShouldRun = false;
        applyLiveReadState();
        cancelReplay();
        cancelSnapshotRetry();
        lifecycleGeneration += 1;
        closeConnection('destroy');
        replayGapPending = false;
        replayGapInFlight = false;
        eventVersions.clear();
        sessionInfoVersions.clear();
      },

      send: input => {
        if (!input.messageId) {
          // A Cloud Agent send without a client id cannot be replayed: the
          // server would admit a second turn for a retry of the same message.
          throw new Error('Cloud Agent sends require a client message id');
        }
        const { messageId } = input;
        return runMutation(() =>
          config.api.send({
            sessionId: config.sessionId,
            payload: normalizeCloudAgentPayload(input.payload),
            messageId,
            ...(input.attachments ? { attachments: input.attachments } : {}),
          })
        );
      },
      interrupt: () => runMutation(() => config.api.interrupt({ sessionId: config.sessionId })),
      dropQueuedMessage: async messageId => {
        const cancelQueuedMessage = config.api.cancelQueuedMessage;
        if (!cancelQueuedMessage) {
          throw new Error('Cloud Agent cancel queued message is not configured');
        }
        return runMutation(() => cancelQueuedMessage({ sessionId: config.sessionId, messageId }));
      },
      answer: payload =>
        runMutation(() => config.api.answer({ sessionId: config.sessionId, ...payload })),
      reject: payload =>
        runMutation(() => config.api.reject({ sessionId: config.sessionId, ...payload })),
      respondToPermission: payload =>
        runMutation(() =>
          config.api.respondToPermission({ sessionId: config.sessionId, ...payload })
        ),
      observeProjected: messages => sources.observeProjected(messages),
      retryBackgroundActivity: () => background?.retry(),
    };
  };
}

export { createCloudAgentTransport, readCloudSnapshotPage };
export type { CloudAgentTransportConfig, SnapshotRead };
