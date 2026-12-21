/**
 * ServiceState — manages all non-chat state: activity indicator, lifecycle
 * status, session info, questions, and autocommit tracking.
 *
 * Processes ServiceEvents from the normalizer and provides a reactive snapshot
 * of the current service state via subscribe().
 *
 * Preparation diagnostics use the PREPARATION_MAX_* history budgets in schemas.ts:
 * setup messages follow arrival order, attempts follow startedAt, and steps follow
 * causal start order. Each list retains its newest entries. The autocommit list
 * keeps only its newest SESSION_MAX_COMMITS entries. Output tails use the
 * UTF-8 byte budget in limits.ts.
 */
import type { QuestionInfo } from '@kilocode/app-shared/opencode';
import { sessionLiveCut } from '@kilocode/session-ingest-contracts';
import type { ServiceEvent } from './normalizer';
import type { SessionSnapshotFailure } from './snapshot-page';
import { removePendingRequest, upsertByRequestId } from './pending-requests';
import { statusMessageFor } from './status-copy';
import { isPreparationCancellation } from './preparation-attempts';
import { PREPARATION_STEP_KEYS, isNonFatalCommandPhaseKey } from './preparation-steps';
import { PREPARATION_OUTPUT_TAIL_MAX_BYTES } from './limits';
import {
  PREPARATION_MAX_ATTEMPTS,
  PREPARATION_MAX_SETUP_LOG_ENTRIES,
  PREPARATION_MAX_STEPS,
  SESSION_MAX_COMMITS,
  knownSessionStatus,
  sessionCommitDataSchema,
  type KnownSessionStatus,
} from './schemas';
import type {
  SessionInfo,
  SessionActivity,
  AgentStatus,
  QuestionState,
  PermissionState,
  UnreadableQuestionState,
  UnreadablePermissionState,
  ServiceStateSnapshot,
  SuggestionAction,
  SuggestionState,
  CloudStatus,
  MessageDeliveryState,
  PreparationAttempt,
  SessionCommit,
  PreparationStepSnapshot,
} from './types';

/**
 * Keep the most recent `maxBytes` UTF-8 bytes of `text`, advancing past any
 * continuation byte so the decoded result never starts mid-code-point.
 */
function utf8Tail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let start = bytes.length - maxBytes;
  while (start < bytes.length && ((bytes[start] ?? 0) & 0b1100_0000) === 0b1000_0000) start++;
  return { text: new TextDecoder().decode(bytes.subarray(start)), truncated: true };
}

const SHORT_COMMIT_HASH_LENGTH = 7;
// UTF-16 code units, so the cut can share the workspace's grapheme reader.
const AUTOCOMMIT_SUBJECT_MAX_LENGTH = 72;

/** The first line of a commit message, trimmed, or undefined when it is blank. */
function commitSubject(commitMessage: string): string | undefined {
  const firstLine = commitMessage.split('\n', 1)[0] ?? '';
  const subject = (firstLine.endsWith('\r') ? firstLine.slice(0, -1) : firstLine).trim();
  return subject.length === 0 ? undefined : subject;
}

/** Bound a subject to whole graphemes so no joined glyph, flag pair, or mark is split. */
function boundCommitSubject(subject: string): { subject: string; truncated: boolean } {
  if (subject.length <= AUTOCOMMIT_SUBJECT_MAX_LENGTH) return { subject, truncated: false };
  return { subject: sessionLiveCut(subject, AUTOCOMMIT_SUBJECT_MAX_LENGTH), truncated: true };
}

/**
 * Keep a known goal reason when a later update for the same session carries the
 * same goal without one. The CLI reports a terminal goal (complete/blocked)
 * with a reason, but a snapshot replay or a partial event can omit it; without
 * this, replacing the session info would drop copy the metadata already
 * provided. Text and status must match, so a resume (status change) or an edit
 * (text change) still clears the reason.
 */
function preserveGoalReason(previous: SessionInfo | null, next: SessionInfo): SessionInfo {
  const nextGoal = next.goal;
  const previousGoal = previous?.goal;
  if (nextGoal === undefined || previousGoal === undefined) return next;
  if (previous?.id !== next.id) return next;
  if (nextGoal.reason !== undefined || previousGoal.reason === undefined) return next;
  if (nextGoal.text !== previousGoal.text || nextGoal.status !== previousGoal.status) return next;
  return { ...next, goal: { ...nextGoal, reason: previousGoal.reason } };
}

type ServiceStateConfig = {
  /** The root session ID we're tracking (to detect child sessions). */
  rootSessionId: string;
  onError?: ((message: string, failure?: SessionSnapshotFailure) => void) | undefined;
  onChildSessionError?: ((sessionId: string, message: string) => void) | undefined;
  onQuestionAsked?: ((requestId: string, questions?: QuestionInfo[]) => void) | undefined;
  onQuestionResolved?: ((requestId: string) => void) | undefined;
  onPermissionAsked?:
    | ((
        requestId: string,
        permission?: string,
        patterns?: string[],
        metadata?: Record<string, unknown>,
        always?: string[]
      ) => void)
    | undefined;
  onPermissionResolved?: ((requestId: string) => void) | undefined;
  /** Fired when a `suggest` tool asks the user to pick an action. */
  onSuggestionAsked?:
    | ((requestId: string, text: string, actions: SuggestionAction[], callId?: string) => void)
    | undefined;
  /** Fired when a suggestion is resolved (accepted or dismissed). */
  onSuggestionResolved?: ((requestId: string) => void) | undefined;
  onBranchChanged?: ((branch: string) => void) | undefined;
  onSessionCreated?: ((info: SessionInfo) => void) | undefined;
  onSessionUpdated?: ((info: SessionInfo) => void) | undefined;
  /** Fired when async preparation completes (preparing step === 'ready'). */
  onPreparationReady?: (() => void) | undefined;
  /** Fired when async preparation fails (preparing step === 'failed'). */
  onPreparationFailed?: ((message: string) => void) | undefined;
  /** Fired when the server acknowledges a user message was queued. */
  onMessageQueued?: ((messageId: string) => void) | undefined;
  /** Fired when a queued user message is canceled before delivery. */
  onMessageCanceled?: ((messageId: string) => void) | undefined;
  /** Fired when a queued user message's execution terminates in 'completed'. */
  onMessageCompleted?: ((messageId: string) => void) | undefined;
  /** Fired when a queued user message fails delivery or its execution fails. */
  onMessageFailed?:
    | ((messageId: string, state: Extract<MessageDeliveryState, { status: 'failed' }>) => void)
    | undefined;
  /**
   * True when the user already retried this message's delivery failure. A
   * successful retry clears the original row's footer locally, and that clear
   * must survive a relaunch: the DO replays its stored events (including the
   * original `cloud.message.failed`) on the next open, so a replayed failure
   * for a resolved id is dropped instead of resurrecting the footer. The id
   * is final on the server, so a failure for a resolved id is always a replay.
   */
  isDeliveryFailureResolved?: ((messageId: string) => boolean) | undefined;
};

type ServiceState = {
  process(event: ServiceEvent): void;
  beginReplay(): void;
  endReplay(): void;
  cancelReplay(): void;
  getActivity(): SessionActivity;
  getStatus(): AgentStatus;
  getCloudStatus(): CloudStatus | null;
  /** @deprecated Legacy transient setup output. */
  getSetupLog(): readonly string[];
  getPreparationAttempts(): readonly PreparationAttempt[];
  getCommits(): readonly SessionCommit[];
  clearCommits(): void;
  /** Drop the preparation rows held by the live state. */
  clearPreparationAttempts(): void;
  getQuestion(): QuestionState | null;
  getPermission(): PermissionState | null;
  /** Pending question requests this app could not read, oldest first. */
  getUnreadableQuestions(): readonly UnreadableQuestionState[];
  /** Pending permission requests this app could not read, oldest first. */
  getUnreadablePermissions(): readonly UnreadablePermissionState[];
  getSuggestion(): SuggestionState | null;
  getSessionInfo(): SessionInfo | null;
  getPendingMessages(): ReadonlyMap<string, MessageDeliveryState>;
  getActiveMessageId(): string | null;
  /**
   * Remove one failed delivery entry (called after a successful retry).
   * Returns true when that entry was also the failure that set the terminal
   * error state, which this removal has undone together with the footer.
   */
  clearFailedMessage(messageId: string): boolean;
  snapshot(): ServiceStateSnapshot;
  /** Set activity directly (for transport lifecycle events like connecting/disconnected). */
  setActivity(activity: SessionActivity): void;
  /** Set status directly (for transport lifecycle events like disconnected). */
  setStatus(status: AgentStatus): void;
  /** Set cloud infrastructure status directly. */
  setCloudStatus(cloudStatus: CloudStatus | null): void;
  subscribe(callback: () => void): () => void;
  reset(): void;
};

const INITIAL_ACTIVITY: SessionActivity = { type: 'connecting' };
const IDLE_STATUS: AgentStatus = { type: 'idle' };

type ServiceReplayBatch = {
  statusAtStart: AgentStatus;
  questions: readonly QuestionState[];
  permissions: readonly PermissionState[];
  infos: Map<string, SessionInfo>;
  childErrors: Map<string, string>;
  branch: string | null;
  hadSessionInfo: boolean;
};

function createServiceState(initialConfig: ServiceStateConfig): ServiceState {
  let config = initialConfig;
  let rootSessionId = config.rootSessionId;
  let activity: SessionActivity = INITIAL_ACTIVITY;
  let status: AgentStatus = IDLE_STATUS;
  let cloudStatus: CloudStatus | null = null;
  let setupLog: string[] = [];
  let preparationAttempts: PreparationAttempt[] = [];
  let pendingPreparationSteps: Extract<ServiceEvent, { type: 'preparing' }>[] = [];
  let commits: readonly SessionCommit[] = [];
  const seenCommits = new Set<string>();
  let sessionInfo: SessionInfo | null = null;
  let questions: readonly QuestionState[] = [];
  let unreadableQuestions: readonly UnreadableQuestionState[] = [];
  let permissions: readonly PermissionState[] = [];
  let unreadablePermissions: readonly UnreadablePermissionState[] = [];
  let suggestion: SuggestionState | null = null;
  const pendingMessages = new Map<string, MessageDeliveryState>();
  let activeMessageId: string | null = null;
  let disconnectedSource: 'transport' | 'wrapper' | null = null;
  let completed = false;

  // Tracks whether we've received a terminal stopped event (error/interrupted/disconnected).
  // While terminated, session.error events are suppressed as aftershocks.
  let terminated = false;

  /**
   * True once a transport drop reported its spent reconnect budget. The
   * transport reports exhaustion once per connection, and this latch keeps a
   * repeated report from firing the terminal error twice. A `connected` event
   * clears it.
   */
  let transportExhausted = false;

  /**
   * The message id whose `cloud.message.failed` last set the terminal error
   * state (`status`, `terminated`, `config.onError`), together with the exact
   * `status` object it installed. Kept so a later `clearFailedMessage` for that
   * id undoes the whole failure, not just the footer: the durable memory of
   * retried failures can resolve after the DO replay already applied the
   * failure, and that late removal must leave the same state the
   * suppressed-at-replay path leaves.
   *
   * The status object identity is part of the key on purpose. Any takeover of
   * the terminal state — a new turn (`processMessageSent`), a `stopped`
   * reason, a `session.error`, an autocommit, an external `setStatus` — installs
   * a new status object. Comparing identity invalidates the tracker then,
   * without having to remember to clear it in every takeover branch, so a late
   * prune cannot discard a newer terminal state.
   */
  let terminalFailure: { messageId: string; status: AgentStatus } | null = null;

  const subscribers = new Set<() => void>();
  let replay: ServiceReplayBatch | null = null;

  function notify(): void {
    if (replay) return;
    for (const cb of subscribers) {
      cb();
    }
  }

  function isRootSession(sessionId: string): boolean {
    return sessionId === rootSessionId;
  }

  /**
   * The one mapping from a session status to this state's activity and
   * lifecycle status. A `session.status` event and the status carried by a
   * `connected` snapshot both go through it, so the same reported status lands
   * in the same place whether it arrives live or on connect.
   *
   * `null` is a status this SDK does not know yet: the event is kept but it has
   * no meaning here, so the previous activity and status stand, never idle.
   * Only the root session repaints activity and status; a child's `busy` still
   * clears the replay error recorded for it.
   */
  function applySessionStatus(sessionId: string, known: KnownSessionStatus | null): void {
    if (known === null) return;
    if (known.type === 'busy') {
      replay?.childErrors.delete(sessionId);
    }
    if (!isRootSession(sessionId)) return;

    switch (known.type) {
      case 'busy':
        activity = { type: 'busy' };
        status = IDLE_STATUS;
        disconnectedSource = null;
        completed = false;
        terminated = false;
        break;
      case 'retry':
        // A retry is the same turn making progress again, so it only reports
        // the attempt; the lifecycle status the turn already carries stays.
        // The turn is in flight, so a later wrapper disconnect is a real loss
        // and must install the lost-connection status.
        completed = false;
        activity = {
          type: 'retrying',
          attempt: known.attempt,
          message: known.message,
        };
        break;
      case 'idle':
        if (activity.type !== 'idle') activity = { type: 'idle' };
        break;
      case 'scheduled':
        // A scheduled session does nothing now, so the activity reads idle
        // while the lifecycle status carries the wake time.
        if (activity.type !== 'idle') activity = { type: 'idle' };
        status = {
          type: 'scheduled',
          ...(known.scheduledAt ? { scheduledAt: known.scheduledAt } : {}),
        };
        break;
      // `question` and `permission` name a pending interaction that the
      // question.asked / permission.asked events already carry, so the status
      // alone changes nothing here.
    }
  }

  /**
   * A user Stop retires a preparing route as `preparation_cancelled`. That is
   * an interruption, not a preparation failure, so no cloud error survives to
   * the reader. The same projection runs for a live event and for the status a
   * durable refresh replays.
   */
  function isPreparationCancellationStatus(status: CloudStatus | null | undefined): boolean {
    return status?.type === 'error' && isPreparationCancellation(status.message);
  }

  function settlePreparationCancellation(): void {
    cloudStatus = null;
    setupLog = [];
    // A newer turn owns the activity and status; a late cancellation event for
    // the retired route must not stop it.
    if (activity.type === 'busy' || activity.type === 'retrying') return;
    activity = { type: 'idle' };
    status = { type: 'interrupted' };
    terminated = true;
    completed = false;
  }

  function processSessionStatus(event: Extract<ServiceEvent, { type: 'session.status' }>): void {
    const { sessionId, status: sessionStatus } = event;

    if (isRootSession(sessionId) && status.type === 'disconnected') {
      status = IDLE_STATUS;
      disconnectedSource = null;
      terminated = false;
    }

    applySessionStatus(sessionId, knownSessionStatus(sessionStatus));
    notify();
  }

  function processStopped(event: Extract<ServiceEvent, { type: 'stopped' }>): void {
    activity = { type: 'idle' };
    cloudStatus = null;
    setupLog = [];

    switch (event.reason) {
      case 'complete':
        completed = true;
        if (event.branch) config.onBranchChanged?.(event.branch);
        break;
      case 'interrupted':
        terminated = true;
        disconnectedSource = null;
        completed = false;
        status = { type: 'interrupted' };
        break;
      case 'error': {
        terminated = true;
        disconnectedSource = null;
        completed = false;
        const stopMessage = statusMessageFor('session-terminated');
        status = { type: 'error', message: stopMessage, code: 'session-terminated' };
        // A transport that already reported a typed transcript-read failure
        // sends this stop to end its loading state. Re-reporting the generic
        // stop message would replace the failure's machine kind with none, so
        // the typed failure rides through instead.
        if (event.failure) config.onError?.(event.failure.message, event.failure);
        else config.onError?.(stopMessage);
        break;
      }
      case 'disconnected':
        // Clear CLI pending-message state unconditionally — including when the
        // last turn had `completed === true`. Only `cli-live-transport.ts`
        // emits this reason (via `wrapper_disconnected`); the clear is scoped
        // to it, not `transport-disconnected` (see below).
        pendingMessages.clear();
        if (completed) break;
        terminated = true;
        disconnectedSource = 'wrapper';
        status = { type: 'disconnected' };
        config.onError?.('Connection to agent lost');
        break;
      case 'transport-disconnected':
        // Do NOT clear `pendingMessages` here. Only `cloud-agent-transport.ts`
        // emits this reason, synthesized locally on any WebSocket hiccup
        // (frequent, purely client-side, self-recovering via reconnect) —
        // it never fires for CLI sessions. Cloud-agent sessions genuinely
        // populate `pendingMessages` via `cloud.message.queued`, and there is
        // no snapshot-replay mechanism that would repopulate it afterward
        // (unlike the CLI's always-on `session.queue.changed` replay), so
        // clearing here would silently and permanently drop "Queued" badges
        // for messages that are still queued server-side.
        disconnectedSource = 'transport';
        completed = false;
        if (event.exhausted === true) {
          // The retry budget is spent, so the socket will not come back on its
          // own. This reads as a terminal loss and asks the reader to retry.
          // The code carries the classified connection copy, so both the
          // indicator and the error sink state one canonical message.
          terminated = true;
          status = { type: 'disconnected', code: 'connection-lost' };
          if (!transportExhausted) {
            transportExhausted = true;
            config.onError?.(statusMessageFor('connection-lost'));
          }
          break;
        }
        // A drop the transport recovers from on its own. Keep the session
        // alive and let the status line read "Reconnecting…" instead of an
        // error the reader cannot act on.
        status = { type: 'disconnected', reconnecting: true };
        break;
    }

    notify();
  }

  function processSessionError(event: Extract<ServiceEvent, { type: 'session.error' }>): void {
    if (terminated) return;

    // Child session errors are scoped to the child. They must not touch the
    // shared root status or onError, which drive the parent status indicator.
    // Events without a sessionId keep the legacy root behavior.
    if (event.sessionId !== undefined && !isRootSession(event.sessionId)) {
      config.onChildSessionError?.(event.sessionId, event.error);
      return;
    }

    config.onError?.(event.error);
    status = { type: 'error', message: event.error };

    notify();
  }

  function processSessionCreated(event: Extract<ServiceEvent, { type: 'session.created' }>): void {
    if (event.info.parentID == null) {
      rootSessionId = event.info.id;
    }
    let info = event.info;
    if (isRootSession(event.info.id)) {
      info = preserveGoalReason(sessionInfo, event.info);
      sessionInfo = info;
    }
    config.onSessionCreated?.(info);
    notify();
  }

  function processSessionUpdated(event: Extract<ServiceEvent, { type: 'session.updated' }>): void {
    let info = event.info;
    if (isRootSession(event.info.id)) {
      info = preserveGoalReason(sessionInfo, event.info);
      sessionInfo = info;
    }
    config.onSessionUpdated?.(info);
    notify();
  }

  function processQuestionAsked(event: Extract<ServiceEvent, { type: 'question.asked' }>): void {
    const payload = event.questions;
    questions = upsertByRequestId(questions, {
      requestId: event.requestId,
      questions: payload,
    });
    // A readable request supersedes an unreadable notice for the same id.
    unreadableQuestions = removePendingRequest(unreadableQuestions, event.requestId);
    config.onQuestionAsked?.(event.requestId, payload);
    notify();
  }

  function processQuestionUnreadable(requestId: string): void {
    // The list could not be read, so no answer card may stand for this id: a
    // card already shown for it would ask questions the app no longer holds.
    if (questions.some(entry => entry.requestId === requestId)) {
      questions = removePendingRequest(questions, requestId);
      config.onQuestionResolved?.(requestId);
    }
    unreadableQuestions = upsertByRequestId(unreadableQuestions, { requestId });
    notify();
  }

  function processQuestionResolved(requestId: string): void {
    questions = removePendingRequest(questions, requestId);
    unreadableQuestions = removePendingRequest(unreadableQuestions, requestId);
    config.onQuestionResolved?.(requestId);
    notify();
  }

  function processPermissionAsked(
    requestId: string,
    permissionType: string,
    patterns: string[],
    metadata: Record<string, unknown>,
    always: string[]
  ): void {
    permissions = upsertByRequestId(permissions, {
      requestId,
      permission: permissionType,
      patterns,
      metadata,
      always,
    });
    // A readable request supersedes an unreadable notice for the same id.
    unreadablePermissions = removePendingRequest(unreadablePermissions, requestId);
    config.onPermissionAsked?.(requestId, permissionType, patterns, metadata, always);
    notify();
  }

  function processPermissionUnreadable(requestId: string): void {
    // The scope could not be read, so no consent card may stand for this id: a
    // card already shown for it would describe a scope the app no longer holds.
    if (permissions.some(entry => entry.requestId === requestId)) {
      permissions = removePendingRequest(permissions, requestId);
      config.onPermissionResolved?.(requestId);
    }
    unreadablePermissions = upsertByRequestId(unreadablePermissions, { requestId });
    notify();
  }

  function processPermissionResolved(requestId: string): void {
    permissions = removePendingRequest(permissions, requestId);
    unreadablePermissions = removePendingRequest(unreadablePermissions, requestId);
    config.onPermissionResolved?.(requestId);
    notify();
  }

  function processSuggestionShown(
    event: Extract<ServiceEvent, { type: 'suggestion.shown' }>
  ): void {
    suggestion = {
      requestId: event.requestId,
      text: event.text,
      actions: event.actions,
      callId: event.callId,
    };
    config.onSuggestionAsked?.(event.requestId, event.text, event.actions, event.callId);
    notify();
  }

  function processSuggestionResolved(requestId: string): void {
    // Clear only when the resolution matches the currently-pending suggestion.
    // The CLI emits both a command `response` and a `suggestion.accepted` /
    // `suggestion.dismissed` bus event; whichever arrives first clears state,
    // and the second is fully a no-op (no callback, no notify).
    if (!suggestion || suggestion.requestId !== requestId) return;
    suggestion = null;
    config.onSuggestionResolved?.(requestId);
    notify();
  }

  function processPreparing(event: Extract<ServiceEvent, { type: 'preparing' }>): void {
    if (event.version === 2 && event.attemptId && event.triggerMessageId && event.action) {
      let attempt = processPreparationEvent(event);
      if (attempt) {
        const attemptId = attempt.id;
        const pending = pendingPreparationSteps.filter(step => step.attemptId === attemptId);
        pendingPreparationSteps = pendingPreparationSteps.filter(
          step => step.attemptId !== attemptId
        );
        for (const step of pending) {
          attempt = processPreparationEvent(step) ?? attempt;
        }
      }
      // Only an event that actually advanced the attempt may move cloudStatus.
      // Stale duplicates and replayed snapshots of a finished attempt would
      // otherwise flip a ready session back to 'preparing' and permanently
      // disable the chat input.
      if (attempt) {
        if (
          attempt.status === 'failed' &&
          isPreparationCancellation(attempt.safeError ?? event.message)
        ) {
          if (event.action === 'attempt_failed' && attempt === preparationAttempts.at(-1)) {
            settlePreparationCancellation();
          }
        } else {
          cloudStatus =
            attempt.status === 'completed'
              ? { type: 'ready' }
              : attempt.status === 'failed'
                ? { type: 'error', message: attempt.safeError ?? event.message }
                : { type: 'preparing', step: event.step, message: event.message };
        }
      }
      notify();
      return;
    }
    if (event.step === PREPARATION_STEP_KEYS.ready) {
      cloudStatus = { type: 'ready' };
      setupLog = [];
      if (event.branch) config.onBranchChanged?.(event.branch);
      config.onPreparationReady?.();
    } else if (event.step === PREPARATION_STEP_KEYS.failed) {
      if (isPreparationCancellation(event.message)) {
        settlePreparationCancellation();
      } else {
        cloudStatus = { type: 'error', message: event.message };
        setupLog = [];
        config.onError?.(event.message);
        config.onPreparationFailed?.(event.message);
      }
    } else {
      cloudStatus = { type: 'preparing', step: event.step, message: event.message };
      if (
        (event.step === PREPARATION_STEP_KEYS.setupCommands ||
          isNonFatalCommandPhaseKey(event.step)) &&
        event.message
      ) {
        setupLog = [...setupLog.slice(-(PREPARATION_MAX_SETUP_LOG_ENTRIES - 1)), event.message];
      }
    }
    notify();
  }

  /**
   * Apply one v2 preparation event to the attempts list. Returns the attempt
   * in its post-event state when the event advanced it, or null when the
   * event was stale or unusable and nothing changed.
   */
  function processPreparationEvent(
    event: Extract<ServiceEvent, { type: 'preparing' }>
  ): PreparationAttempt | null {
    if (
      event.version !== 2 ||
      !event.attemptId ||
      !event.triggerMessageId ||
      event.revision === undefined ||
      event.timestamp === undefined ||
      !event.action
    ) {
      return null;
    }
    const eventTimestamp = event.timestamp;
    const eventRevision = event.revision;
    const existing = preparationAttempts.find(attempt => attempt.id === event.attemptId);
    // Steps come from two independent emitters (the server before the wrapper
    // boots, the wrapper after), and each only completes its own previous
    // step. When the attempt changes hands (a running attempt re-announced)
    // or reaches a terminal state, settle any step still marked running —
    // its emitter is gone and no completion will ever arrive.
    const settleRunningSteps = (
      steps: readonly PreparationStepSnapshot[],
      status: 'completed' | 'failed',
      safeError?: string
    ): PreparationStepSnapshot[] =>
      steps.map(step =>
        step.status === 'running'
          ? {
              ...step,
              status,
              completedAt: eventTimestamp,
              ...(status === 'failed' && safeError !== undefined ? { safeError } : {}),
              revision: eventRevision,
            }
          : step
      );
    if (event.action === 'attempt_started') {
      if (
        existing &&
        (existing.revision >= event.revision ||
          existing.status === 'completed' ||
          existing.status === 'failed')
      ) {
        return null;
      }
      const handedOff = existing?.status === 'running' ? existing : undefined;
      const attempt: PreparationAttempt = {
        id: event.attemptId,
        triggerMessageId: event.triggerMessageId,
        status: 'running',
        // The wrapper re-announces the attempt the server already started;
        // keep the original start so the duration spans the whole preparation.
        startedAt: handedOff ? handedOff.startedAt : event.timestamp,
        revision: event.revision,
        steps: handedOff
          ? settleRunningSteps(handedOff.steps, 'completed')
          : (existing?.steps ?? []),
      };
      preparationAttempts = [...preparationAttempts.filter(item => item.id !== attempt.id), attempt]
        .sort((a, b) => a.startedAt - b.startedAt)
        .slice(-PREPARATION_MAX_ATTEMPTS);
      return preparationAttempts.includes(attempt) ? attempt : null;
    }
    if (event.action === 'attempt_snapshot' && event.attempt) {
      if (existing && existing.revision > event.attempt.revision) return null;
      const snapshot = event.attempt;
      const attempt: PreparationAttempt = {
        id: snapshot.id,
        triggerMessageId: snapshot.triggerMessageId,
        status: snapshot.status,
        startedAt: snapshot.startedAt,
        ...(snapshot.completedAt === undefined ? {} : { completedAt: snapshot.completedAt }),
        ...(snapshot.safeError === undefined ? {} : { safeError: snapshot.safeError }),
        revision: snapshot.revision,
        steps: existing?.steps ?? [],
      };
      preparationAttempts = [...preparationAttempts.filter(item => item.id !== attempt.id), attempt]
        .sort((a, b) => a.startedAt - b.startedAt)
        .slice(-PREPARATION_MAX_ATTEMPTS);
      return preparationAttempts.includes(attempt) ? attempt : null;
    }
    if (!existing) {
      // Materialized step rows can precede their parent attempt in cursor replay.
      if (event.action === 'step_snapshot' && event.stepId && event.stepSnapshot) {
        const pending = pendingPreparationSteps.find(
          step => step.attemptId === event.attemptId && step.stepId === event.stepId
        );
        if (pending?.stepSnapshot && pending.stepSnapshot.revision > event.stepSnapshot.revision) {
          return null;
        }
        pendingPreparationSteps = [
          ...pendingPreparationSteps.filter(
            step => step.attemptId !== event.attemptId || step.stepId !== event.stepId
          ),
          event,
        ].slice(-(PREPARATION_MAX_ATTEMPTS * PREPARATION_MAX_STEPS));
      }
      return null;
    }
    if (event.action === 'attempt_completed' || event.action === 'attempt_failed') {
      if (existing.revision >= event.revision || existing.status !== 'running') return null;
      const status = event.action === 'attempt_completed' ? 'completed' : 'failed';
      const attempt: PreparationAttempt = {
        ...existing,
        status,
        completedAt: event.timestamp,
        ...(event.safeError === undefined ? {} : { safeError: event.safeError }),
        revision: event.revision,
        steps: settleRunningSteps(existing.steps, status, event.safeError),
      };
      preparationAttempts = preparationAttempts.map(item =>
        item.id === existing.id ? attempt : item
      );
      return attempt;
    }
    if (!event.stepId) return null;
    const existingStep = existing.steps.find(step => step.id === event.stepId);
    let nextStep: PreparationStepSnapshot | undefined;
    if (event.action === 'step_snapshot' && event.stepSnapshot) {
      if (existingStep && existingStep.revision > event.stepSnapshot.revision) return null;
      nextStep = event.stepSnapshot;
    } else if (event.action === 'step_started' && event.kind && event.label) {
      if (existingStep && existingStep.revision >= event.revision) return null;
      nextStep = {
        id: event.stepId,
        key: event.step,
        kind: event.kind,
        label: event.label,
        status: 'running',
        startedAt: event.timestamp,
        startedRevision: event.revision,
        revision: event.revision,
        ...(event.parentStepId === undefined ? {} : { parentStepId: event.parentStepId }),
        ...(event.command === undefined ? {} : { command: event.command }),
        ...(event.commandIndex === undefined ? {} : { commandIndex: event.commandIndex }),
        ...(event.commandCount === undefined ? {} : { commandCount: event.commandCount }),
      };
    } else if (
      existingStep &&
      existingStep.revision < event.revision &&
      existingStep.status === 'running'
    ) {
      if (event.action === 'step_progress' && event.detail !== undefined) {
        nextStep = {
          ...existingStep,
          latestDetail: event.detail,
          ...(event.snapshotCapturedAt === undefined
            ? {}
            : { snapshotCapturedAt: event.snapshotCapturedAt }),
          revision: event.revision,
        };
      } else if (event.action === 'step_output' && event.output !== undefined) {
        const tail = utf8Tail(
          `${existingStep.outputTail ?? ''}${event.output}`,
          PREPARATION_OUTPUT_TAIL_MAX_BYTES
        );
        nextStep = {
          ...existingStep,
          outputTail: tail.text,
          outputTruncated: existingStep.outputTruncated === true || tail.truncated,
          revision: event.revision,
        };
      } else if (event.action === 'step_completed') {
        nextStep = {
          ...existingStep,
          status: 'completed',
          completedAt: event.timestamp,
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
          revision: event.revision,
        };
      } else if (event.action === 'step_failed' && event.safeError !== undefined) {
        nextStep = {
          ...existingStep,
          status: 'failed',
          completedAt: event.timestamp,
          safeError: event.safeError,
          ...(event.exitCode === undefined ? {} : { exitCode: event.exitCode }),
          revision: event.revision,
        };
      }
    }
    if (!nextStep) return null;
    const step = nextStep;
    const attempt: PreparationAttempt = {
      ...existing,
      revision: Math.max(existing.revision, step.revision),
      steps: [...existing.steps.filter(item => item.id !== step.id), step]
        .sort(
          (a, b) =>
            Number(a.startedRevision !== undefined) - Number(b.startedRevision !== undefined) ||
            (a.startedRevision !== undefined && b.startedRevision !== undefined
              ? a.startedRevision - b.startedRevision
              : 0) ||
            a.startedAt - b.startedAt ||
            a.id.localeCompare(b.id)
        )
        .slice(-PREPARATION_MAX_STEPS),
    };
    preparationAttempts = preparationAttempts.map(item =>
      item.id === existing.id ? attempt : item
    );
    return attempt;
  }

  function processAutocommitStarted(
    event: Extract<ServiceEvent, { type: 'autocommit_started' }>
  ): void {
    status = {
      type: 'autocommit',
      step: 'started',
      message: event.message ?? statusMessageFor('committing'),
      ...(event.message === undefined ? { code: 'committing' } : {}),
    };
    notify();
  }

  function processAutocommitCompleted(
    event: Extract<ServiceEvent, { type: 'autocommit_completed' }>
  ): void {
    if (event.skipped) {
      if (status.type === 'autocommit' && status.step === 'started') {
        status = IDLE_STATUS;
        notify();
      }
      return;
    }

    const parsedCommit = sessionCommitDataSchema.safeParse(event);
    const commitHash = parsedCommit.success ? parsedCommit.data.commitHash : undefined;
    if (parsedCommit.success) {
      const identity = JSON.stringify([parsedCommit.data.repository, parsedCommit.data.commitHash]);
      if (seenCommits.has(identity)) return;
      seenCommits.add(identity);
      commits = [...commits, { ...parsedCommit.data, timestamp: event.timestamp }].slice(
        -SESSION_MAX_COMMITS
      );
    }
    if (event.success || commitHash) {
      // The line is one status row rendered verbatim by web and mobile, so it
      // carries the short hash and the bounded subject only: the full hash
      // already rides the structured commitHash, and a 16 KiB message must not
      // stretch the row.
      const shortHash = event.commitHash?.slice(0, SHORT_COMMIT_HASH_LENGTH);
      const rawSubject =
        event.commitMessage === undefined ? undefined : commitSubject(event.commitMessage);
      const bounded = rawSubject === undefined ? undefined : boundCommitSubject(rawSubject);
      // Only our own bound can cut the subject, and it never cuts inside a
      // joined glyph: a server cut of a message with no newline is far longer
      // than the bound and is already cut by it.
      const cutSubject = bounded !== undefined && bounded.truncated;
      const parts = [shortHash, bounded?.subject].filter(
        (part): part is string => part !== undefined && part.length > 0
      );
      const base = parts.length === 0 ? statusMessageFor('committed') : parts.join(' · ');
      status = {
        type: 'autocommit',
        step: 'completed',
        message: cutSubject ? `${base}…` : base,
        ...(commitHash ? { commitHash } : {}),
        ...(parts.length === 0 ? { code: 'committed' } : {}),
      };
    } else {
      status = {
        type: 'autocommit',
        step: 'failed',
        message: event.message ?? statusMessageFor('commit-failed'),
        ...(event.message === undefined ? { code: 'commit-failed' } : {}),
      };
    }
    notify();
  }

  function processCloudStatus(event: Extract<ServiceEvent, { type: 'cloud.status' }>): void {
    if (isPreparationCancellationStatus(event.cloudStatus)) {
      settlePreparationCancellation();
    } else {
      cloudStatus = event.cloudStatus;
    }
    notify();
  }

  function processMessageQueued(
    event: Extract<ServiceEvent, { type: 'cloud.message.queued' }>
  ): void {
    pendingMessages.set(event.messageId, { status: 'queued' });
    config.onMessageQueued?.(event.messageId);
    notify();
  }

  function processMessageCanceled(
    event: Extract<ServiceEvent, { type: 'cloud.message.canceled' }>
  ): void {
    pendingMessages.delete(event.messageId);
    config.onMessageCanceled?.(event.messageId);
    notify();
  }

  function processMessageSent(event: Extract<ServiceEvent, { type: 'cloud.message.sent' }>): void {
    activeMessageId = event.messageId;
    // A new turn takes the terminal error over: the previous failure is no
    // longer what the error state describes, so a later clear of its id must
    // not reset this turn's state.
    terminalFailure = null;
    if (
      status.type === 'error' ||
      status.type === 'interrupted' ||
      status.type === 'disconnected'
    ) {
      status = IDLE_STATUS;
    }
    terminated = false;
    disconnectedSource = null;
    completed = false;
    pendingMessages.delete(event.messageId);
    notify();
  }

  function processMessageCompleted(
    event: Extract<ServiceEvent, { type: 'cloud.message.completed' }>
  ): void {
    if (activeMessageId === event.messageId) {
      activeMessageId = null;
      terminalFailure = null;
      if (status.type === 'error') status = IDLE_STATUS;
    }
    pendingMessages.delete(event.messageId);
    config.onMessageCompleted?.(event.messageId);
    notify();
  }

  function processMessageFailed(
    event: Extract<ServiceEvent, { type: 'cloud.message.failed' }>
  ): void {
    // A replayed failure for a message the user already retried must not
    // restore the footer the retry cleared (see
    // `isDeliveryFailureResolved`).
    if (config.isDeliveryFailureResolved?.(event.messageId)) {
      return;
    }
    // The route failure reason for a user Stop is the cancellation code; its
    // safe projection says preparation was stopped. Either spelling means the
    // user interrupted the turn, never a preparation failure.
    const interrupted = event.reason === 'interrupted' || isPreparationCancellation(event.error);
    const deliveryState: Extract<MessageDeliveryState, { status: 'failed' }> = {
      status: 'failed',
      error: event.error,
      reason: interrupted ? 'interrupted' : event.reason,
      ...(event.attempts !== undefined ? { attempts: event.attempts } : {}),
    };
    pendingMessages.set(event.messageId, deliveryState);
    const isActiveMessage =
      activeMessageId === event.messageId &&
      event.delivery !== 'queued' &&
      event.accepted !== false;
    const preparingWithoutActiveTurn =
      cloudStatus?.type === 'preparing' &&
      activeMessageId === null &&
      activity.type !== 'busy' &&
      activity.type !== 'retrying';
    // A preparation failure can arrive as a terminal message-delivery event
    // without a separate preparing event. Do not leave the composer showing
    // "Setting up environment" forever in that case. An interrupt is the user
    // cancelling, not a failure, so it clears the stale status instead of
    // raising an error banner.
    if (preparingWithoutActiveTurn) {
      cloudStatus = interrupted ? null : { type: 'error', message: event.error };
    }
    if (isActiveMessage || (preparingWithoutActiveTurn && interrupted)) {
      activeMessageId = null;
      activity = { type: 'idle' };
      cloudStatus = null;
      setupLog = [];
      // The status carries `event.error`, the Durable Object's own safe
      // projection of the failure ("Assistant request failed: insufficient
      // credits", "Workspace setup failed", "No model was selected", a repo
      // auth failure), so a client that renders the status verbatim — web and
      // the extension — keeps the specific reason and the extension's credits
      // detection still matches. The mobile transcript maps the text to the
      // app's classified copy and the failed row's typed footer keeps the
      // original behind its copy action.
      status = interrupted ? { type: 'interrupted' } : { type: 'error', message: event.error };
      terminated = true;
      terminalFailure = interrupted ? null : { messageId: event.messageId, status };
      disconnectedSource = null;
      completed = false;
      clearPendingInteractions();
      if (!interrupted) config.onError?.(event.error);
    }
    config.onMessageFailed?.(event.messageId, deliveryState);
    notify();
  }

  /**
   * Drops every pending delivery entry that is not a failure, keeping failed
   * ones so their recovery affordance survives a reconciliation. `excludeIds`
   * names the ids the caller is about to write from an authoritative source
   * (the queue snapshot); a failed entry for one of those is stale and goes.
   *
   * The Map identity is preserved: subscribers hold onto the previous
   * reference.
   */
  function retainFailedMessages(excludeIds?: ReadonlySet<string>): void {
    const failed = [...pendingMessages.entries()].filter(
      ([messageId, state]) => state.status === 'failed' && !excludeIds?.has(messageId)
    );
    pendingMessages.clear();
    for (const [messageId, state] of failed) {
      pendingMessages.set(messageId, state);
    }
  }

  /**
   * CLI-only: `queue.changed` carries the authoritative FIFO snapshot of
   * queued user-message IDs. Each emission is a full reconciliation, not a
   * delta — entries absent from the new snapshot are dropped.
   *
   * `pendingMessages` is a single map shared by the whole session tree, but
   * child/subagent sessions also forward their own `session.queue.changed`
   * events here (see `cli-live-transport.ts`'s parent-session forwarding and
   * `remote-sender.ts`'s always-empty replay for children). Only the root
   * session's snapshot may reconcile this map — otherwise an empty child
   * snapshot on reconnect would wipe a genuinely queued root message.
   */
  function processQueueChanged(event: Extract<ServiceEvent, { type: 'queue.changed' }>): void {
    if (!isRootSession(event.sessionId)) return;
    if (event.queued.length === 0 && pendingMessages.size === 0) return;
    const queued = new Set(event.queued);
    // The snapshot is authoritative for the ids it names, so a failed entry for
    // one of them gives way to the queued state; every other failed entry stays.
    retainFailedMessages(queued);
    for (const messageId of queued) {
      pendingMessages.set(messageId, { status: 'queued' });
    }
    notify();
  }

  function clearPendingInteractions(): void {
    const clearedQuestions = questions;
    const clearedUnreadableQuestions = unreadableQuestions;
    const clearedPermissions = permissions;
    const clearedUnreadablePermissions = unreadablePermissions;
    const clearedSuggestion = suggestion;
    questions = [];
    unreadableQuestions = [];
    permissions = [];
    unreadablePermissions = [];
    suggestion = null;
    for (const entry of clearedQuestions) config.onQuestionResolved?.(entry.requestId);
    for (const entry of clearedUnreadableQuestions) config.onQuestionResolved?.(entry.requestId);
    for (const entry of clearedPermissions) config.onPermissionResolved?.(entry.requestId);
    for (const entry of clearedUnreadablePermissions)
      config.onPermissionResolved?.(entry.requestId);
    if (clearedSuggestion) config.onSuggestionResolved?.(clearedSuggestion.requestId);
  }

  function processConnected(event: Extract<ServiceEvent, { type: 'connected' }>): void {
    // The status mapping is the same one `session.status` uses; only the
    // bootstrap below is connect-specific. A connected payload describes the
    // root session.
    const sessionStatus = event.sessionStatus;
    if (event.activeMessageId !== undefined) {
      activeMessageId = event.activeMessageId;
    } else if (sessionStatus?.type === 'idle') {
      activeMessageId = null;
    }
    if (sessionStatus === undefined) {
      // When sessionStatus is absent (server has no execution-derived state
      // yet), default to idle — we know the transport connected, so we're at
      // least no longer in the 'connecting' phase. Only on initial connect
      // (activity === 'connecting'); on reconnect, preserve existing activity —
      // the server will send a separate session.status event with the
      // authoritative state.
      if (activity.type === 'connecting') {
        activity = { type: 'idle' };
      }
    } else {
      applySessionStatus(rootSessionId, knownSessionStatus(sessionStatus));
    }

    // Set cloudStatus (undefined means not provided — leave as null). A
    // cancellation replayed from a durable route failure is a stop, not a
    // cloud error, exactly like the live `cloud.status` event below.
    const preparationCancelled = isPreparationCancellationStatus(event.cloudStatus);
    cloudStatus = preparationCancelled ? null : (event.cloudStatus ?? null);

    // Clear question/permission — if still pending on the server the wrapper
    // replays them as separate question.asked / permission.asked events
    // immediately after the snapshot, so they will be re-added. Fire resolve
    // callbacks first so consumers (e.g. dock atoms) also clear.
    clearPendingInteractions();

    terminated = false;
    transportExhausted = false;
    if (
      status.type === 'disconnected' &&
      (sessionStatus !== undefined || disconnectedSource === 'transport')
    ) {
      // Covers both the reconnecting drop and the exhausted loss: a live
      // connection is the one proof either status is over.
      status = IDLE_STATUS;
      disconnectedSource = null;
    }

    if (preparationCancelled) settlePreparationCancellation();

    // Clear pending-message delivery state — replayed cloud.message.queued
    // events following the snapshot will repopulate it with the current truth.
    // Failed entries survive the reconnect so the row keeps its recovery
    // affordance.
    retainFailedMessages();

    notify();
  }

  function process(event: ServiceEvent): void {
    switch (event.type) {
      case 'session.status':
        processSessionStatus(event);
        break;
      case 'stopped':
        processStopped(event);
        break;
      case 'session.error':
        processSessionError(event);
        break;
      case 'session.created':
        processSessionCreated(event);
        break;
      case 'session.updated':
        processSessionUpdated(event);
        break;
      case 'question.asked':
        processQuestionAsked(event);
        break;
      case 'question.replied':
        processQuestionResolved(event.requestId);
        break;
      case 'question.rejected':
        processQuestionResolved(event.requestId);
        break;
      case 'question.unreadable':
        processQuestionUnreadable(event.requestId);
        break;
      case 'permission.asked':
        processPermissionAsked(
          event.requestId,
          event.permission,
          event.patterns,
          event.metadata,
          event.always
        );
        break;
      case 'permission.replied':
        processPermissionResolved(event.requestId);
        break;
      case 'permission.unreadable':
        processPermissionUnreadable(event.requestId);
        break;
      case 'suggestion.shown':
        processSuggestionShown(event);
        break;
      case 'suggestion.accepted':
      case 'suggestion.dismissed':
        processSuggestionResolved(event.requestId);
        break;
      case 'preparing':
        processPreparing(event);
        break;
      case 'autocommit_started':
        processAutocommitStarted(event);
        break;
      case 'autocommit_completed':
        processAutocommitCompleted(event);
        break;
      case 'cloud.status':
        processCloudStatus(event);
        break;
      case 'connected':
        processConnected(event);
        break;
      case 'cloud.message.queued':
        processMessageQueued(event);
        break;
      case 'cloud.message.canceled':
        processMessageCanceled(event);
        break;
      case 'cloud.message.sent':
        processMessageSent(event);
        break;
      case 'cloud.message.completed':
        processMessageCompleted(event);
        break;
      case 'cloud.message.failed':
        processMessageFailed(event);
        break;
      case 'queue.changed':
        processQueueChanged(event);
        break;
      case 'session.idle':
      case 'session.turn.close':
      case 'warning':
      case 'bootstrap.complete':
        // No-op events
        break;
    }
  }

  function publishReplayEffects(batch: ServiceReplayBatch): void {
    for (const info of batch.infos.values()) {
      if (!batch.hadSessionInfo && isRootSession(info.id)) config.onSessionCreated?.(info);
      else config.onSessionUpdated?.(info);
    }
    if (batch.branch !== null) config.onBranchChanged?.(batch.branch);
    for (const entry of batch.questions) {
      if (!questions.some(current => current.requestId === entry.requestId)) {
        config.onQuestionResolved?.(entry.requestId);
      }
    }
    for (const entry of batch.permissions) {
      if (!permissions.some(current => current.requestId === entry.requestId)) {
        config.onPermissionResolved?.(entry.requestId);
      }
    }
    for (const entry of questions) {
      if (!batch.questions.includes(entry))
        config.onQuestionAsked?.(entry.requestId, entry.questions);
    }
    for (const entry of permissions) {
      if (!batch.permissions.includes(entry)) {
        config.onPermissionAsked?.(
          entry.requestId,
          entry.permission,
          entry.patterns,
          entry.metadata,
          entry.always
        );
      }
    }
    for (const [id, error] of batch.childErrors) config.onChildSessionError?.(id, error);
  }

  return {
    process,

    beginReplay(): void {
      if (replay) return;
      const batch: ServiceReplayBatch = {
        statusAtStart: status,
        questions,
        permissions,
        infos: new Map(),
        childErrors: new Map(),
        branch: null,
        hadSessionInfo: sessionInfo !== null,
      };
      replay = batch;
      config = {
        rootSessionId: initialConfig.rootSessionId,
        isDeliveryFailureResolved: initialConfig.isDeliveryFailureResolved,
        onSessionCreated: info => batch.infos.set(info.id, info),
        onSessionUpdated: info => batch.infos.set(info.id, info),
        onBranchChanged: branch => {
          batch.branch = branch;
        },
        onChildSessionError: (id, error) => batch.childErrors.set(id, error),
      };
    },

    endReplay(): void {
      const batch = replay;
      if (!batch) return;
      replay = null;
      config = initialConfig;
      publishReplayEffects(batch);
      if (status.type === 'error' && status !== batch.statusAtStart)
        config.onError?.(status.message);
      notify();
    },

    cancelReplay(): void {
      const batch = replay;
      replay = null;
      config = initialConfig;
      if (batch) {
        publishReplayEffects(batch);
        notify();
      }
    },

    getActivity: () => activity,
    getStatus: () => status,
    getCloudStatus: () => cloudStatus,
    getSetupLog: () => setupLog,
    getPreparationAttempts: () => preparationAttempts,
    getCommits: () => commits,
    clearCommits(): void {
      commits = [];
      notify();
    },
    clearPreparationAttempts(): void {
      preparationAttempts = [];
      pendingPreparationSteps = [];
      notify();
    },
    getQuestion: () => questions[0] ?? null,
    getPermission: () => permissions[0] ?? null,
    getUnreadableQuestions: () => unreadableQuestions,
    getUnreadablePermissions: () => unreadablePermissions,
    getSuggestion: () => suggestion,
    getSessionInfo: () => sessionInfo,
    getPendingMessages: () => pendingMessages,
    getActiveMessageId: () => activeMessageId,

    clearFailedMessage(messageId: string): boolean {
      pendingMessages.delete(messageId);
      if (terminalFailure?.messageId === messageId && terminalFailure.status === status) {
        // The removed failure is the one that set the terminal error and no
        // event has replaced that status since, so the error state goes with
        // it — the suppressed-at-replay path never applied it in the first
        // place.
        terminalFailure = null;
        status = IDLE_STATUS;
        terminated = false;
        completed = false;
        notify();
        return true;
      }
      notify();
      return false;
    },

    snapshot: () => ({
      activity,
      status,
      cloudStatus,
      setupLog,
      preparationAttempts,
      commits,
      sessionInfo,
      question: questions[0] ?? null,
      permission: permissions[0] ?? null,
      unreadableQuestions,
      unreadablePermissions,
      suggestion,
      pendingMessages,
    }),

    setActivity(next: SessionActivity): void {
      activity = next;
      notify();
    },

    setStatus(next: AgentStatus): void {
      status = next;
      notify();
    },

    setCloudStatus(next: CloudStatus | null): void {
      cloudStatus = next;
      notify();
    },

    subscribe(callback: () => void): () => void {
      subscribers.add(callback);
      return () => {
        subscribers.delete(callback);
      };
    },

    reset(): void {
      replay = null;
      config = initialConfig;
      activity = INITIAL_ACTIVITY;
      status = IDLE_STATUS;
      cloudStatus = null;
      setupLog = [];
      preparationAttempts = [];
      pendingPreparationSteps = [];
      commits = [];
      seenCommits.clear();
      sessionInfo = null;
      questions = [];
      unreadableQuestions = [];
      permissions = [];
      unreadablePermissions = [];
      suggestion = null;
      pendingMessages.clear();
      activeMessageId = null;
      terminalFailure = null;
      terminated = false;
      disconnectedSource = null;
      completed = false;
      notify();
    },
  };
}

export { createServiceState };
export type { ServiceState, ServiceStateConfig };
