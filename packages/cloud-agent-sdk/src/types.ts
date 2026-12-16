export type {
  Part,
  TextPart,
  ToolPart,
  ToolState,
  FilePart,
  ReasoningPart,
  StepStartPart,
  StepFinishPart,
  CompactionPart,
  PatchPart,
  UserMessage,
  AssistantMessage,
  Message,
  Session,
  SessionStatus,
  QuestionInfo,
  EventMessageUpdated,
  EventMessagePartUpdated,
  EventMessagePartRemoved,
  EventSessionStatus,
  EventSessionCreated,
  EventSessionUpdated,
} from '@kilocode/app-shared/opencode';

import type { UserMessage, AssistantMessage, Part } from '@kilocode/app-shared/opencode';
import type * as z from 'zod';
import type { cloudSessionMetadataSchema } from './schemas';

export type {
  KiloSdkMessageHistory,
  KiloSdkMessageHistoryPage,
  KiloSdkStoredMessage,
} from '@kilocode/session-ingest-contracts';

/**
 * A part as a storage reader sees it. `createReadonlyPartView` re-routes
 * writes to nowhere at runtime, so the view's top-level fields are declared
 * `readonly` — writing to a returned part is a compile error, passing one
 * where `Part` is expected still typechecks.
 */
export type ReadonlyPart = Readonly<Part>;

/**
 * The single declaration of the payload sent to a cloud agent session
 * transport — either a chat prompt or a slash command. Pairs with the SDK
 * transport send types, which alias this declaration.
 */
export type SendMessagePayload =
  | {
      type: 'prompt';
      prompt: string;
      mode: string;
      model: string;
      variant?: string;
    }
  | {
      type: 'command';
      command: string;
      arguments: string;
      mode?: string;
      model?: string;
      variant?: string;
    };

// Branded session ID types — prevent accidental mixing of kilo vs cloud agent IDs

/** Kilo platform session ID (e.g. `ses_abc123…`). Used for DB lookups and CLI sessions. */
export type KiloSessionId = string & { readonly __brand: 'KiloSessionId' };
/** Cloud Agent session ID (e.g. `agent_12345678-1234-…`). Used for DO routing and tRPC calls. */
export type CloudAgentSessionId = string & { readonly __brand: 'CloudAgentSessionId' };

export type MessageInfo = UserMessage | AssistantMessage;

export type ProcessedMessage = {
  info: MessageInfo;
  parts: Part[];
};

/** Goal status reported by the CLI in session metadata. */
export type SessionGoalStatus = 'active' | 'complete' | 'blocked' | 'paused';

/** Session goal projected from CLI metadata under `kilo.goal`. */
export type SessionGoal = {
  text: string;
  status: SessionGoalStatus;
  reason?: string | undefined;
};

/** Kilo extension: producer-emitted ownership lineage of a Flow-run session. */
export type SessionOwnership = {
  type: 'flow-run';
  sourceSessionID: string;
};

/** Minimal session metadata — only the fields the SDK actually reads. */
export type SessionInfo = {
  id: string;
  parentID?: string | undefined;
  /**
   * Present when the session declares Flow-run ownership. A malformed declaration
   * is `null` so the session still never becomes the chat root.
   */
  ownership?: SessionOwnership | null | undefined;
  title?: string | undefined;
  model?:
    | {
        providerID: string;
        id: string;
        variant?: string | undefined;
      }
    | undefined;
  goal?: SessionGoal | undefined;
};

export type SessionPhase =
  | { status: 'connecting' }
  | { status: 'streaming' }
  | { status: 'idle' }
  | { status: 'stopped'; reason: 'interrupted' | 'error' | 'disconnected' }
  | { status: 'retrying'; attempt: number; message: string; next: number };

import type { QuestionInfo } from '@kilocode/app-shared/opencode';

/** Real-time activity indicator — renders as a separate spinner/indicator. */
export type SessionActivity =
  | { type: 'connecting' }
  | { type: 'busy' }
  | { type: 'idle' }
  | { type: 'retrying'; attempt: number; message: string };

/**
 * Stable, locale-free code for every user-visible string the SDK writes
 * itself. A localized client renders its own copy from the code; the web app
 * keeps rendering `message` unchanged.
 */
export type SdkStatusMessageCode =
  | 'agent-connection-lost'
  | 'agent-connection-reconnecting'
  | 'session-stopped'
  | 'session-terminated'
  | 'setting-up-environment'
  | 'wrapping-up'
  | 'committing'
  | 'committed'
  | 'commit-failed'
  | 'message-delivery-failed'
  | 'failed-to-stop-execution'
  | 'child-session-not-found'
  | 'selected-model-unavailable'
  | 'insufficient-credits'
  | 'not-authorized'
  | 'service-unavailable'
  | 'previous-task-in-progress'
  | 'workspace-deleting'
  | 'service-temporarily-unavailable'
  | 'generic-error'
  | 'connection-lost'
  | 'connection-failed';

/** Lifecycle outcome — drives bottom bar content (one thing at a time). */
export type AgentStatus =
  | { type: 'idle' }
  | {
      type: 'autocommit';
      step: string;
      message: string;
      commitHash?: string;
      code?: SdkStatusMessageCode;
    }
  | { type: 'error'; message: string; code?: SdkStatusMessageCode }
  /** `reconnecting` marks a self-recovering transport drop, not a terminal loss. */
  | {
      type: 'disconnected';
      reconnecting?: boolean | undefined;
      /** Set on the exhausted loss, so surfaces render one canonical copy. */
      code?: SdkStatusMessageCode | undefined;
    }
  | { type: 'interrupted' }
  /** Scheduled to wake later; does nothing now. `scheduledAt` is the ISO-8601 wake time when the CLI reported one. */
  | { type: 'scheduled'; scheduledAt?: string };

/** Cloud infrastructure status — independent from agent activity. */
export type CloudStatus =
  | { type: 'preparing'; step?: string | undefined; message?: string | undefined }
  | { type: 'ready' }
  | { type: 'finalizing'; step?: string | undefined; message?: string | undefined }
  | { type: 'error'; message: string };

export type QuestionState = {
  requestId: string;
  questions?: QuestionInfo[] | undefined;
};

export type PermissionState = {
  requestId: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  always: string[];
};

/**
 * A question request that is still pending for the CLI while this app cannot
 * read it: its payload did not satisfy the question schema, or it carried no
 * questions at all. No answer card can stand for it — there is nothing to show
 * and nothing to answer — so the surfaces show a notice that names the request
 * and points the user at the CLI.
 */
export type UnreadableQuestionState = {
  requestId: string;
};

/**
 * A permission request that is still pending for the CLI while this app cannot
 * read its scope. No consent card can be offered for it, so the surfaces show a
 * notice that names the request and points the user at the CLI.
 */
export type UnreadablePermissionState = {
  requestId: string;
};

export type SuggestionAction = {
  label: string;
  description?: string | undefined;
  prompt: string;
};

export type SuggestionState = {
  requestId: string;
  text: string;
  actions: SuggestionAction[];
  /** Tool call ID that emitted this suggestion, when available. */
  callId?: string | undefined;
};

/**
 * Slash command catalog item from kilo. Mirrors the wire shape sent over
 * `commands.available` events — `template` is intentionally omitted because
 * kilo handles `$1`/`$2`/`$ARGUMENTS` substitution server-side.
 */
export type SlashCommandInfo = {
  name: string;
  description?: string | undefined;
  agent?: string | undefined;
  model?: string | undefined;
  source?: 'command' | 'mcp' | 'skill' | undefined;
  hints: string[];
  subtask?: boolean | undefined;
};

/**
 * Bound status the wrapper reports beside a `commands.available` catalog.
 *
 * Present only when the wrapper bounded the catalog to the shared 256-command
 * and 512 KiB limits: `dropped` counts the non-skill rows it removed, and
 * `overLimit` means the rows it kept still exceed a bound because the skill
 * rows alone are over it (a skill row is never truncated). A consumer shows a
 * notice for it, so a catalog that is missing rows is never silent.
 */
export type SlashCommandCatalogStatus = {
  dropped: number;
  overLimit: boolean;
};

/** Per-user-message delivery state, tracked via server-emitted cloud.message.* events. */
export type MessageDeliveryState =
  | { status: 'queued' }
  | {
      status: 'failed';
      error: string;
      reason: 'interrupted' | 'exhausted' | 'execution';
      attempts?: number | undefined;
    };

export type SessionCommit = {
  repository?: string | undefined;
  commitHash: string;
  commitMessage: string;
  messageId: string;
  userMessageId: string;
  committedAt: string;
  timestamp?: string | undefined;
  pushStatus: 'pushed' | 'failed' | 'not_attempted' | 'unknown';
  commitMessageTruncated?: true | undefined;
};

export type PreparationAttemptStatus = 'running' | 'completed' | 'failed';
export type PreparationStepKind = 'phase' | 'setup_command';
export type PreparationStepStatus = 'running' | 'completed' | 'failed';

export type PreparationStepSnapshot = {
  id: string;
  key: string;
  kind: PreparationStepKind;
  label: string;
  status: PreparationStepStatus;
  startedAt: number;
  startedRevision?: number | undefined;
  parentStepId?: string | undefined;
  completedAt?: number | undefined;
  revision: number;
  latestDetail?: string | undefined;
  /** Capture time of the selected snapshot, in Unix epoch milliseconds. */
  snapshotCapturedAt?: number | undefined;
  safeError?: string | undefined;
  command?: string | undefined;
  commandIndex?: number | undefined;
  commandCount?: number | undefined;
  outputTail?: string | undefined;
  outputTruncated?: boolean | undefined;
  exitCode?: number | undefined;
};

export type PreparationAttempt = {
  id: string;
  triggerMessageId: string;
  status: PreparationAttemptStatus;
  startedAt: number;
  completedAt?: number | undefined;
  safeError?: string | undefined;
  revision: number;
  steps: PreparationStepSnapshot[];
};

/**
 * One of the run's queued or failed turns, as the `connected` event replays it.
 * `terminalFailure` is the settled failure a client shows in place of the
 * message: the page's copy lets an opened session paint the question row and
 * its failure without a socket.
 */
export type QueuedMessageSnapshot = {
  messageId: string;
  content: string;
  timestamp: number;
  delivery?: 'queued' | 'sent' | undefined;
  turnType?: 'command' | undefined;
  completedAt?: number | undefined;
  terminalFailure?:
    | {
        messageId: string;
        status?: string | undefined;
        delivery?: 'queued' | 'sent' | undefined;
        accepted?: boolean | undefined;
        error?: string | undefined;
        reason?: string | undefined;
        billingFailure?: unknown;
        timestamp: number;
      }
    | undefined;
};

/** Full service state — all non-chat state in one place. */
export type ServiceStateSnapshot = {
  activity: SessionActivity;
  status: AgentStatus;
  cloudStatus: CloudStatus | null;
  /** @deprecated Legacy transient setup output. v2 preparation uses preparationAttempts. */
  setupLog: readonly string[];
  preparationAttempts: readonly PreparationAttempt[];
  commits: readonly SessionCommit[];
  sessionInfo: SessionInfo | null;
  question: QuestionState | null;
  permission: PermissionState | null;
  /** Pending question requests this app could not read, oldest first. */
  unreadableQuestions: readonly UnreadableQuestionState[];
  /** Pending permission requests this app could not read, oldest first. */
  unreadablePermissions: readonly UnreadablePermissionState[];
  suggestion: SuggestionState | null;
  pendingMessages: ReadonlyMap<string, MessageDeliveryState>;
};

export type ResolvedSession =
  | {
      type: 'remote';
      kiloSessionId: KiloSessionId;
      /**
       * Per-session capabilities reported by the owning CLI's most recent
       * heartbeat or `sessions.list`. The gate is optimistic: a `remote`
       * session supports attachments while the capability is unknown
       * (`undefined` — older CLIs, CLIs that have not yet advertised it, or a
       * mid-reconnect snapshot). Only an explicit `attachments: false`
       * downgrades it.
       */
      capabilities?: { attachments?: boolean };
    }
  | { type: 'cloud-agent'; kiloSessionId: KiloSessionId; cloudAgentSessionId: CloudAgentSessionId }
  | { type: 'read-only'; kiloSessionId: KiloSessionId };

export type SessionSnapshot = {
  info: SessionInfo;
  messages: ProcessedMessage[];
};

/**
 * Bounded page of persisted SDK messages for a Kilo session. Returned by the
 * `fetchSnapshotPage` seam that the mobile client uses to walk the history
 * one page at a time. `nextCursor` is the opaque cursor to pass to the next
 * page (or `null` when the history has been fully read); `omittedItemCount`
 * reports how many individual items the worker filtered out before the page
 * left the DO so the UI can faithfully report omissions.
 *
 * `watermarkEventId` carries the latest persisted Cloud Agent event-log
 * event ID at the time the page was fetched. A present watermark makes the
 * transport use `fromId` on its first WebSocket connect, closing the gap
 * between page-snapshot and live-stream events; a null watermark keeps the
 * existing `replay=false` behaviour.
 */
export type SessionSnapshotPage = {
  sourceVersion?: 'v1' | 'v2';
  info: SessionInfo;
  messages: SessionSnapshot['messages'];
  nextCursor: string | null;
  omittedItemCount: number;
  watermarkEventId?: number | null;
  updateCursor?: number;
  totalCostMicrodollars?: number | null | undefined;
  /** The preparation rows the stream replays first, so the first page can show them. */
  preparationAttempts?: readonly PreparationAttempt[] | undefined;
  queuedMessages?: readonly QueuedMessageSnapshot[] | undefined;
};

export type CloudSessionMetadata = z.infer<typeof cloudSessionMetadataSchema>;

export type CloudSessionSnapshotPage = SessionSnapshotPage & {
  kind: 'success';
  updateCursor: number;
};

export type SessionConfig = {
  sessionId: CloudAgentSessionId | KiloSessionId;
  repository: string;
  mode: string;
  model: string;
  providerID?: string | null | undefined;
  variant?: string | null | undefined;
  /** Installed custom agents, including picker visibility and model overrides. */
  runtimeAgents?:
    | Array<{
        slug: string;
        name: string;
        mode?: 'primary' | 'subagent' | 'all' | undefined;
        hidden?: boolean | undefined;
        disable?: boolean | undefined;
        model?: string | undefined;
        variant?: string | undefined;
      }>
    | undefined;
};

export type AssociatedPrData = {
  url: string;
  number: number;
  state: string;
  title: string | null;
  headSha: string | null;
  lastSyncedAt: string;
  /** PR host (`github`, `gitlab`, …). Populated from `cli_sessions_v2.platform`. */
  platform?: string | undefined;
  reviewDecision: 'approved' | 'changes_requested' | 'review_required' | null;
  reviewDecisionPending: boolean;
};

export type FetchedSessionData = {
  kiloSessionId: KiloSessionId;
  cloudAgentSessionId: CloudAgentSessionId | null;
  title: string | null;
  organizationId: string | null;
  gitUrl: string | null;
  gitBranch: string | null;
  worktreeId?: string | null;
  mode: string | null;
  environmentId?: string | null;
  model: string | null;
  variant: string | null;
  repository: string | null;
  isInitiated: boolean;
  isPreparingAsync: boolean;
  /**
   * Whether the session currently has a ready route that can own a terminal.
   * Undefined when the adapter cannot resolve route state. Persisted
   * `preparedAt`/`initiatedAt` are NOT readiness: a stopped sandbox clears the
   * route while leaving both set.
   */
  routeReady?: boolean;
  /**
   * Session Sync refused hosted storage for this chat because its tenant storage budget is
   * exhausted. The chat still runs, but its history cannot be saved; the surface warns once.
   */
  hostedStorageLimit?: boolean;
  prompt: string | null;
  initialMessageId: string | null;
  runtimeAgents?: SessionConfig['runtimeAgents'];
  associatedPr: AssociatedPrData | null;
  totalCostMicrodollars?: number | null;
  /** Origin platform (`created_on_platform`). Populated by the mobile adapter only. */
  createdOnPlatform?: string | null;
  /**
   * The profile the session was prepared with, as recorded on the session row.
   * Null for a session created before profile recording, or one whose create
   * origin resolved no profile. Populated by the mobile and extension adapters.
   */
  profileId?: string | null;
};

/**
 * A caller-cached transcript page plus the rows the transcript draws from
 * service state, so a cached repaint matches the live transcript's layout.
 */
export type CachedSessionSnapshotPage = SessionSnapshotPage & {
  commits?: readonly SessionCommit[];
  /** A Cloud Agent session's last settings, shown on reopen until its metadata loads. */
  sessionConfig?: SessionConfig;
};

/**
 * Result of a single `fetchSnapshotPage` call. The discriminated `kind` lets
 * the caller distinguish a successful bounded read from typed worker-side
 * failures (`retryable_failure` for transient DO read issues,
 * `invalid_data` for shape mismatches, `too_large` for oversize pages) so
 * retry semantics can be surfaced without inferring them from the worker's
 * text.
 */
export type SessionSnapshotPageOutcome =
  | (SessionSnapshotPage & { kind: 'success' })
  | { kind: 'retryable_failure' }
  | { kind: 'invalid_data' }
  | { kind: 'too_large' };

/**
 * Typed failure state for the manager's older-messages load. Mirrors the
 * worker-side `SessionSnapshotPageOutcome` failure kinds so the UI can
 * surface a Retry CTA for `retryable` and a terminal no-CTA state for
 * `invalid_data` / `too_large` without re-deriving retry semantics.
 */
export type OlderMessagesError =
  | { kind: 'retryable' }
  | { kind: 'invalid_data' }
  | { kind: 'too_large' };
