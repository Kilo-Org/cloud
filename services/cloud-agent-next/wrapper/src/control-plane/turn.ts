import {
  assistantFailureMessage,
  classifyAssistantFailure,
  executionStoppedMessage,
  isAssistantInterrupt,
  missingAgentSlug,
  type AssistantFailureClassification,
} from '../../../src/shared/assistant-failure.js';
import { readAssistantUnknownSubtype } from '../../../src/shared/assistant-unknown-subtype.js';
import {
  CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT,
  CONTROL_PLANE_WRAPPER_FINALIZING_EVENT,
  controlPlaneFailureReasonSchema,
  type CodeReviewPublicationResult,
  type ControlPlaneAnswerReply,
  type ControlPlanePromptPayload,
  type ControlPlaneRouteSpec,
  type ControlPlaneWrapperFrame,
  type ControlPlaneWrapperOutcome,
  type GitLabReviewRecoveryWarning,
  type ReviewPublicationRecoveryProvider,
  type ReviewPublicationSummaryWrite,
  type ReviewPublicationSummaryWriteErrorClass,
} from '../../../src/shared/control-plane-protocol.js';
import type {
  CatalogRecoveryOutcome,
  ControlDiagnosticReporter,
} from '../../../src/shared/control-diagnostics.js';
import type { ControlPlaneTimers } from '../../../src/shared/control-plane-timers.js';
import type { IngestEvent } from '../../../src/shared/protocol.js';
import {
  BITBUCKET_REVIEW_TARGET_ENV,
  bitbucketReviewTargetSchema,
  type BitbucketReviewTarget,
} from '../../../src/shared/bitbucket-review-target.js';
import { slashCommandCatalogStatus } from '../../../src/shared/slash-commands.js';
import { runAutoCommit } from '../auto-commit.js';
import { createWorktreeGitExecutor } from '../control/worktree-git-operations.js';
import { autoCommitFailure, autoCommitRoots } from './auto-commit-roots.js';
import type { WorkloadIdentity } from './workload-identity.js';
import { isEnvironmentRoot, routeRoots, sameRoots, type RouteRoot } from './workspace-roots.js';
import { DEFAULT_CONDENSE_TIMEOUT_MS, type CondenseResult } from '../condense-on-complete.js';
import { childFromSessionCreated, eventKiloSessionId } from '../control/feed.js';
import { isDirectoryRewriteActive } from '../control/worktree-operations.js';
import type { KiloFeedEvent } from './kilo-event-feed.js';
import {
  activitySessionId,
  type HarnessActivity,
  type HarnessActivityEvent,
} from './harness-activity.js';
import { kiloActivity } from './kilo-message-activity.js';
import type { Harness, ModelCatalogCheck } from './harness.js';
import { createTurnCompletion, type TurnCompletion } from './turn-completion.js';
import { materializeMessageAttachments } from '../session-bootstrap.js';
import { isUnresponsiveRestart, type KiloRestartInfo } from './kilo-runtime.js';
import { runtimeHarnessKind } from './runtime-harness.js';
import type {
  SessionSupervisor,
  ExecutionIdentity,
  ExecutionFailure,
  ExecutionRetry,
} from './session-supervisor.js';
import { runtimeKey } from './prepare.js';
import { createReviewPublication } from './review-publication.js';
import {
  BITBUCKET_PUBLICATION_RECOVERY_PROMPT,
  GITLAB_PUBLICATION_RECOVERY_PROMPT,
  PUBLICATION_RECOVERY_PROMPT,
} from '../publication-recovery.js';
import { createMessageId } from '../../../src/shared/message-id.js';
import {
  gateResultFromProperties,
  permissionCategoryFromProperties,
} from '../../../src/shared/kilo-event-properties.js';
import { isInteractiveSessionOrigin } from '../../../src/shared/control-plane-permission.js';
import {
  CODE_REVIEW_ORIGIN,
  isCodeReviewReplayOrigin,
  isUnattendedReadOnlyReviewOrigin,
} from '../../../src/shared/review-origin.js';

const PROMPT_DELIVERY_TIMEOUT_MS = 120_000;
/** Prompts one turn can hold until its outcome. */
export const MAX_TURN_PROMPTS = 256;
/** Attachments one turn can hold; the downloader limits each one to 20 MiB. */
export const MAX_TURN_ATTACHMENTS = 128;
const SYNTHETIC_KILO_EVENTS = new Set(['server.connected', 'server.heartbeat']);

/**
 * Whether a runtime completes turns through native drain. A restarting runtime
 * has no client and reading `.client` throws; the harness kind is process-wide,
 * so a prompt accepted during the restart still gets the v2 completion owner.
 */
function hasNativeDrain(runtime: TurnKiloRuntime | undefined): boolean {
  if (runtime === undefined) return false;
  try {
    return runtime.client.drainSession !== undefined;
  } catch {
    return runtimeHarnessKind() === 'kilo2';
  }
}

/** The runtime's client, or the reason its getter gave (`kilo-runtime.ts`). */
function runtimeClient(runtime: TurnKiloRuntime | undefined): {
  client: Harness | undefined;
  unavailable: string | undefined;
} {
  try {
    return { client: runtime?.client, unavailable: undefined };
  } catch (error) {
    return {
      client: undefined,
      unavailable: error instanceof Error ? error.message : String(error),
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export type TurnTimers = ControlPlaneTimers['wrapper'];
export type TurnPhase = 'busy' | 'finalizing';

/** Structural view of the parts of `KiloRuntime` a turn needs. */
export type TurnKiloRuntime = {
  readonly nativeRuntimeId: string;
  readonly directory: string;
  readonly env: Record<string, string>;
  readonly client: Harness;
  ensure(): Promise<Harness>;
  isSuspected(): boolean;
  isRestarting(): boolean;
  isUnavailable(): boolean;
  isRetiredClient(client: Harness): boolean;
  sessionState(id: string): ReturnType<SessionSupervisor['state']>;
  hasLiveTreeExecutions(root: string): boolean | undefined;
  liveTreeExecutions(root: string): number[] | undefined;
  refreshActivity(): Promise<void>;
  applyPendingCredentials?(canRestart: () => boolean): Promise<boolean>;
  restartIdleCatalog?(canRestart: () => boolean, signal?: AbortSignal): Promise<boolean>;
};

export type TurnScheduler = {
  setInterval: (handler: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
  setTimeout: (handler: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => void;
};

export type TurnManagerDeps = {
  timers: ControlPlaneTimers;
  emit: (frame: ControlPlaneWrapperFrame) => void;
  runtimes: { get(key: string): TurnKiloRuntime | undefined };
  log?: (message: string) => void;
  onDiagnostic?: ControlDiagnosticReporter;
  /** The one native projector, for the normal `session_outcome` transition. */
  onNativeDiagnostic?: ControlDiagnosticReporter;
  /** Starts a bounded artifact flush when a turn reaches an outcome. */
  flushArtifacts?: () => void;
  now?: () => number;
  scheduler?: TurnScheduler;
  materializeAttachments?: typeof materializeMessageAttachments;
  runAutoCommit?: typeof runAutoCommit;
  /** Unprivileged workload identity for git operations such as auto-commit. */
  workload?: WorkloadIdentity;
  /** The wrapper's launch proxy and CA trust, for auto-commit git that keeps its identity. */
  wrapperNetwork?: Record<string, string>;
  /** The branch read reported with a completed turn; tests replace it. */
  readCurrentBranch?: (directory: string) => Promise<string>;
  runCondense?: (input: {
    kiloClient: Harness;
    kiloSessionId: string;
    directory: string;
    model: string;
    signal?: AbortSignal;
  }) => Promise<CondenseResult>;
};

type MaterializedPrompt = Awaited<ReturnType<typeof materializeMessageAttachments>>;
export type PendingPrompt = {
  payload: ControlPlanePromptPayload;
  receivedAt: number;
  /** The delivery deadline counts from this timestamp, set by a memory-hold release or while a serialized wait holds. */
  deliveryResumedAt?: number;
  nativeObserved?: boolean;
  acknowledged?: boolean;
  /**
   * A summary's native close, which later prompts wait for. Set at dispatch, so a close that
   * overtakes the response still counts; `respondedAt` starts the wait's delivery deadline.
   */
  nativeClose?: {
    resolve: () => void;
    respondedAt?: number;
    completedExecution?: { nativeRuntimeId: string; execution: number };
  };
  abort: AbortController;
  message?: Promise<MaterializedPrompt>;
  /** The prompt, compact or command call has been made to Kilo. */
  dispatched?: boolean;
};

export type Turn = {
  route: TurnRoute;
  phase: TurnPhase;
  submittedSinceIdle: boolean;
  idleWhileFinalizing: boolean;
  stepAbort?: AbortController;
  assistantMessageId?: string;
  /** Prompts received but not yet submitted because Kilo is restarting/suspected. */
  inbox: PendingPrompt[];
  /** Prompts received in this batch, kept (with their materialized message) until the outcome. */
  prompts: PendingPrompt[];
  completion?: TurnCompletion;
  /** Harnesses without a native drain retain their completed-close reconciliation. */
  deferredCompletion?: { nativeRuntimeId: string; execution: number; lastMessageId: string };
  /** Latched from the native supervisor for the one-time restart resubmission rule. */
  progressed: boolean;
  resubmitted: boolean;
  /** The initial review turn is waiting for its one catalog recovery restart. */
  catalogRecovery?: boolean;
  submitting: Promise<void>;
  publication?: ReturnType<typeof createReviewPublication>;
  gateResult?: 'pass' | 'fail';
  /** The branch observed when this turn settled, with its repository identity. */
  observedBranch?: { branch: string; repoFullName?: string };
};

type TurnRoute = {
  sessionId: string;
  kiloSessionId: string;
  directory: string;
  /** The launch repository's clone URL, to identify its root among several. */
  launchGitUrl?: string;
  /** The git roots: one at the directory, or one for each repository of a V2 environment. */
  roots: RouteRoot[];
  runtimeKey: string;
  createdOnPlatform?: string;
  githubReviewTarget?: ControlPlaneRouteSpec['githubReviewTarget'];
  reviewPublicationTarget?: ControlPlaneRouteSpec['reviewPublicationTarget'];
  /** The trusted Bitbucket review target from the released credential repository. */
  bitbucketReviewTarget?: BitbucketReviewTarget;
  secretEnvKeys?: readonly string[];
  automaticPermissions: Set<string>;
  automaticQuestions: Set<string>;
  /** Suppresses cancellation aftershocks until this route starts another native execution. */
  interruptedRuntimeId?: string;
};

type QueueState = 'ready' | 'queue' | 'unavailable';

/** Whether two review targets would publish to the same pull request. */
function sameReviewTarget(
  first: ControlPlaneRouteSpec['githubReviewTarget'],
  second: ControlPlaneRouteSpec['githubReviewTarget']
): boolean {
  if (first === undefined || second === undefined) return first === second;
  return (
    first.repo === second.repo &&
    first.pullRequestNumber === second.pullRequestNumber &&
    first.appType === second.appType &&
    first.botUserId === second.botUserId
  );
}

/** Whether two publication targets name the same provider pull request. */
function samePublicationTarget(
  first: ControlPlaneRouteSpec['reviewPublicationTarget'],
  second: ControlPlaneRouteSpec['reviewPublicationTarget']
): boolean {
  if (first === undefined || second === undefined) return first === second;
  return (
    first.platform === second.platform &&
    first.projectPath === second.projectPath &&
    first.mergeRequestIid === second.mergeRequestIid
  );
}

/**
 * The trusted Bitbucket review target the credential repository released for
 * this route. The provider CLI reads the same value from the same environment
 * variable on every write, so the wrapper credits only a write to that pull
 * request.
 */
function bitbucketReviewTargetOf(spec: ControlPlaneRouteSpec): BitbucketReviewTarget | undefined {
  const raw = spec.env?.[BITBUCKET_REVIEW_TARGET_ENV];
  if (raw === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const parsed = bitbucketReviewTargetSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Whether two Bitbucket review targets name the same pull request and head. */
function sameBitbucketReviewTarget(
  first: BitbucketReviewTarget | undefined,
  second: BitbucketReviewTarget | undefined
): boolean {
  if (first === undefined || second === undefined) return first === second;
  return (
    first.pullRequestId === second.pullRequestId && first.expectedHeadSha === second.expectedHeadSha
  );
}

/**
 * Whether a re-registration still names the same workspace binding: the native
 * session turns dispatch to, the checkout they run in, the roots they commit and
 * the origin their review is published to. The runtime key is deliberately not
 * part of it: a route that moves to another key is still the same workspace, and
 * an execution that already started stays owned by the runtime that started it.
 */
function sameRegisteredBinding(previous: TurnRoute, next: TurnRoute): boolean {
  return (
    previous.kiloSessionId === next.kiloSessionId &&
    previous.directory === next.directory &&
    previous.createdOnPlatform === next.createdOnPlatform &&
    sameReviewTarget(previous.githubReviewTarget, next.githubReviewTarget) &&
    samePublicationTarget(previous.reviewPublicationTarget, next.reviewPublicationTarget) &&
    sameBitbucketReviewTarget(previous.bitbucketReviewTarget, next.bitbucketReviewTarget) &&
    sameRoots(previous.roots, next.roots)
  );
}

type AutomaticPermissionReply =
  | { response: 'always' }
  | { response: 'reject'; message: string; failure: string };

/**
 * The wrapper's answer to a permission, or undefined when a person must answer.
 * Review origins and security remediation reject every permission. Other sessions
 * approve ordinary permissions. A CLI-enforced human approval waits for a person
 * only on an interactive origin; an unattended session rejects it so the turn
 * does not wait for an answer that never comes.
 */
function automaticPermissionReply(
  createdOnPlatform: string | undefined,
  properties: Record<string, unknown>
): AutomaticPermissionReply | undefined {
  if (
    !isUnattendedReadOnlyReviewOrigin(createdOnPlatform) &&
    createdOnPlatform !== 'security-remediation'
  ) {
    const metadata = properties.metadata;
    const requiresHuman =
      isRecord(metadata) && (metadata.skillShell === true || metadata.sandboxEscalation === true);
    if (!requiresHuman) return { response: 'always' };
    if (isInteractiveSessionOrigin(createdOnPlatform)) return undefined;
  }
  const origin = createdOnPlatform ?? 'unattended';
  return {
    response: 'reject',
    message: isUnattendedReadOnlyReviewOrigin(createdOnPlatform)
      ? `Permission rejected for ${origin} non-interactive mode. Continue using another read-only, non-interactive method if available.`
      : `Permission rejected for ${origin} non-interactive mode. Continue using another permitted method if available.`,
    failure: `${origin.charAt(0).toUpperCase()}${origin.slice(1)} permission rejection failed`,
  };
}

/** The client may wrap the fetch abort as the `cause` of its own error. */
function isCancelledBy(error: unknown, signal: AbortSignal): boolean {
  let current: unknown = error;
  for (let depth = 0; signal.aborted && depth < 5 && current instanceof Error; depth++) {
    if (current === signal.reason || current.name === 'AbortError') return true;
    current = current.cause;
  }
  return false;
}

function hasUndispatchedPrompt(turn: Pick<Turn, 'prompts'>): boolean {
  return turn.prompts.some(entry => entry.dispatched !== true);
}

/**
 * Kilo sets a `retry` status only from its model-provider retry policy, so retry
 * text the classifier does not recognize (for example the gateway's "Provider
 * returned error" 429) is still a provider failure, never `unknown`.
 */
function retryFailure(retry: ExecutionRetry): AssistantFailureClassification {
  const failure = classifyAssistantFailure(retry);
  return failure.reason === 'unknown'
    ? {
        ...failure,
        reason: 'provider_unavailable',
        safeMessage: assistantFailureMessage('provider_unavailable'),
      }
    : failure;
}

/** Non-fatal notice for a turn whose Kilo is held under memory pressure; nothing acts on it. */
export const MEMORY_HOLD_WARNING =
  'Kilo is not responding while the sandbox is low on memory. Waiting for it to recover before restarting it.';

export type TurnManager = ReturnType<typeof createTurnManager>;

export function createTurnManager(deps: TurnManagerDeps) {
  const now = deps.now ?? Date.now;
  const scheduler = deps.scheduler ?? {
    setInterval: (handler, ms) => setInterval(handler, ms),
    clearInterval: handle => clearInterval(handle),
    setTimeout: (handler, ms) => setTimeout(handler, ms),
    clearTimeout: handle => clearTimeout(handle),
  };
  const materialize = deps.materializeAttachments ?? materializeMessageAttachments;
  const autoCommit = deps.runAutoCommit ?? runAutoCommit;
  const condense =
    deps.runCondense ??
    ((input: {
      kiloClient: Harness;
      kiloSessionId: string;
      directory: string;
      model: string;
      signal?: AbortSignal;
    }) =>
      input.kiloClient.condense({
        sessionId: input.kiloSessionId,
        directory: input.directory,
        model: input.model,
        signal: input.signal,
      }));

  const routes = new Map<string, TurnRoute>();
  const routeSpecs = new Map<string, ControlPlaneRouteSpec>();
  /** Session-scoped recovery state survives same-binding re-registration. */
  const reviewPromptDispatched = new Set<string>();
  const catalogRestartUsed = new Set<string>();

  function markDispatched(turn: Turn, pending: PendingPrompt): void {
    pending.dispatched = true;
    if (turn.route.createdOnPlatform === 'code-review')
      reviewPromptDispatched.add(turn.route.sessionId);
    turn.submittedSinceIdle = true;
    if (turn.phase === 'finalizing') turn.idleWhileFinalizing = false;
  }
  const commandPublications = new Map<string, { dirty: boolean; done: Promise<void> }>();
  const turns = new Map<string, Turn>();
  const factoryAnswersInFlight = new Set<string>();
  const interruptedFinalizations = new Map<
    string,
    { route: TurnRoute; abort: AbortController; done: Promise<void> }
  >();
  const turnByKiloSession = new Map<string, string>();
  const childRoots = new Map<string, string>();
  /** Runtime keys whose Kilo is held under memory pressure (`onRuntimeMemoryHold`). */
  const memoryHeldRuntimes = new Set<string>();
  const tickMs = 1_000;
  let tickHandle: ReturnType<typeof setInterval> | undefined;

  function log(message: string): void {
    deps.log?.(message);
  }

  function emitEvents(
    sessionId: string,
    events: Array<{ type: string; properties: Record<string, unknown> }>
  ): void {
    if (events.length === 0) return;
    deps.emit({ type: 'session.events', sessionId, events });
  }

  function emitWarning(
    sessionId: string,
    message: string,
    reviewRecoveryWarning?: GitLabReviewRecoveryWarning,
    reviewPublicationRecoveryProvider?: ReviewPublicationRecoveryProvider,
    reviewPublicationSummaryWrite?: ReviewPublicationSummaryWrite,
    reviewPublicationSummaryWriteErrorClass?: ReviewPublicationSummaryWriteErrorClass
  ): void {
    log(`turn: warning - ${message}`);
    emitEvents(sessionId, [
      {
        type: 'error',
        properties: {
          error: message,
          fatal: false,
          // The property keeps its original GitLab-compatible name; the provider names the event.
          ...(reviewRecoveryWarning === undefined
            ? {}
            : { gitLabReviewRecoveryWarning: reviewRecoveryWarning }),
          ...(reviewPublicationRecoveryProvider === undefined
            ? {}
            : { reviewPublicationRecoveryProvider }),
          ...(reviewPublicationSummaryWrite === undefined ? {} : { reviewPublicationSummaryWrite }),
          ...(reviewPublicationSummaryWriteErrorClass === undefined
            ? {}
            : { reviewPublicationSummaryWriteErrorClass }),
        },
      },
    ]);
  }

  /**
   * Sends one countable GitHub publication result. The Sandbox DO logs it and
   * drops it from the forwarded batch, so it never becomes session content.
   */
  function emitReviewPublicationResult(
    sessionId: string,
    result: CodeReviewPublicationResult
  ): void {
    emitEvents(sessionId, [
      {
        type: CONTROL_PLANE_REVIEW_PUBLICATION_RESULT_EVENT,
        properties: { ...result },
      },
    ]);
  }

  /** The runtime's current execution for this route's root, or undefined when none is live. */
  function liveNativeState(turn: Turn): ReturnType<TurnKiloRuntime['sessionState']> {
    return deps.runtimes.get(turn.route.runtimeKey)?.sessionState(turn.route.kiloSessionId);
  }

  /**
   * The command/summary a later prompt is queued behind in the serialized submission chain: it was
   * handed to Kilo, Kilo observed it and still has a live execution for the route, and its
   * submission (the HTTP response, and for a summary its native close) has not settled, so the
   * follower cannot dispatch yet. Once that execution ends there is no native bound left and the
   * follower is no longer exempt.
   */
  function blockedBySerializedCommand(turn: Turn, entry: PendingPrompt): boolean {
    if (liveNativeState(turn) === undefined) return false;
    for (const earlier of turn.prompts) {
      if (earlier === entry) return false;
      if (earlier.dispatched === true && earlier.acknowledged !== true) {
        return earlier.nativeObserved === true && earlier.payload.turn.type === 'command';
      }
    }
    return false;
  }

  /**
   * A summary responded and waits for its close while its native execution is still live, so the
   * native supervisor bounds the wait.
   */
  function supervisedCloseWait(turn: Turn, entry: PendingPrompt): boolean {
    return entry.nativeClose?.respondedAt !== undefined && liveNativeState(turn) !== undefined;
  }

  /** Record every accepted supervised wait, so the waiting entry's own deadline is not charged for it. */
  function refreshSerializedWaits(turn: Turn): void {
    for (const entry of turn.prompts) {
      const followerWait = !entry.nativeObserved && blockedBySerializedCommand(turn, entry);
      if (
        turn.completion &&
        entry.nativeObserved &&
        !entry.acknowledged &&
        entry.nativeClose?.respondedAt === undefined
      ) {
        if (liveNativeState(turn) !== undefined) entry.deliveryResumedAt = undefined;
        else entry.deliveryResumedAt ??= now();
      } else if (followerWait || supervisedCloseWait(turn, entry)) entry.deliveryResumedAt = now();
    }
  }

  /**
   * Kilo has not observed this prompt, or a responded summary's native close, within the 120 s
   * delivery deadline. The deadline does not run while the runtime is memory-held or while a native
   * execution still supervises the wait (a follower behind a command/summary Kilo accepted, or a
   * summary's close wait); `tick` refreshes the deadline during either pause, so it is not charged
   * to the entry when the wait ends. This predicate has no side effects.
   */
  function deliveryExpired(turn: Turn, entry: PendingPrompt): boolean {
    if (
      (turn.completion && entry.acknowledged && entry.nativeObserved) ||
      memoryHeldRuntimes.has(turn.route.runtimeKey) ||
      supervisedCloseWait(turn, entry)
    )
      return false;
    const respondedAt = entry.nativeClose?.respondedAt;
    if (
      respondedAt === undefined &&
      ((entry.nativeObserved && (!turn.completion || liveNativeState(turn) !== undefined)) ||
        blockedBySerializedCommand(turn, entry))
    )
      return false;
    const from = Math.max(respondedAt ?? entry.receivedAt, entry.deliveryResumedAt ?? 0);
    return now() - from >= PROMPT_DELIVERY_TIMEOUT_MS;
  }

  function lastReceivedMessageId(turn: Turn): string {
    return turn.prompts.at(-1)?.payload.messageId ?? '';
  }

  /**
   * Whether a failure belongs to the Bitbucket publication recovery prompt rather
   * than the review's own turn. That prompt runs only after the review's own turn
   * completed, so its failure must keep the completed review: a failed review
   * would also make the completion callback skip publication verification. Every
   * failure route settles through `sendOutcome`, which applies this in one place,
   * and the warning is emitted once per review.
   */
  function recoveryOwnsFailure(turn: Turn): boolean {
    if (turn.publication?.bitbucketRecoveryOwnsTurn() !== true) return false;
    const telemetry = turn.publication.summaryWriteTelemetry();
    emitWarning(
      turn.route.sessionId,
      'Review publication recovery failed',
      'recovery_failed',
      'bitbucket',
      telemetry?.summaryWrite,
      telemetry?.errorClass
    );
    return true;
  }

  /**
   * Reads the branch the agent is on for the route's first root. It runs on
   * every completed turn, independent of auto-commit, so a plain `git switch`
   * reaches display and restore.
   */
  async function observeBranch(
    turn: Turn
  ): Promise<{ branch: string; repoFullName?: string } | undefined> {
    const runtime = deps.runtimes.get(turn.route.runtimeKey);
    // An environment may list any repository first. The launch repository is
    // the one whose clone URL matches the route's git source.
    const root =
      turn.route.roots.find(root => root.gitUrl === turn.route.launchGitUrl) ?? turn.route.roots[0];
    const directory = root?.directory ?? turn.route.directory;
    try {
      const branch = deps.readCurrentBranch
        ? await deps.readCurrentBranch(directory)
        : ((await createWorktreeGitExecutor({
            directory,
            ...(runtime?.env === undefined ? {} : { env: runtime.env }),
            ...(deps.workload === undefined ? {} : { workload: deps.workload }),
          }).currentBranch()) ?? '');
      return branch.length === 0
        ? undefined
        : {
            branch,
            ...(root?.repoFullName === undefined ? {} : { repoFullName: root.repoFullName }),
          };
    } catch {
      return undefined;
    }
  }

  function sendOutcome(
    turn: Turn,
    status: 'completed' | 'failed' | 'cancelled',
    reason?: string,
    facts?: Pick<
      ControlPlaneWrapperOutcome,
      'assistantReason' | 'providerOwnership' | 'assistantUnknownSubtype'
    >
  ): void {
    // A Bitbucket recovery prompt runs after the review's own completed turn, so
    // its failure settles the review as completed and drops the failure details.
    if (status === 'failed' && recoveryOwnsFailure(turn)) {
      status = 'completed';
      reason = undefined;
      facts = undefined;
    }
    // A turn can settle without another recovery decision; report the final
    // result before the outcome so a failed recovery never leaves only a prompt.
    turn.publication?.finalizeResult();
    // Name the last prompt the wrapper RECEIVED. For a failure that settles a
    // queued-but-unsent prompt too, so it cannot sit accepted until the
    // backstop; for `completed` this is safe because completion requires every
    // received prompt to have been dispatched, and dispatch order is receipt
    // order.
    const lastMessageId = lastReceivedMessageId(turn);
    deps.emit({
      type: 'session.outcome',
      sessionId: turn.route.sessionId,
      status,
      ...(reason === undefined ? {} : { reason }),
      ...(facts?.assistantReason === undefined ? {} : { assistantReason: facts.assistantReason }),
      ...(facts?.providerOwnership === undefined
        ? {}
        : { providerOwnership: facts.providerOwnership }),
      // The connection decides whether the receiving socket gets the subtype;
      // a disconnected turn keeps it so a supporting Worker receives it after
      // the reconnect.
      ...(facts?.assistantUnknownSubtype === undefined
        ? {}
        : { assistantUnknownSubtype: facts.assistantUnknownSubtype }),
      lastMessageId,
      ...(turn.observedBranch === undefined
        ? {}
        : {
            branch: turn.observedBranch.branch,
            ...(turn.observedBranch.repoFullName === undefined
              ? {}
              : { branchRepoFullName: turn.observedBranch.repoFullName }),
          }),
      ...(status === 'completed' && turn.gateResult !== undefined
        ? { gateResult: turn.gateResult }
        : {}),
    });
    // Closed native record for every status. `outcomeReason` is the parsed
    // failure enum only; an assistant `safeMessage` does not parse and is never
    // copied. `assistantReason` stays on the socket frame.
    const outcomeReason = controlPlaneFailureReasonSchema.safeParse(reason);
    deps.onNativeDiagnostic?.('wrapper.lifecycle', {
      phase: 'session_outcome',
      status,
      sessionId: turn.route.sessionId,
      ...(outcomeReason.success ? { outcomeReason: outcomeReason.data } : {}),
    });
    // Do not delay the outcome: the flush bounds itself and runs off this path.
    deps.flushArtifacts?.();
    resetTurn(turn.route.sessionId);
    maybeApplyPendingCredentials(turn.route.runtimeKey);
  }

  function resetTurn(sessionId: string): void {
    if (!turns.has(sessionId)) return;
    turns.get(sessionId)?.completion?.dispose();
    for (const pending of turns.get(sessionId)?.prompts ?? []) pending.abort.abort();
    turns.get(sessionId)?.publication?.dispose();
    turns.delete(sessionId);
    stopTickIfIdle();
  }

  /** Ends a turn without an outcome and stops the work it still has in flight. */
  function abandonTurn(sessionId: string, reason: string): void {
    turns.get(sessionId)?.stepAbort?.abort(new Error(reason));
    resetTurn(sessionId);
  }

  async function applyPendingCredentials(runtimeKeyValue: string): Promise<void> {
    const runtime = deps.runtimes.get(runtimeKeyValue);
    if (runtime?.applyPendingCredentials === undefined) return;
    try {
      await runtime.applyPendingCredentials(() => canRestartRuntime(runtimeKeyValue));
    } catch {
      // The next idle retries; a failed credential restart never fails a turn.
    }
  }

  function maybeApplyPendingCredentials(runtimeKeyValue: string): void {
    if (!canRestartRuntime(runtimeKeyValue)) return;
    void applyPendingCredentials(runtimeKeyValue);
  }

  function canRestartRuntime(runtimeKeyValue: string): boolean {
    return (
      turnsForRuntimeKey(runtimeKeyValue).length === 0 &&
      ![...interruptedFinalizations.values()].some(
        entry => entry.route.runtimeKey === runtimeKeyValue
      )
    );
  }

  /**
   * The selected runtime is dedicated to this review and has no live native
   * work. Explicit allocations can omit `runtimeIsolation` and use a directory
   * key, so isolation is proven from the actual routes, turns and runtime
   * execution state, never from a sandbox kind.
   */
  function canRestartReviewRuntime(turn: Turn, pending: PendingPrompt): boolean {
    const route = turn.route;
    const signal = pending.abort.signal;
    const currentRoute = routes.get(route.sessionId);
    if (
      turns.get(route.sessionId) !== turn ||
      currentRoute === undefined ||
      (currentRoute !== route && !sameRegisteredBinding(route, currentRoute)) ||
      pending.dispatched === true ||
      signal.aborted ||
      turn.prompts[0] !== pending ||
      turn.prompts.some(entry => entry.dispatched === true)
    )
      return false;
    const runtime = deps.runtimes.get(route.runtimeKey);
    if (
      runtime === undefined ||
      runtime.restartIdleCatalog === undefined ||
      runtime.isSuspected() ||
      runtime.isRestarting() ||
      runtime.isUnavailable() ||
      runtime.sessionState(route.kiloSessionId) !== undefined ||
      runtime.hasLiveTreeExecutions(route.kiloSessionId) !== false
    )
      return false;
    for (const other of routes.values()) {
      if (
        other.sessionId !== route.sessionId &&
        (other.runtimeKey === route.runtimeKey || other.directory === route.directory)
      )
        return false;
    }
    for (const other of turns.values()) {
      if (other !== turn && other.route.runtimeKey === route.runtimeKey) return false;
    }
    for (const entry of interruptedFinalizations.values()) {
      if (entry.route.runtimeKey === route.runtimeKey) return false;
    }
    return true;
  }

  function canRecoverReviewCatalog(turn: Turn, pending: PendingPrompt): boolean {
    const route = turn.route;
    return (
      route.createdOnPlatform === 'code-review' &&
      !reviewPromptDispatched.has(route.sessionId) &&
      !catalogRestartUsed.has(route.sessionId) &&
      pending.payload.turn.type === 'prompt' &&
      pending.payload.agent.model !== undefined &&
      canRestartReviewRuntime(turn, pending)
    );
  }

  async function probeReviewCatalog(
    client: Harness,
    route: TurnRoute,
    model: string,
    signal: AbortSignal
  ): Promise<ModelCatalogCheck> {
    if (client.checkModelCatalog === undefined) return { state: 'unavailable' };
    try {
      return await client.checkModelCatalog({
        sessionId: route.kiloSessionId,
        directory: route.directory,
        model,
        signal,
      });
    } catch {
      return { state: 'unavailable' };
    }
  }

  function waitForCatalogRestart(
    work: Promise<boolean>,
    signal: AbortSignal
  ): Promise<boolean | undefined> {
    if (signal.aborted) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const onAbort = () => resolve(undefined);
      signal.addEventListener('abort', onAbort, { once: true });
      work.then(
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve(false);
        }
      );
    });
  }

  /**
   * Bounded pre-dispatch recovery for the initial Code Review prompt. A settled
   * transient catalog failure on an exclusive idle runtime gets one process
   * restart through the lifecycle owner, then the catalog is rechecked before
   * the same prompt is dispatched once. Every other path keeps its old result.
   */
  function recoveryAbortOutcome(signal: AbortSignal): CatalogRecoveryOutcome {
    return signal.reason instanceof Error && signal.reason.message === 'Prompt delivery timed out'
      ? 'delivery_failed'
      : 'cancelled';
  }

  async function recoverReviewCatalogBeforeDispatch(
    turn: Turn,
    pending: PendingPrompt,
    runtime: TurnKiloRuntime,
    client: Harness
  ): Promise<Harness> {
    const route = turn.route;
    const signal = pending.abort.signal;
    if (!canRecoverReviewCatalog(turn, pending)) return client;
    const model = pending.payload.agent.model;
    if (model === undefined || client.checkModelCatalog === undefined) return client;
    const check = await probeReviewCatalog(client, route, model, signal);
    if (signal.aborted || check.state !== 'transient_failure') return client;
    if (runtime.restartIdleCatalog === undefined) return client;
    catalogRestartUsed.add(route.sessionId);
    turn.catalogRecovery = true;
    log(
      `turn: catalog recovery restart session=${route.sessionId} kind=${check.kind}${
        check.status === undefined ? '' : ` status=${check.status}`
      }`
    );
    let outcome: CatalogRecoveryOutcome = 'restart_failed';
    try {
      const restarted = await waitForCatalogRestart(
        runtime.restartIdleCatalog(() => canRestartReviewRuntime(turn, pending), signal),
        signal
      );
      if (signal.aborted) {
        outcome = recoveryAbortOutcome(signal);
        log(`turn: catalog recovery aborted session=${route.sessionId} phase=restart`);
        return client;
      }
      if (restarted !== true) {
        outcome = 'restart_failed';
        log(`turn: catalog recovery not restarted session=${route.sessionId} reason=refused`);
        return client;
      }
      let next: Harness;
      try {
        next = await runtime.ensure();
      } catch (error) {
        outcome = signal.aborted ? recoveryAbortOutcome(signal) : 'restart_failed';
        log(
          `turn: catalog recovery start failed session=${route.sessionId} error=${
            error instanceof Error ? error.message : String(error)
          }`
        );
        return client;
      }
      if (signal.aborted || turns.get(route.sessionId) !== turn) {
        outcome = signal.aborted ? recoveryAbortOutcome(signal) : 'cancelled';
        return next;
      }
      const verified = await probeReviewCatalog(next, route, model, signal);
      if (signal.aborted) {
        outcome = recoveryAbortOutcome(signal);
        log(`turn: catalog recovery aborted session=${route.sessionId} phase=recheck`);
        return next;
      }
      outcome = verified.state === 'ready' ? 'recovered' : 'unresolved';
      log(
        `turn: catalog recovery ${
          verified.state === 'ready' ? 'recovered' : 'unresolved'
        } session=${route.sessionId} state=${verified.state}`
      );
      return next;
    } finally {
      turn.catalogRecovery = false;
      deps.onDiagnostic?.('wrapper.lifecycle', {
        phase: 'catalog_recovery',
        catalogFailureKind: check.kind,
        ...(check.status === undefined ? {} : { catalogFailureStatus: check.status }),
        catalogRecoveryOutcome: outcome,
        sessionId: route.sessionId,
        kiloSessionId: route.kiloSessionId,
      });
    }
  }

  function queueState(route: TurnRoute): QueueState {
    const runtime = deps.runtimes.get(route.runtimeKey);
    if (runtime === undefined || runtime.isUnavailable()) return 'unavailable';
    if (
      runtime.isRestarting() ||
      runtime.isSuspected() ||
      runtime.sessionState(route.kiloSessionId)?.activity === 'stopping'
    )
      return 'queue';
    return 'ready';
  }

  function ensureTick(): void {
    if (tickHandle !== undefined) return;
    if (turns.size === 0) return;
    tickHandle = scheduler.setInterval(() => tick(), tickMs);
  }

  function stopTickIfIdle(): void {
    if (tickHandle === undefined || turns.size > 0) return;
    scheduler.clearInterval(tickHandle);
    tickHandle = undefined;
  }

  function createTurn(route: TurnRoute): Turn {
    const turn: Turn = {
      route,
      phase: 'busy',
      submittedSinceIdle: false,
      idleWhileFinalizing: false,
      inbox: [],
      prompts: [],
      progressed: false,
      resubmitted: false,
      submitting: Promise.resolve(),
    };
    const submitPublication = (client: Harness, signal: AbortSignal) => {
      const agent = turn.prompts.at(-1)?.payload.agent;
      const prompt =
        route.reviewPublicationTarget !== undefined
          ? GITLAB_PUBLICATION_RECOVERY_PROMPT
          : route.bitbucketReviewTarget !== undefined
            ? BITBUCKET_PUBLICATION_RECOVERY_PROMPT
            : PUBLICATION_RECOVERY_PROMPT;
      return client.submit({
        sessionId: route.kiloSessionId,
        directory: route.directory,
        messageId: createMessageId(),
        prompt,
        ...(agent?.mode ? { agent: agent.mode } : {}),
        ...(agent?.model ? { model: agent.model } : {}),
        ...(agent?.variant ? { variant: agent.variant } : {}),
        signal,
      });
    };
    if (hasNativeDrain(deps.runtimes.get(route.runtimeKey)))
      turn.completion = createTurnCompletion({
        route,
        prompts: () => turn.prompts,
        submission: () => turn.submitting,
        publication: () => turn.publication,
        runtime: () => deps.runtimes.get(route.runtimeKey),
        isActive: () => turns.get(route.sessionId) === turn,
        scheduler,
        quietDrainMs: deps.timers.wrapper.noProgressMs,
        attemptId: () => routeSpecs.get(route.sessionId)?.attemptId,
        reserveDelivery: barrier => {
          turn.submitting = turn.submitting.then(() => barrier);
        },
        submitPublication,
        interruptAndFinalize: (client, nativeRuntimeId) => {
          route.interruptedRuntimeId = nativeRuntimeId;
          void finalizeInterruptedTurn(turn, abortKilo(route, client));
        },
        autoCommit: (client, signal, beforeCommit, branchAccepted) =>
          runAutoCommitStep(turn, client, signal, beforeCommit, branchAccepted),
        condense: (client, signal) => runCondenseStep(turn, client, signal),
        observeBranch: () => observeBranch(turn),
        observedBranch: branch => {
          turn.observedBranch = branch;
        },
        finalizing: () =>
          emitEvents(route.sessionId, [
            { type: CONTROL_PLANE_WRAPPER_FINALIZING_EVENT, properties: {} },
          ]),
        warn: message => emitWarning(route.sessionId, message),
        log,
        diagnostic: deps.onDiagnostic,
        outcome: (status, reason) => sendOutcome(turn, status, reason),
        nativeFailure: error => onKiloError(turn, { error }),
      });
    turns.set(route.sessionId, turn);
    if (memoryHeldRuntimes.has(route.runtimeKey)) emitWarning(route.sessionId, MEMORY_HOLD_WARNING);
    // Live code review publishes through the trusted publisher. Replay sessions
    // have no publisher target and return findings through submit_eval_review.
    if (route.createdOnPlatform === CODE_REVIEW_ORIGIN) {
      turn.publication = createReviewPublication({
        target: route.githubReviewTarget,
        ...(route.reviewPublicationTarget === undefined
          ? {}
          : { reviewPublicationTarget: route.reviewPublicationTarget }),
        ...(route.bitbucketReviewTarget === undefined
          ? {}
          : { bitbucketReviewTarget: route.bitbucketReviewTarget }),
        awaitSubmissionResponse: turn.completion !== undefined,
        scheduler,
        submit: async signal => {
          if (turn.completion) return turn.completion.submitPublication(signal);
          const runtime = deps.runtimes.get(route.runtimeKey);
          if (!runtime) throw new Error('Kilo runtime unavailable');
          turn.submittedSinceIdle = true;
          turn.deferredCompletion = undefined;
          await submitPublication(runtime.client, signal);
        },
        abortAndResume: () => {
          if (turns.get(route.sessionId) !== turn) return;
          if (turn.completion) {
            turn.completion.cleanupPublication();
            return;
          }
          turn.phase = 'finalizing';
          turn.submittedSinceIdle = false;
          void abortKilo(route).then(() => {
            if (turns.get(route.sessionId) !== turn) return;
            turn.phase = 'busy';
            void finalize(turn);
          });
        },
        warn: (message, reason, summaryWrite, summaryWriteErrorClass) =>
          emitWarning(
            route.sessionId,
            message,
            reason,
            route.reviewPublicationTarget?.platform ??
              (route.bitbucketReviewTarget === undefined ? undefined : 'bitbucket'),
            summaryWrite,
            summaryWriteErrorClass
          ),
        report: result => emitReviewPublicationResult(route.sessionId, result),
      });
    }
    ensureTick();
    return turn;
  }

  function refreshActivity(key: string): void {
    const runtime = deps.runtimes.get(key);
    if (!runtime) return;
    for (const turn of turnsForRuntimeKey(key)) {
      const state = runtime.sessionState(turn.route.kiloSessionId);
      if (state?.progressed) turn.progressed = true;
      if (state) {
        for (const pending of turn.prompts) {
          if (pending.dispatched && (pending.acknowledged || state.startedAt >= pending.receivedAt))
            pending.nativeObserved = true;
        }
      }
      if (!turn.completion) {
        const deferred = turn.deferredCompletion;
        if (deferred === undefined) continue;
        if (state !== undefined) {
          if (
            state.nativeRuntimeId !== deferred.nativeRuntimeId ||
            state.execution !== deferred.execution
          )
            turn.deferredCompletion = undefined;
          continue;
        }
        turn.deferredCompletion = undefined;
        for (const pending of turn.prompts) pending.nativeClose?.resolve();
        if (lastReceivedMessageId(turn) === deferred.lastMessageId) void finalize(turn);
        continue;
      }
      for (const pending of turn.prompts) {
        const close = pending.nativeClose;
        if (!close?.completedExecution) continue;
        if (!state) close.resolve();
        else if (
          state.nativeRuntimeId !== close.completedExecution.nativeRuntimeId ||
          state.execution !== close.completedExecution.execution
        )
          close.completedExecution = undefined;
      }
      turn.completion.refresh();
      refreshSerializedWaits(turn);
    }
  }

  /**
   * Kilo cannot take the prompt now, or an earlier-received prompt is still parked undispatched.
   * Parking behind it keeps dispatch order equal to receipt order; the next drain re-chains both.
   */
  function mustPark(turn: Turn, pending: PendingPrompt): boolean {
    if (interruptedFinalizations.has(turn.route.sessionId)) return true;
    if (queueState(turn.route) === 'queue') return true;
    for (const earlier of turn.prompts) {
      if (earlier === pending) return false;
      if (earlier.dispatched !== true) return true;
    }
    return false;
  }

  function park(turn: Turn, pending: PendingPrompt): void {
    if (!turn.inbox.includes(pending)) turn.inbox.push(pending);
  }

  function chainSubmit(turn: Turn, pending: PendingPrompt): void {
    const prompts = turn.prompts;
    turn.submitting = turn.submitting
      .then(() => submitPayloadInner(turn, pending, prompts))
      .catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        log(`turn: prompt submission failed - ${message}`);
        if (turns.get(turn.route.sessionId) === turn) {
          sendOutcome(turn, 'failed', 'prompt_failed');
        }
      });
  }

  async function submitPayloadInner(
    turn: Turn,
    pending: PendingPrompt,
    prompts: PendingPrompt[]
  ): Promise<void> {
    const isCurrent = () => turns.get(turn.route.sessionId) === turn && turn.prompts === prompts;
    if (!isCurrent()) {
      // The turn already reached a terminal outcome (Stop, failure or restart),
      // which settled everything the wrapper received. Sending it again would
      // run a message the user already terminalized.
      return;
    }
    // Download attachments only for a prompt that can be dispatched now.
    if (mustPark(turn, pending)) {
      park(turn, pending);
      return;
    }
    const route = turn.route;
    const runtime = deps.runtimes.get(route.runtimeKey);
    if (runtime === undefined) throw new Error('Kilo runtime is unavailable');
    const model = pending.payload.agent.model;
    let message: MaterializedPrompt | undefined;
    if (pending.payload.turn.type === 'prompt') {
      // Materialize once: a resubmission after a restart reuses the parts that
      // are already on disk under the same message id.
      pending.message ??= materialize(
        {
          id: pending.payload.messageId,
          prompt: pending.payload.turn.prompt,
          parts: pending.payload.turn.parts,
          attachments: pending.payload.attachments,
        },
        {
          signal: pending.abort.signal,
          ...(deps.workload === undefined ? {} : { workloadGid: deps.workload.gid }),
        }
      );
      message = await pending.message;
    }
    if (!isCurrent()) return;
    if (mustPark(turn, pending)) {
      park(turn, pending);
      return;
    }
    const client = await runtime.ensure();
    if (!isCurrent()) return;
    if (runtime.isRetiredClient(client) || mustPark(turn, pending)) {
      park(turn, pending);
      return;
    }
    const dispatchSignal = pending.abort.signal;
    let selected = client;
    if (pending.payload.turn.type === 'prompt' && route.createdOnPlatform === 'code-review') {
      selected = await recoverReviewCatalogBeforeDispatch(turn, pending, runtime, client);
      if (!isCurrent() || dispatchSignal.aborted) return;
      if (runtime.isRetiredClient(selected) || mustPark(turn, pending)) {
        park(turn, pending);
        return;
      }
    }
    try {
      if (pending.payload.turn.type === 'prompt') {
        if (message === undefined) throw new Error('Prompt attachments were not materialized');
        // Now handed to Kilo. The mark lives on the prompt, so a resubmission of
        // the same messageId cannot outrun the receipt count.
        markDispatched(turn, pending);
        await selected.submit({
          sessionId: route.kiloSessionId,
          directory: route.directory,
          signal: pending.abort.signal,
          messageId: pending.payload.messageId,
          agent: pending.payload.agent.mode,
          ...(pending.payload.agent.variant === undefined
            ? {}
            : { variant: pending.payload.agent.variant }),
          ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
          ...(message.parts === undefined ? {} : { parts: message.parts }),
          ...(pending.payload.context === undefined ? {} : { context: pending.payload.context }),
          ...(pending.payload.wakeup === undefined ? {} : { wakeup: pending.payload.wakeup }),
          ...(model === undefined ? {} : { model }),
        });
      } else if (pending.payload.turn.command === 'compact') {
        if (model === undefined) throw new Error('Compact requires a model');
        const closed = Promise.withResolvers<void>();
        const nativeClose: NonNullable<PendingPrompt['nativeClose']> = { resolve: closed.resolve };
        const cancelClose = () => closed.reject(dispatchSignal.reason);
        pending.nativeClose = nativeClose;
        markDispatched(turn, pending);
        try {
          const compacted = await selected.compact({
            sessionId: route.kiloSessionId,
            directory: route.directory,
            messageId: pending.payload.messageId,
            signal: pending.abort.signal,
            model,
          });
          if (!isCurrent()) return;
          dispatchSignal.throwIfAborted();
          if (compacted === 'replayed') {
            // The retired runtime feed is fenced; replay produces no new execution close.
            pending.acknowledged = true;
            pending.nativeObserved = true;
            void finalize(turn);
            return;
          }
          // The response can overtake the feed. Keep follow-ups undispatched until
          // the compact's close is processed, so it cannot complete newer work. Once
          // no native execution is live, the delivery deadline `tick` owns bounds the
          // wait and aborts it.
          nativeClose.respondedAt = now();
          dispatchSignal.throwIfAborted();
          dispatchSignal.addEventListener('abort', cancelClose, { once: true });
          await closed.promise;
        } finally {
          dispatchSignal.removeEventListener('abort', cancelClose);
          if (pending.nativeClose === nativeClose) pending.nativeClose = undefined;
        }
      } else {
        markDispatched(turn, pending);
        await selected.command({
          sessionId: route.kiloSessionId,
          directory: route.directory,
          signal: pending.abort.signal,
          command: pending.payload.turn.command,
          args: pending.payload.turn.arguments,
          messageId: pending.payload.messageId,
          agent: pending.payload.agent.mode,
          ...(pending.payload.agent.variant === undefined
            ? {}
            : { variant: pending.payload.agent.variant }),
          ...(model === undefined ? {} : { model }),
        });
      }
    } catch (error) {
      // A restart cancels the retired dispatch and resubmits the batch; that
      // cancellation must not fail the resubmitted turn.
      if (!isCurrent() && isCancelledBy(error, dispatchSignal)) return;
      if (runtime.isRetiredClient(selected) && selected.isUnavailableError(error)) return;
      throw error;
    }
    if (isCurrent()) {
      pending.acknowledged = true;
      refreshActivity(route.runtimeKey);
    }
  }

  function acceptPrompt(sessionId: string, payload: ControlPlanePromptPayload): void {
    const route = routes.get(sessionId);
    if (route === undefined) {
      log(`turn: prompt for unknown session ${sessionId}`);
      return;
    }
    const turn = turns.get(sessionId) ?? createTurn(route);
    // A delivery retry (spec §12) repeats the same messageId; it must not
    // double-count or be dispatched again.
    if (turn.prompts.some(entry => entry.payload.messageId === payload.messageId)) return;
    // This new prompt owns the turn now. A Bitbucket recovery prompt's failure
    // policy ends here, so a later failure fails the review normally.
    turn.publication?.releaseRecoveryOwnership();
    // The session drain is level-triggered and would wait for this new work.
    // Stop the old finalization instead, so the new prompt drives its own turn.
    turn.completion?.invalidate();
    const pending: PendingPrompt = { payload, receivedAt: now(), abort: new AbortController() };
    turn.prompts.push(pending);
    const attachments = turn.prompts.reduce(
      (total, entry) => total + (entry.payload.attachments?.length ?? 0),
      0
    );
    if (turn.prompts.length > MAX_TURN_PROMPTS || attachments > MAX_TURN_ATTACHMENTS) {
      // The outcome names the last received prompt, so it settles the whole
      // batch and no accepted message stays open.
      log(
        `turn: queue limit exceeded session=${sessionId} prompts=${turn.prompts.length} attachments=${attachments}`
      );
      // The route can be registered again mid-turn; the turn runs on its own runtime.
      void abortKilo(turn.route);
      turn.stepAbort?.abort(new Error('prompt queue limit exceeded'));
      sendOutcome(turn, 'failed', 'prompt_failed');
      return;
    }
    const state = queueState(route);
    if (state === 'unavailable') {
      sendOutcome(turn, 'failed', 'agent_unavailable');
      return;
    }
    if (state === 'queue') {
      turn.inbox.push(pending);
      return;
    }
    // A branch rewrite owns the checkout: park the prompt until it finishes.
    if (isDirectoryRewriteActive(route.directory)) {
      turn.inbox.push(pending);
      return;
    }
    chainSubmit(turn, pending);
  }

  function drainInbox(turn: Turn): void {
    if (turn.inbox.length === 0) return;
    if (interruptedFinalizations.has(turn.route.sessionId)) return;
    if (isDirectoryRewriteActive(turn.route.directory)) return;
    const state = queueState(turn.route);
    if (state === 'queue') return;
    if (state === 'unavailable') {
      sendOutcome(turn, 'failed', 'agent_unavailable');
      return;
    }
    const queued = turn.inbox.splice(0);
    for (const pending of queued) chainSubmit(turn, pending);
  }

  async function abortKilo(route: TurnRoute, client?: Harness): Promise<boolean> {
    try {
      const target = client ?? deps.runtimes.get(route.runtimeKey)?.client;
      if (!target) return false;
      return await target.interrupt({
        sessionId: route.kiloSessionId,
        directory: route.directory,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      log(`turn: Kilo abort failed session=${route.kiloSessionId}`);
      return false;
    }
  }

  /**
   * Deliver a question or permission reply to Kilo for a route (spec §5). The
   * wrapper owns the route directory, so the caller only names the session and
   * the reply. Kilo's own `question.replied`/`permission.replied` event also
   * resumes the wait; ending it here stops the no-progress clock from staying
   * paused if that event is not observed.
   */
  async function answerInteraction(
    sessionId: string,
    reply: ControlPlaneAnswerReply,
    factory?: true
  ): Promise<void> {
    const route = routes.get(sessionId);
    if (route === undefined) {
      log(`turn: answer for unknown session ${sessionId}`);
      return;
    }
    const runtime = deps.runtimes.get(route.runtimeKey);
    if (runtime === undefined) {
      log(`turn: answer with no runtime for ${sessionId}`);
      return;
    }
    let client: Harness;
    try {
      client = runtime.client;
    } catch {
      return;
    }
    if (factory && reply.action === 'permission') return;
    const key =
      factory && reply.action !== 'permission'
        ? JSON.stringify([sessionId, reply.questionId])
        : undefined;
    if (key !== undefined) {
      if (factoryAnswersInFlight.has(key)) return;
      factoryAnswersInFlight.add(key);
    }
    try {
      const signal = factory ? AbortSignal.timeout(10_000) : undefined;
      if (factory && reply.action !== 'permission') {
        const pending = await client.reads.getQuestions(route.directory, signal);
        if (
          routes.get(sessionId) !== route ||
          !pending.some(
            question =>
              question.id === reply.questionId && question.sessionID === route.kiloSessionId
          )
        )
          return;
      }
      await client.answer({
        reply,
        directory: route.directory,
        interactive: true,
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      log(
        factory
          ? 'turn: Factory question answer failed'
          : `turn: answer failed - ${error instanceof Error ? error.message : String(error)}`
      );
      return;
    } finally {
      if (key !== undefined) factoryAnswersInFlight.delete(key);
    }
    await runtime.refreshActivity();
  }

  /** Kilo v1 retains main's completed-close finalization; only v2 uses TurnCompletion. */
  async function finalize(turn: Turn): Promise<void> {
    if (turn.phase === 'finalizing') return;
    if (hasUndispatchedPrompt(turn)) return;
    const publicationFailure = turn.publication?.failure();
    if (publicationFailure !== undefined) {
      onKiloError(turn, { error: publicationFailure });
      return;
    }
    if (turn.publication?.recover()) return;
    turn.phase = 'finalizing';
    const sessionId = turn.route.sessionId;
    for (;;) {
      if (hasUndispatchedPrompt(turn)) {
        turn.phase = 'busy';
        return;
      }
      turn.submittedSinceIdle = false;
      turn.idleWhileFinalizing = false;
      const controller = new AbortController();
      turn.stepAbort = controller;
      const timer = scheduler.setTimeout(() => {
        controller.abort(new Error('finalization timed out'));
      }, DEFAULT_CONDENSE_TIMEOUT_MS);
      emitEvents(sessionId, [{ type: CONTROL_PLANE_WRAPPER_FINALIZING_EVENT, properties: {} }]);
      const runtime = deps.runtimes.get(turn.route.runtimeKey);
      const { client, unavailable } = runtimeClient(runtime);
      let skipped: string | undefined = runtime === undefined ? 'no runtime' : unavailable;
      try {
        if (client) {
          await runAutoCommitStep(turn, client, controller.signal);
          await runCondenseStep(turn, client, controller.signal);
        }
      } catch (error) {
        skipped = error instanceof Error ? error.message : String(error);
      } finally {
        scheduler.clearTimeout(timer);
        turn.stepAbort = undefined;
      }
      if (turns.get(sessionId) !== turn) return;
      if (
        skipped !== undefined &&
        turn.prompts.some(
          entry =>
            entry.payload.finalization?.autoCommit === true ||
            entry.payload.finalization?.condenseOnComplete === true
        )
      )
        emitWarning(sessionId, `Finalization steps skipped: ${skipped}`);
      if (hasUndispatchedPrompt(turn)) {
        turn.phase = 'busy';
        return;
      }
      if (turn.submittedSinceIdle) {
        if (turn.idleWhileFinalizing) continue;
        turn.phase = 'busy';
        return;
      }
      const observed = await observeBranch(turn);
      // The branch read yields. A follow-up accepted in that window starts a
      // newer turn state, so a settlement now would reset it and abort its
      // prompts. Recheck ownership and pending work before sending the outcome.
      if (turns.get(sessionId) !== turn) return;
      if (hasUndispatchedPrompt(turn)) {
        // The read belongs to a turn that no longer owns the settlement: never
        // attach it to a later failed or cancelled outcome.
        turn.observedBranch = undefined;
        turn.phase = 'busy';
        return;
      }
      if (turn.submittedSinceIdle) {
        turn.observedBranch = undefined;
        if (turn.idleWhileFinalizing) continue;
        turn.phase = 'busy';
        return;
      }
      turn.observedBranch = observed;
      sendOutcome(turn, 'completed');
      return;
    }
  }

  async function finalizeInterruptedTurn(turn: Turn, stopped: Promise<boolean>): Promise<void> {
    const autoCommit = turn.prompts.some(entry => entry.payload.finalization?.autoCommit);
    const { sessionId, runtimeKey: key, kiloSessionId } = turn.route;
    if (interruptedFinalizations.has(sessionId)) return;
    const abort = new AbortController();
    const done = Promise.withResolvers<void>();
    interruptedFinalizations.set(sessionId, { route: turn.route, abort, done: done.promise });
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(abort.signal.reason);
    abort.signal.addEventListener('abort', onAbort, { once: true });
    const timer = scheduler.setTimeout(
      () => abort.abort(new Error('interrupted turn cleanup timed out')),
      DEFAULT_CONDENSE_TIMEOUT_MS
    );
    try {
      const confirmed = await Promise.race([stopped, cancelled.promise]);
      if (!confirmed) {
        emitWarning(
          sessionId,
          autoCommit
            ? 'Auto-commit skipped: agent cancellation was not confirmed'
            : 'Agent cancellation was not confirmed'
        );
        const parked = turns.get(sessionId);
        if (parked && parked !== turn) sendOutcome(parked, 'failed', 'prompt_failed');
        return;
      }
      if (!autoCommit) return;
      abort.signal.throwIfAborted();
      const runtime = deps.runtimes.get(key);
      if (
        runtime === undefined ||
        queueState(turn.route) !== 'ready' ||
        runtime.sessionState(kiloSessionId) !== undefined
      ) {
        emitWarning(sessionId, 'Auto-commit skipped: agent is not idle and available');
        return;
      }
      await runAutoCommitStep(turn, runtime.client, abort.signal);
    } catch {
      if (autoCommit)
        emitWarning(sessionId, 'Auto-commit after interruption was cancelled or failed');
    } finally {
      scheduler.clearTimeout(timer);
      abort.signal.removeEventListener('abort', onAbort);
      interruptedFinalizations.delete(sessionId);
      const next = turns.get(sessionId);
      if (next) {
        for (const pending of next.prompts) pending.deliveryResumedAt = now();
        if (!abort.signal.aborted) drainInbox(next);
      }
      maybeApplyPendingCredentials(key);
      done.resolve();
    }
  }

  async function runAutoCommitStep(
    turn: Turn,
    client: Harness,
    signal: AbortSignal,
    beforeCommit?: (signal: AbortSignal) => Promise<boolean>,
    branchAccepted?: Promise<boolean>
  ): Promise<void> {
    if (!turn.prompts.some(entry => entry.payload.finalization?.autoCommit)) return;
    if (queueState(turn.route) === 'queue') return;
    const runtime = deps.runtimes.get(turn.route.runtimeKey);
    if (runtime === undefined) return;
    const sessionId = turn.route.sessionId;
    let progressReleased = branchAccepted === undefined;
    let discarded = false;
    const pendingEvents: IngestEvent[] = [];
    const deliveredProgress = new Map<string, { messageId?: string; repository?: string }>();
    /** Keys already closed by a synthetic completion; late root events are dropped. */
    const closedProgress = new Set<string>();
    const canDeliver = (): boolean =>
      !(
        turn.completion &&
        turns.get(sessionId) !== turn &&
        interruptedFinalizations.get(sessionId)?.abort.signal !== signal
      );
    const progressFor = (
      event: IngestEvent
    ): {
      key: string;
      messageId?: string;
      repository?: string;
    } => {
      const data = event.data as Record<string, unknown>;
      const messageId = typeof data.messageId === 'string' ? data.messageId : undefined;
      const repository = typeof data.repository === 'string' ? data.repository : undefined;
      return {
        key: `${repository ?? ''}\0${messageId ?? ''}`,
        ...(messageId === undefined ? {} : { messageId }),
        ...(repository === undefined ? {} : { repository }),
      };
    };
    const emitProgress = (event: IngestEvent, progress = progressFor(event)) => {
      const { key, messageId, repository } = progress;
      if (event.streamEventType === 'autocommit_started') {
        closedProgress.delete(key);
        deliveredProgress.set(key, {
          ...(messageId === undefined ? {} : { messageId }),
          ...(repository === undefined ? {} : { repository }),
        });
      } else if (event.streamEventType === 'autocommit_completed') {
        deliveredProgress.delete(key);
      }
      emitEvents(sessionId, [
        {
          type: event.streamEventType,
          properties: { ...(event.data as Record<string, unknown>) },
          ...(typeof event.timestamp === 'string' ? { timestamp: event.timestamp } : {}),
        },
      ]);
    };
    const deliver = (event: IngestEvent) => {
      if (!canDeliver()) return;
      const progress = progressFor(event);
      if (event.streamEventType === 'autocommit_completed' && closedProgress.has(progress.key))
        return;
      emitProgress(event, progress);
    };
    const releaseProgress = () => {
      if (progressReleased || discarded || signal.aborted) return;
      progressReleased = true;
      for (const event of pendingEvents.splice(0)) deliver(event);
    };
    const closeRootProgress = (
      repository: string | undefined,
      completion: { success: boolean; skipped?: true; message: string }
    ) => {
      for (const [key, progress] of [...deliveredProgress.entries()]) {
        if (progress.repository !== repository) continue;
        deliveredProgress.delete(key);
        closedProgress.add(key);
        if (!canDeliver()) continue;
        const prefix = progress.repository === undefined ? '' : `${progress.repository}: `;
        emitProgress({
          streamEventType: 'autocommit_completed',
          timestamp: new Date().toISOString(),
          data: {
            ...progress,
            ...completion,
            message: `${prefix}${completion.message}`,
          },
        });
      }
    };
    const abortMessage = (): string =>
      signal.reason instanceof Error
        ? signal.reason.message
        : typeof signal.reason === 'string' && signal.reason.length > 0
          ? signal.reason
          : 'finalization cancelled';
    // The shared timeout aborts this signal before the completion emits its
    // outcome and resets the turn. Close published progress synchronously so a
    // git child settling after reset cannot leave a started event open.
    const closeAbortedProgress = () => {
      const message = `Auto-commit failed: ${abortMessage()}`;
      for (const repository of new Set(
        Array.from(deliveredProgress.values(), progress => progress.repository)
      )) {
        closeRootProgress(repository, { success: false, message });
      }
    };
    signal.addEventListener('abort', closeAbortedProgress, { once: true });
    try {
      if (branchAccepted !== undefined) {
        void branchAccepted.then(accepted => {
          if (accepted) releaseProgress();
          else {
            discarded = true;
            pendingEvents.length = 0;
          }
        });
      }
      const gatedBeforeCommit =
        beforeCommit === undefined
          ? undefined
          : async (commitSignal?: AbortSignal): Promise<boolean> => {
              const proceed = await beforeCommit(commitSignal ?? signal);
              if (proceed) releaseProgress();
              return proceed;
            };
      const outcomes = await autoCommitRoots({
        roots: turn.route.roots,
        autoCommit,
        options: {
          kiloClient: turn.completion ? client : runtime.client,
          messageId: turn.assistantMessageId ?? lastReceivedMessageId(turn),
          userMessageId: lastReceivedMessageId(turn),
          env: runtime.env,
          ...(deps.wrapperNetwork === undefined ? {} : { wrapperNetwork: deps.wrapperNetwork }),
          ...(deps.workload === undefined ? {} : { workload: deps.workload }),
          ...(turn.route.secretEnvKeys === undefined
            ? {}
            : { secretEnvKeys: turn.route.secretEnvKeys }),
          signal,
          ...(gatedBeforeCommit === undefined ? {} : { beforeCommit: gatedBeforeCommit }),
          onEvent: event => {
            if (progressReleased) deliver(event);
            else if (!discarded) pendingEvents.push(event);
          },
        },
      });
      const accepted = branchAccepted === undefined ? true : await branchAccepted;
      if (!accepted) {
        discarded = true;
        pendingEvents.length = 0;
        return;
      }
      releaseProgress();
      if (!canDeliver()) return;
      for (const outcome of outcomes) {
        const failure = autoCommitFailure(outcome);
        const { root } = outcome;
        const repository = isEnvironmentRoot(root) ? root.repoFullName : undefined;
        if (failure !== undefined) {
          const suffix = repository === undefined ? '' : ` (${repository})`;
          emitWarning(sessionId, `Auto-commit failed${suffix}: ${failure}`);
        }
        if (outcome.error !== undefined) {
          closeRootProgress(repository, {
            success: false,
            message: `Auto-commit failed: ${outcome.error.message}`,
          });
        } else if (outcome.result?.success === false) {
          closeRootProgress(repository, {
            success: false,
            message: `Auto-commit failed: ${outcome.result.error ?? 'commit failed'}`,
          });
        } else if (signal.aborted) {
          closeRootProgress(repository, {
            success: false,
            message: `Auto-commit failed: ${abortMessage()}`,
          });
        } else if (outcome.result?.success === true && outcome.result.skipped === true) {
          closeRootProgress(repository, {
            success: true,
            skipped: true,
            message: 'Auto-commit skipped',
          });
        }
      }
    } finally {
      signal.removeEventListener('abort', closeAbortedProgress);
    }
  }

  async function runCondenseStep(turn: Turn, client: Harness, signal: AbortSignal): Promise<void> {
    if (!turn.prompts.some(entry => entry.payload.finalization?.condenseOnComplete)) return;
    const model = turn.prompts.findLast(entry => entry.payload.agent.model !== undefined)?.payload
      .agent.model;
    if (model === undefined) {
      emitWarning(turn.route.sessionId, 'Condense skipped: no model');
      return;
    }
    if (queueState(turn.route) === 'queue') return;
    const runtime = deps.runtimes.get(turn.route.runtimeKey);
    if (runtime === undefined) return;
    try {
      const result = await condense({
        kiloClient: turn.completion ? client : runtime.client,
        kiloSessionId: turn.route.kiloSessionId,
        directory: turn.route.directory,
        model,
        signal,
      });
      if (
        !result.success &&
        !result.wasAborted &&
        !signal.aborted &&
        (!turn.completion || turns.get(turn.route.sessionId) === turn)
      ) {
        emitWarning(turn.route.sessionId, `Condense failed: ${result.error ?? 'unknown error'}`);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (turn.completion && turns.get(turn.route.sessionId) !== turn) return;
      emitWarning(
        turn.route.sessionId,
        `Condense failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  function resolveRootKiloSession(kiloSessionId: string | undefined): string | undefined {
    if (kiloSessionId === undefined) return undefined;
    if (turnByKiloSession.has(kiloSessionId)) return kiloSessionId;
    return childRoots.get(kiloSessionId);
  }

  /** Whether a native session belongs to a route this wrapper serves. */
  function isAttributedKiloSession(kiloSessionId: string | undefined): boolean {
    return (
      kiloSessionId !== undefined &&
      (turnByKiloSession.has(kiloSessionId) || childRoots.has(kiloSessionId))
    );
  }

  /**
   * Event types whose loss an operator can see. Message and status events from a
   * live foreign session would flood the log, and their absence is visible in the
   * session that asked for them.
   */
  const UNATTRIBUTED_EVENT_TYPES: Record<string, true> = {
    'permission.asked': true,
    'permission.replied': true,
    'question.asked': true,
    'question.replied': true,
    'question.rejected': true,
    'session.created': true,
    'session.error': true,
    'session.turn.close': true,
  };

  /** A dropped event is a diagnosis, not a failure: name the ones that matter. */
  function noteUnattributedEvent(
    eventSessionId: string | undefined,
    event: KiloFeedEvent | undefined,
    runtimeKeyValue: string | undefined
  ): void {
    if (event === undefined || UNATTRIBUTED_EVENT_TYPES[event.type] !== true) return;
    log(
      `turn: dropped unattributed ${event.type} nativeSession=${
        eventSessionId ?? 'unknown'
      } runtimeKey=${runtimeKeyValue ?? 'unknown'}`
    );
  }

  /**
   * The route that owns an event which names no native session. Runtime-level
   * events are like this, so the only live turn on that runtime owns the stream;
   * when two turns share it the event has no single owner and is dropped.
   */
  function sessionlessOwner(key: string | undefined): TurnRoute | undefined {
    if (key === undefined) return undefined;
    let matched: TurnRoute | undefined;
    for (const turn of turns.values()) {
      const route = routes.get(turn.route.sessionId);
      if (route === undefined || route.runtimeKey !== key) continue;
      if (matched !== undefined) return undefined;
      matched = route;
    }
    return matched;
  }

  /**
   * The route that owns a child announced by a runtime that does not serve the
   * reported parent. `session.created` is the one event a route may adopt: the
   * child is not tracked yet, and the runtime that emitted it is authoritative,
   * because its reported parent may name another route in the same worktree.
   * Every other event is attributed only through a session that is already tracked.
   */
  function emittingRoute(key: string | undefined): TurnRoute | undefined {
    if (key === undefined) return undefined;
    return routes.get(key) ?? sessionlessOwner(key);
  }

  function onKiloError(turn: Turn, properties: Record<string, unknown>): void {
    const source = properties.error ?? properties;
    const failure = classifyAssistantFailure(source);
    // Only an unattributed failure needs the native subtype; a named reason is
    // already actionable and must not carry a second dimension.
    const nativeSubtype =
      failure.reason === 'unknown' ? readAssistantUnknownSubtype(source) : undefined;
    sendOutcome(turn, 'failed', failure.safeMessage, {
      assistantReason: failure.reason,
      providerOwnership: failure.providerOwnership,
      ...(nativeSubtype === undefined ? {} : { assistantUnknownSubtype: nativeSubtype }),
    });
  }

  function observeRootEvent(turn: Turn, event: KiloFeedEvent): void {
    const { type, properties } = event;
    if (!turn.completion) {
      if (
        turn.phase === 'finalizing' &&
        !turn.submittedSinceIdle &&
        (type === 'session.error' ||
          (type === 'session.turn.close' && properties.reason !== 'completed'))
      )
        return;
      if (type === 'session.turn.close' && properties.reason === 'completed') {
        if (turn.phase === 'finalizing') turn.idleWhileFinalizing = true;
        else void finalize(turn);
        return;
      }
    }
    if (turn.completion?.ownsOptionalFailure(event)) return;
    if (type === 'session.turn.close') {
      if (properties.reason === 'interrupted') {
        sendOutcome(turn, 'cancelled');
        return;
      }
      if (properties.reason === 'error') {
        onKiloError(turn, properties);
        return;
      }
      if (properties.reason === 'completed') turn.completion?.request(event.nativeRuntimeId);
    }
    if (type === 'session.error') onKiloError(turn, properties);
  }

  /**
   * One observation from a runtime feed. `event` is a control event, forwarded to
   * the Session DO; `activity` is the harness's CLI-neutral evidence of model work.
   */
  function observeFeed(
    source: { runtimeKey?: string },
    eventSessionId: string | undefined,
    event: KiloFeedEvent | undefined,
    activity: HarnessActivity[]
  ): void {
    // Kilo is back (or the feed resumed): drain anything waiting for it.
    for (const turn of turns.values()) {
      if (turn.inbox.length > 0) drainInbox(turn);
    }
    if (event && SYNTHETIC_KILO_EVENTS.has(event.type)) return;
    if (event?.type === 'session.created') registerChild(event);
    // A session-named control event is handled only for a native session this
    // wrapper serves: a registered route root, or a child a `session.created`
    // registered under one. Any other session has another owner, so its events are
    // not handled here. An event that names no session is runtime-level and has no
    // other owner to defer to.
    const sessionOwner =
      eventSessionId === undefined ? sessionlessOwner(source.runtimeKey) : undefined;
    if (!isAttributedKiloSession(eventSessionId) && sessionOwner === undefined) {
      noteUnattributedEvent(eventSessionId, event, source.runtimeKey);
      return;
    }
    const root = sessionOwner?.kiloSessionId ?? resolveRootKiloSession(eventSessionId);
    if (root === undefined) return;
    const sessionId = turnByKiloSession.get(root);
    if (sessionId === undefined) return;
    const route = routes.get(sessionId);
    if (route === undefined) return;
    if (
      event !== undefined &&
      event.type !== 'session.drained' &&
      eventSessionId === root &&
      turns.get(sessionId)?.completion?.observe(event)
    )
      return;
    if (event !== undefined && !forwardControlEvent(route, sessionId, root, eventSessionId, event))
      return;
    if (event?.type === 'session.drained' && turns.get(sessionId)?.completion) {
      if (eventSessionId === root) turns.get(sessionId)?.completion?.observe(event);
      return;
    }
    if (event?.type === 'session.drain.interrupted' && turns.get(sessionId)?.completion) return;
    const turn = turns.get(sessionId);
    if (turn === undefined) return;
    if (event?.type === 'session.turn.open' && eventSessionId === root) {
      turn.deferredCompletion = undefined;
      for (const pending of turn.prompts)
        if (pending.nativeClose) pending.nativeClose.completedExecution = undefined;
    }
    refreshActivity(route.runtimeKey);
    if (eventSessionId !== root) return;
    // The staged gate is the root session's own result, not any child's.
    const gateResult = event ? gateResultFromProperties(event.properties) : undefined;
    if (gateResult !== undefined) turn.gateResult = gateResult;
    for (const pending of turn.prompts) {
      if (!pending.dispatched) continue;
      if (
        event?.type === 'session.turn.open' ||
        activity.some(
          item => item.type === 'message' && item.message.id === pending.payload.messageId
        )
      ) {
        pending.nativeObserved = true;
      }
    }
    // A previous execution's cancellation can arrive after abort's HTTP reply
    // and after the next prompt was dispatched. Wait for evidence of that prompt.
    if (turn.prompts.every(entry => !entry.nativeObserved)) {
      // Missing agents fail in Kilo's preprocessing, before a message or turn can be observed.
      const missingAgent =
        event?.type === 'session.error' ? missingAgentSlug(event.properties.error) : undefined;
      if (
        event !== undefined &&
        missingAgent !== undefined &&
        turn.prompts.some(entry => entry.dispatched && entry.payload.agent.mode === missingAgent)
      ) {
        onKiloError(turn, event.properties);
      }
      return;
    }
    const nativeState =
      event?.type === 'session.turn.close'
        ? deps.runtimes.get(turn.route.runtimeKey)?.sessionState(root)
        : undefined;
    if (
      turn.completion &&
      event?.type === 'session.turn.close' &&
      event.properties.reason !== 'completed' &&
      nativeState !== undefined
    )
      return;
    if (event) turn.publication?.observe(event.type);
    for (const item of activity) turn.publication?.observeActivity(item);
    for (const item of activity)
      if (item.type === 'message' && item.message.role === 'assistant')
        turn.assistantMessageId = item.message.id;
    if (event === undefined) return;
    if (!turn.completion && event.type === 'session.turn.close') {
      if (nativeState !== undefined) {
        if (event.properties.reason === 'completed')
          turn.deferredCompletion = {
            nativeRuntimeId: nativeState.nativeRuntimeId,
            execution: nativeState.execution,
            lastMessageId: lastReceivedMessageId(turn),
          };
        return;
      }
      if (event.properties.reason === 'completed')
        for (const pending of turn.prompts) pending.nativeClose?.resolve();
      observeRootEvent(turn, event);
      return;
    }
    if (event.type === 'session.turn.close') {
      if (event.properties.reason === 'completed') {
        for (const pending of turn.prompts) {
          if (!pending.nativeClose) continue;
          if (!nativeState) pending.nativeClose.resolve();
          else
            pending.nativeClose.completedExecution = {
              nativeRuntimeId: nativeState.nativeRuntimeId,
              execution: nativeState.execution,
            };
        }
      }
    }
    observeRootEvent(turn, event);
  }

  /**
   * Applies route policy to one control event and forwards it to the Session DO.
   * Returns false when the event is consumed here and must not reach the turn.
   */
  function forwardControlEvent(
    route: TurnRoute,
    sessionId: string,
    root: string,
    eventSessionId: string | undefined,
    event: KiloFeedEvent
  ): boolean {
    if (isUnattendedReadOnlyReviewOrigin(route.createdOnPlatform)) {
      if (event.type === 'question.asked' && typeof event.properties.id === 'string') {
        if (!route.automaticQuestions.has(event.properties.id)) {
          route.automaticQuestions.add(event.properties.id);
          void rejectReviewQuestion(route, event.properties.id);
        }
        return false;
      }
      if (
        (event.type === 'question.replied' || event.type === 'question.rejected') &&
        typeof event.properties.requestID === 'string' &&
        route.automaticQuestions.delete(event.properties.requestID)
      )
        return false;
      const status = event.properties.status;
      if (
        event.type === 'session.status' &&
        isRecord(status) &&
        (status.type === 'question' || status.type === 'permission')
      )
        return false;
    }
    if (
      event.type === 'session.turn.open' &&
      eventSessionId === root &&
      deps.runtimes.get(route.runtimeKey)?.sessionState(root)?.activity !== 'stopping'
    )
      route.interruptedRuntimeId = undefined;
    if (
      event.type === 'session.error' &&
      route.interruptedRuntimeId === event.nativeRuntimeId &&
      isAssistantInterrupt(event.properties.error)
    )
      return false;
    if (event.type === 'permission.replied' && typeof event.properties.requestID === 'string') {
      if (route.automaticPermissions.delete(event.properties.requestID)) return false;
    }
    if (event.type === 'permission.asked' && typeof event.properties.id === 'string') {
      const reply = automaticPermissionReply(route.createdOnPlatform, event.properties);
      if (reply !== undefined) {
        if (!route.automaticPermissions.has(event.properties.id)) {
          route.automaticPermissions.add(event.properties.id);
          void answerAutomaticPermission(route, event, reply);
        }
        return false;
      }
    }
    emitEvents(sessionId, [{ type: event.type, properties: event.properties }]);
    if (event.type === 'session.deleted' && eventSessionId !== root) {
      if (eventSessionId !== undefined) childRoots.delete(eventSessionId);
    }
    return true;
  }

  function tick(): void {
    for (const turn of [...turns.values()]) {
      if (queueState(turn.route) === 'unavailable') {
        sendOutcome(turn, 'failed', 'agent_unavailable');
        continue;
      }
      drainInbox(turn);
      refreshSerializedWaits(turn);
      if (interruptedFinalizations.has(turn.route.sessionId)) {
        for (const pending of turn.prompts) pending.deliveryResumedAt = now();
      }
      const pending = turn.prompts.find(entry => deliveryExpired(turn, entry));
      if (pending && (turn.completion || turn.phase !== 'finalizing')) {
        pending.abort.abort(new Error('Prompt delivery timed out'));
        sendOutcome(turn, 'failed', 'prompt_failed');
      }
    }
  }

  function registerChild(event: KiloFeedEvent): void {
    const child = childFromSessionCreated(event.properties);
    if (child === undefined) return;
    // The created session names the session that spawned it. A child is tracked
    // only under a parent this wrapper serves.
    const parentRoot = resolveRootKiloSession(child.parentId);
    if (parentRoot === undefined) {
      log(
        `turn: ignoring session.created for a child of an unknown parent child=${child.childId} parent=${child.parentId}`
      );
      return;
    }
    // The parent owns the child while its route or live turn uses this runtime,
    // even when a sibling has the only turn whose route still names the key.
    const owner = servesRuntime(parentRoot, event.runtimeKey)
      ? parentRoot
      : emittingRoute(event.runtimeKey)?.kiloSessionId;
    const tracked = resolveRootKiloSession(child.childId);
    // A session keeps its first owner. Moving it would send its events and
    // permission requests to another Cloud session.
    if (owner === undefined || (tracked !== undefined && tracked !== owner)) {
      log(
        `turn: ignoring session.created for a child of another route child=${child.childId} parent=${child.parentId}`
      );
      return;
    }
    if (tracked === undefined) childRoots.set(child.childId, owner);
  }

  /** Whether a runtime serves this root now, or still runs its live turn after a key change. */
  function servesRuntime(root: string, key: string | undefined): boolean {
    if (key === undefined) return true;
    const sessionId = turnByKiloSession.get(root);
    if (sessionId === undefined) return false;
    return (
      routes.get(sessionId)?.runtimeKey === key || turns.get(sessionId)?.route.runtimeKey === key
    );
  }

  /**
   * Settle the live turn of a route whose binding is being replaced, and stop any
   * finalization it is running. The Cloud session receives one outcome for the
   * prompt it accepted, and the next prompt builds its turn from the binding that
   * is current. Called before the superseded runtime is released.
   */
  function settleSupersededRoute(sessionId: string): void {
    interruptedFinalizations.get(sessionId)?.abort.abort(new Error('route binding changed'));
    const turn = turns.get(sessionId);
    if (turn === undefined) return;
    // Finalization re-checks the live turn only after its steps return, so a
    // running auto-commit or condense is stopped through the signal it takes.
    turn.stepAbort?.abort(new Error('route binding changed'));
    sendOutcome(turn, 'failed', 'agent_restarted');
  }

  /** A registration of the same binding leaves the live turn untouched. */
  function adoptRegisteredRoute(previous: TurnRoute | undefined, route: TurnRoute): void {
    if (previous === undefined || sameRegisteredBinding(previous, route)) return;
    log(
      `turn: route binding changed session=${route.sessionId} nativeSession=${
        previous.kiloSessionId
      }->${route.kiloSessionId}`
    );
    settleSupersededRoute(route.sessionId);
  }

  async function answerAutomaticPermission(
    route: TurnRoute,
    event: KiloFeedEvent,
    reply: AutomaticPermissionReply
  ): Promise<void> {
    const permissionId = event.properties.id;
    if (typeof permissionId !== 'string') return;
    const turn = turns.get(route.sessionId);
    if (isUnattendedReadOnlyReviewOrigin(route.createdOnPlatform))
      log(
        JSON.stringify({
          message: 'code_review_permission_rejected',
          agentSessionId: route.sessionId,
          kiloSessionId: route.kiloSessionId,
          permissionCategory: permissionCategoryFromProperties(event.properties),
          policy: isCodeReviewReplayOrigin(route.createdOnPlatform)
            ? 'code-review-replay-read-only'
            : 'code-review-read-only',
          reason: 'non-interactive-unapproved',
        })
      );
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const runtime = deps.runtimes.get(route.runtimeKey);
        if (runtime === undefined) throw new Error('Kilo runtime unavailable');
        const success = await runtime.client.answer({
          directory: route.directory,
          reply: {
            action: 'permission',
            permissionId,
            response: reply.response,
            ...(reply.response === 'reject' ? { message: reply.message } : {}),
          },
        });
        if (!success) {
          if (reply.response === 'reject') {
            log(
              `turn: automatic permission already resolved origin=${route.createdOnPlatform} sessionId=${route.sessionId} permissionId=${permissionId}`
            );
            return;
          }
          throw new Error('Permission reply was not accepted');
        }
        return;
      } catch (error) {
        log(
          `turn: automatic permission reply failed - ${error instanceof Error ? error.message : String(error)}`
        );
        if (
          routes.get(route.sessionId) !== route ||
          turns.get(route.sessionId) !== turn ||
          !route.automaticPermissions.has(permissionId)
        ) {
          return;
        }
        if (attempt === 0) continue;
        route.automaticPermissions.delete(permissionId);
        if (reply.response === 'reject') {
          if (turn !== undefined && turns.get(route.sessionId) === turn) {
            void abortKilo(route);
            sendOutcome(turn, 'failed', reply.failure);
          }
          return;
        }
        emitEvents(route.sessionId, [{ type: event.type, properties: event.properties }]);
      }
    }
  }

  async function rejectReviewQuestion(route: TurnRoute, questionId: string): Promise<void> {
    const turn = turns.get(route.sessionId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const runtime = deps.runtimes.get(route.runtimeKey);
        if (
          !runtime ||
          !(await runtime.client.answer({
            directory: route.directory,
            reply: { action: 'reject', questionId },
          }))
        )
          throw new Error('Question rejection was not accepted');
        return;
      } catch {
        if (
          routes.get(route.sessionId) !== route ||
          turns.get(route.sessionId) !== turn ||
          !route.automaticQuestions.has(questionId)
        )
          return;
        if (attempt === 0) continue;
        route.automaticQuestions.delete(questionId);
        if (turn) {
          void abortKilo(route);
          const origin = route.createdOnPlatform ?? 'unattended';
          sendOutcome(
            turn,
            'failed',
            `${origin.charAt(0).toUpperCase()}${origin.slice(1)} question rejection failed`
          );
        }
      }
    }
  }

  async function publishRuntimeCommands(runtimeKeyValue: string): Promise<void> {
    const runtime = deps.runtimes.get(runtimeKeyValue);
    if (runtime === undefined || runtime.isRestarting() || runtime.isUnavailable()) return;
    let client: Harness;
    try {
      client = runtime.client;
    } catch {
      return;
    }
    try {
      const catalog = await client.listCommands();
      const catalogStatus = slashCommandCatalogStatus(catalog);
      for (const route of routes.values()) {
        if (route.runtimeKey !== runtimeKeyValue) continue;
        emitEvents(route.sessionId, [
          {
            type: 'commands.available',
            properties: {
              commands: catalog.commands,
              ...(catalogStatus ? { catalogStatus } : {}),
            },
          },
        ]);
      }
    } catch (error) {
      log(`turn: listCommands failed - ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function publishCommandsForRuntimeKey(runtimeKeyValue: string): Promise<void> {
    const active = commandPublications.get(runtimeKeyValue);
    if (active) {
      active.dirty = true;
      return active.done;
    }
    const publication = { dirty: false, done: Promise.resolve() };
    commandPublications.set(runtimeKeyValue, publication);
    publication.done = (async () => {
      try {
        do {
          publication.dirty = false;
          await publishRuntimeCommands(runtimeKeyValue);
        } while (publication.dirty);
      } finally {
        commandPublications.delete(runtimeKeyValue);
      }
    })();
    return publication.done;
  }

  function turnsForRuntimeKey(runtimeKeyValue: string): Turn[] {
    const matched: Turn[] = [];
    for (const turn of turns.values()) {
      if (turn.route.runtimeKey === runtimeKeyValue) matched.push(turn);
    }
    return matched;
  }

  /** UI status projection only. Native activity independently owns compute lifetime. */
  function activeTurnCount(): number {
    let count = 0;
    for (const turn of turns.values()) {
      if (
        deps.runtimes.get(turn.route.runtimeKey)?.sessionState(turn.route.kiloSessionId)
          ?.activity === 'waiting'
      )
        continue;
      count += 1;
    }
    return count;
  }

  return {
    canRestartRuntime,

    async cancelInterruptedFinalizations(directory: string): Promise<void> {
      const pending = [...interruptedFinalizations.values()].filter(
        entry => entry.route.directory === directory
      );
      for (const entry of pending) entry.abort.abort(new Error('worktree deleted'));
      await Promise.all(pending.map(entry => entry.done));
    },

    /**
     * True while any live turn (including a sibling) uses this directory, or an
     * interrupted turn's auto-commit still runs there after the turn was reset.
     */
    hasActiveTurnInDirectory(directory: string): boolean {
      for (const turn of turns.values()) {
        if (turn.route.directory === directory) return true;
      }
      for (const entry of interruptedFinalizations.values()) {
        if (entry.route.directory === directory) return true;
      }
      return false;
    },

    /** The registered route spec, used for managed git args and the expected branch. */
    routeSpec(sessionId: string): ControlPlaneRouteSpec | undefined {
      return routeSpecs.get(sessionId);
    },

    /** Admission resumes after a branch rewrite releases the directory. */
    resumeDirectory(directory: string): void {
      for (const turn of turns.values()) {
        if (turn.route.directory === directory) drainInbox(turn);
      }
    },

    credentialsInstalled(runtimeKeyValue: string): void {
      maybeApplyPendingCredentials(runtimeKeyValue);
    },

    /**
     * Settle the work attached to a binding that a re-prepare is replacing. The
     * prepare manager calls this only after it has established that the incoming
     * spec names another binding, and before it releases the superseded runtime.
     */
    releaseSupersededRoute(spec: ControlPlaneRouteSpec): void {
      log(`turn: route binding changed session=${spec.sessionId}`);
      settleSupersededRoute(spec.sessionId);
    },

    registerRoute(spec: ControlPlaneRouteSpec): void {
      const existing = routes.get(spec.sessionId);
      if (existing !== undefined && existing.kiloSessionId !== spec.kiloSessionId) {
        turnByKiloSession.delete(existing.kiloSessionId);
        for (const [child, root] of childRoots) {
          if (root === existing.kiloSessionId) childRoots.delete(child);
        }
      }
      const bitbucketReviewTarget = bitbucketReviewTargetOf(spec);
      const route: TurnRoute = {
        sessionId: spec.sessionId,
        kiloSessionId: spec.kiloSessionId,
        directory: spec.directory,
        ...(spec.git === undefined ? {} : { launchGitUrl: spec.git.url }),
        roots: routeRoots(spec),
        runtimeKey: runtimeKey(spec),
        createdOnPlatform: spec.createdOnPlatform,
        githubReviewTarget: spec.githubReviewTarget,
        reviewPublicationTarget: spec.reviewPublicationTarget,
        ...(bitbucketReviewTarget === undefined ? {} : { bitbucketReviewTarget }),
        ...(spec.secretEnvKeys === undefined ? {} : { secretEnvKeys: spec.secretEnvKeys }),
        automaticPermissions: existing?.automaticPermissions ?? new Set(),
        automaticQuestions: existing?.automaticQuestions ?? new Set(),
      };
      const sameBinding = existing !== undefined && sameRegisteredBinding(existing, route);
      if (!sameBinding) {
        reviewPromptDispatched.delete(spec.sessionId);
        catalogRestartUsed.delete(spec.sessionId);
      }
      routes.set(spec.sessionId, route);
      routeSpecs.set(spec.sessionId, spec);
      turnByKiloSession.set(spec.kiloSessionId, spec.sessionId);
      adoptRegisteredRoute(existing, route);
    },

    release(sessionId: string): void {
      interruptedFinalizations.get(sessionId)?.abort.abort(new Error('session released'));
      const route = routes.get(sessionId);
      if (route !== undefined) {
        turnByKiloSession.delete(route.kiloSessionId);
        for (const [child, root] of childRoots) {
          if (root === route.kiloSessionId) childRoots.delete(child);
        }
      }
      routes.delete(sessionId);
      routeSpecs.delete(sessionId);
      reviewPromptDispatched.delete(sessionId);
      catalogRestartUsed.delete(sessionId);
      abandonTurn(sessionId, 'session released');
    },

    submit(sessionId: string, payload: ControlPlanePromptPayload): void {
      acceptPrompt(sessionId, payload);
    },

    abort(sessionId: string): void {
      interruptedFinalizations.get(sessionId)?.abort.abort(new Error('aborted'));
      const route = routes.get(sessionId);
      if (route !== undefined) void abortKilo(route);
      const turn = turns.get(sessionId);
      if (turn === undefined) return;
      turn.stepAbort?.abort(new Error('aborted'));
      sendOutcome(turn, 'cancelled');
    },

    answer(sessionId: string, reply: ControlPlaneAnswerReply, factory?: true): Promise<void> {
      return answerInteraction(sessionId, reply, factory);
    },

    observeKiloEvent(event: KiloFeedEvent): void {
      if (event.type === 'command.updated' && event.runtimeKey) {
        void publishCommandsForRuntimeKey(event.runtimeKey);
        return;
      }
      observeFeed(
        event,
        eventKiloSessionId(event.properties),
        event,
        kiloActivity(event.type, event.properties)
      );
    },

    observeActivity(event: HarnessActivityEvent): void {
      observeFeed(event, activitySessionId(event.activity), undefined, [event.activity]);
    },

    onFeedInterrupted(nativeRuntimeId: string, key: string): void {
      for (const turn of turnsForRuntimeKey(key)) {
        // A hidden publish call cannot be ruled out after the feed gap; the
        // recovery decision still uses only the signal it actually observed.
        turn.publication?.observeIncompleteObservation();
        turn.completion?.onFeedInterrupted(nativeRuntimeId);
      }
    },

    onRuntimeRestart(info: KiloRestartInfo & { key: string }): void {
      const ownedTurns = new Set(turnsForRuntimeKey(info.key).map(turn => turn.route.sessionId));
      void publishCommandsForRuntimeKey(info.key);
      const failure = isUnresponsiveRestart(info) ? 'agent_unresponsive' : 'agent_restarted';
      const outcomeReason = info.outcomeReason ?? failure;
      for (const turn of turnsForRuntimeKey(info.key)) {
        // The catalog recovery owner already holds this initial pre-dispatch
        // submission chain; it rechecks the catalog and dispatches once.
        if (turn.catalogRecovery === true) continue;
        turn.deferredCompletion = undefined;
        if (!turn.completion && turn.phase === 'finalizing') {
          if (turn.submittedSinceIdle || hasUndispatchedPrompt(turn)) {
            turn.stepAbort?.abort(new Error('agent restarted'));
            sendOutcome(turn, 'failed', outcomeReason);
          }
          continue;
        }
        if (turn.completion?.onRestart(outcomeReason)) continue;
        if (!turn.progressed && !turn.resubmitted) {
          // A repeated prompt_async with the same messageID appends a second
          // copy of the text parts (Kilo 7.8.1). The duplicate is accepted: it
          // only happens for a no-progress turn, so it repeats no tool side
          // effects, and the resubmission carries the same messageIDs.
          turn.resubmitted = turn.prompts.some(pending => pending.dispatched === true);
          turn.prompts = [...turn.prompts];
          for (const pending of turn.prompts) {
            // Attachment materialization is runtime-independent. Only a prompt
            // already handed to the retired Kilo is cancelled; an unfinished
            // materialization keeps its controller so it can still be dispatched,
            // and Stop or the delivery deadline can abort it as usual.
            if (pending.dispatched === true) {
              pending.abort.abort();
              pending.abort = new AbortController();
            }
            pending.dispatched = false;
            pending.nativeObserved = false;
            pending.acknowledged = false;
            pending.nativeClose = undefined;
            pending.receivedAt = now();
          }
          turn.submitting = Promise.resolve();
          turn.inbox = [...turn.prompts];
          drainInbox(turn);
          continue;
        }
        sendOutcome(turn, 'failed', outcomeReason);
      }
      const reported = new Set<string>();
      for (const execution of info.interruptedExecutions ?? []) {
        const root = [execution.sessionId, ...(execution.ancestorSessionIds ?? [])]
          .map(resolveRootKiloSession)
          .find(id => id !== undefined);
        const sessionId = root === undefined ? undefined : turnByKiloSession.get(root);
        if (!sessionId || ownedTurns.has(sessionId) || reported.has(sessionId)) continue;
        if (routes.get(sessionId)?.runtimeKey !== info.key) continue;
        reported.add(sessionId);
        emitEvents(sessionId, [
          {
            type: 'session.error',
            properties: {
              sessionID: execution.sessionId,
              reason: failure,
              error: executionStoppedMessage(failure),
            },
          },
        ]);
      }
    },

    /** Spec §7: a memory-held runtime warns its turns and holds their delivery deadlines. */
    onRuntimeMemoryHold(info: { directory: string; held: boolean; key: string }): void {
      if (info.held) memoryHeldRuntimes.add(info.key);
      else memoryHeldRuntimes.delete(info.key);
      for (const turn of turnsForRuntimeKey(info.key)) {
        if (info.held) {
          emitWarning(turn.route.sessionId, MEMORY_HOLD_WARNING);
          continue;
        }
        for (const entry of turn.prompts) entry.deliveryResumedAt = now();
      }
    },

    onRuntimeUnavailable(_directory: string, key: string): void {
      for (const turn of turnsForRuntimeKey(key)) {
        sendOutcome(turn, 'failed', 'agent_unavailable');
      }
      // The route must leave `ready`, or the next message keeps delivering to
      // this spent runtime instead of preparing a fresh one (spec §7).
      for (const route of routes.values()) {
        if (route.runtimeKey !== key) continue;
        deps.emit({
          type: 'session.failed',
          sessionId: route.sessionId,
          reason: 'agent_unavailable',
        });
      }
    },

    publishCommands(sessionId: string): Promise<void> {
      const route = routes.get(sessionId);
      return route ? publishCommandsForRuntimeKey(route.runtimeKey) : Promise.resolve();
    },

    refreshActivity,

    onNativeDeadline(
      identity: ExecutionIdentity,
      reason: ExecutionFailure,
      retry: ExecutionRetry | undefined,
      key: string,
      stopped: Promise<boolean>
    ): void {
      const root = [identity.sessionId, ...(identity.ancestorSessionIds ?? [])]
        .map(resolveRootKiloSession)
        .find(id => id !== undefined);
      const sessionId = root === undefined ? undefined : turnByKiloSession.get(root);
      const route = sessionId === undefined ? undefined : routes.get(sessionId);
      deps.onDiagnostic?.('session.execution', {
        phase: 'deadline_expired',
        nativeRuntimeId: identity.nativeRuntimeId,
        reason,
        kiloSessionId: identity.sessionId,
        ...(route ? { sessionId: route.sessionId, rootKiloSessionId: route.kiloSessionId } : {}),
      });
      if (!route || route.runtimeKey !== key) return;
      route.interruptedRuntimeId = identity.nativeRuntimeId;
      const turn = turns.get(route.sessionId);
      // A stall in Kilo's model retry loop fails as the assistant failure Kilo was
      // retrying (for example a rate limit), not as a platform no-progress failure.
      const failure = retry ? retryFailure(retry) : undefined;
      if (turn) {
        turn.stepAbort?.abort(new Error(reason));
        void finalizeInterruptedTurn(turn, stopped);
        if (failure) {
          sendOutcome(turn, 'failed', failure.safeMessage, {
            assistantReason: failure.reason,
            providerOwnership: failure.providerOwnership,
          });
        } else sendOutcome(turn, 'failed', reason);
      } else {
        emitEvents(route.sessionId, [
          {
            type: 'session.error',
            properties: {
              sessionID: identity.sessionId,
              reason,
              error: executionStoppedMessage(reason, failure?.safeMessage),
            },
          },
        ]);
      }
    },

    hasPendingWork(): boolean {
      return (
        interruptedFinalizations.size > 0 ||
        [...turns.values()].some(
          turn =>
            (!turn.completion && turn.phase === 'finalizing') ||
            turn.completion?.hasPendingWork() === true ||
            turn.prompts.some(
              entry =>
                (!entry.nativeObserved ||
                  (turn.completion &&
                    !entry.acknowledged &&
                    entry.nativeClose?.respondedAt === undefined &&
                    liveNativeState(turn) === undefined)) &&
                // The live native execution running the serialized command owns compute,
                // including sleeping while that command waits on the user.
                !blockedBySerializedCommand(turn, entry) &&
                !deliveryExpired(turn, entry)
            )
        )
      );
    },

    activeTurnCount,

    tick,

    shutdown(): void {
      for (const entry of interruptedFinalizations.values()) {
        entry.abort.abort(new Error('wrapper shutting down'));
      }
      for (const sessionId of [...turns.keys()]) abandonTurn(sessionId, 'wrapper shutting down');
      if (tickHandle === undefined) return;
      scheduler.clearInterval(tickHandle);
      tickHandle = undefined;
    },
  };
}
