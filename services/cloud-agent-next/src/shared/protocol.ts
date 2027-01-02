import { WORKSPACE_SESSION_ID_PREFIX } from './kilo-session-id';
import type { SlashCommandCatalogStatus, SlashCommandInfo } from './slash-commands.js';
import { WORKTREE_CHANGES_READY_EVENT } from './worktree-changes-wire';

/**
 * Event types that flow through the streaming system.
 *
 * From wrapper -> DO:
 *   started, kilocode, output, status, heartbeat, pong, error, interrupted, complete, wrapper_resumed,
 *   wrapper_finalizing, autocommit_started, autocommit_completed, cloud.message.completed
 *
 * From DO -> /stream clients:
 *   All of the above, plus wrapper_disconnected, wrapper_reconnected, preparing,
 *   cloud.message.queued, cloud.message.sent, cloud.message.completed, cloud.message.failed
 */
export const STREAM_EVENT_TYPES = [
  // Wrapper -> DO (execution lifecycle)
  'started', // Execution began
  'kilocode', // Parsed JSON from kilocode stdout
  'output', // Raw stdout/stderr
  'status', // Status message (e.g., "Auto-committing...")
  'heartbeat', // Keep-alive during idle periods
  'pong', // Response to ping command from DO
  'error', // Error occurred { error: string, fatal: boolean, errorSource?: 'assistant', failureCode?: WrapperTerminalFailureCode, modelNotFoundRuntimeDiagnostics?: unknown }
  'interrupted', // User/signal interrupt { reason?: string, interruptionSource?: 'container_shutdown' }
  'complete', // Execution finished { exitCode, currentBranch?, messageIds }
  'wrapper_finalizing', // Wrapper sealed the current run batch before post-processing
  'wrapper_resumed', // Wrapper reconnected after disconnect (may have lost events)
  'autocommit_started', // Auto-commit process began
  'autocommit_completed', // Auto-commit finished (success, skip, or failure)
  // Wrapper -> DO (internal size-safety signal, not persisted or broadcast)
  'wrapper_event_truncated', // A wrapper ingest event was compacted/replaced to fit the frame budget
  // DO -> /stream clients (connection status)
  'wrapper_disconnected', // Wrapper WebSocket closed unexpectedly
  'wrapper_reconnected', // Wrapper reconnected successfully
  // DO -> /stream clients (async preparation progress)
  'preparing', // Lazy workspace preparation step progress
  // DO -> /stream clients (cloud infrastructure lifecycle)
  'cloud.status', // Cloud infrastructure status (preparing/ready/finalizing/error)
  'cloud.hosted.status', // Hosted session storage state (limit refused / restored)
  'cloud.sandbox.status',
  WORKTREE_CHANGES_READY_EVENT,
  'cloud.workspace.artifacts.changed',
  'cloud.workspace.preparation.settled',
  // DO -> /stream clients (session message queue)
  'cloud.message.queued', // User message accepted into the pending queue
  'cloud.message.sent', // Queued user message delivered to Kilo
  'cloud.message.completed', // Accepted user message completed execution
  'cloud.message.failed', // User message delivery failed or was canceled before completion
  'connected', // Sent on WebSocket connect with current service state
  'bootstrap.complete',
  // Wrapper -> DO -> /stream clients (slash command catalog)
  'commands.available', // Catalog of kilo slash commands available in this session
] as const;

/** Types of events that can flow through the streaming system. */
export type StreamEventType = (typeof STREAM_EVENT_TYPES)[number];

/**
 * Event envelope sent by wrapper to DO via /ingest WebSocket.
 */
export type IngestEvent = {
  streamEventType: StreamEventType;
  timestamp: string; // ISO 8601
  data: unknown;
};

export const WrapperTerminalFailureCodes = ['payment_required', 'model_missing'] as const;
export type WrapperTerminalFailureCode = (typeof WrapperTerminalFailureCodes)[number];

/**
 * Commands sent from DO to wrapper via /ingest WebSocket.
 */
export type WrapperCommand =
  | { type: 'kill'; signal?: 'SIGTERM' | 'SIGKILL' }
  | { type: 'ping' }
  | { type: 'request_snapshot' };

/**
 * Data included in 'complete' events.
 */
export type CompleteEventData = {
  exitCode: number;
  currentBranch?: string; // Omitted if detached HEAD
  gateResult?: 'pass' | 'fail';
  messageIds?: string[];
};

/**
 * Data included in 'kilocode' events (passthrough from CLI).
 */
export type KilocodeEventData = {
  event?: string; // e.g., 'session_created', 'token_usage'
  sessionId?: string; // Present in session_created events
  [key: string]: unknown; // Other CLI event fields
};

/**
 * Data included in 'autocommit_started' events.
 */
export type AutocommitStartedData = {
  message: string;
  messageId?: string;
  /** The repository the event is about, for a multi-repository turn. */
  repository?: string;
};

/**
 * Push status values mirrored from `@kilocode/app-shared/cloud-agent` so the
 * isolated wrapper bundle stays workspace-import free. Guarded by a parity
 * test against the canonical list.
 */
export const AUTO_COMMIT_PUSH_STATUSES = ['pushed', 'failed', 'not_attempted', 'unknown'] as const;

export type AutoCommitPushStatus = (typeof AUTO_COMMIT_PUSH_STATUSES)[number];

/**
 * Data included in 'autocommit_completed' events.
 */
export type AutocommitCompletedData = {
  success: boolean;
  message: string;
  messageId?: string;
  skipped?: boolean;
  commitHash?: string;
  commitMessage?: string;
  userMessageId?: string;
  committedAt?: string;
  pushStatus?: AutoCommitPushStatus;
  commitMessageTruncated?: true;
  /** The repository the event is about, for a multi-repository turn. */
  repository?: string;
};

/**
 * Data included in internal 'wrapper_event_truncated' events.
 *
 * Emitted by the wrapper when an ingest event had to be compacted or replaced
 * to stay under the per-frame byte budget. The DO treats this as a
 * liveness-relevant signal but does not persist or broadcast it to /stream
 * clients; it is an internal size-safety diagnostic only.
 */
export type WrapperEventTruncatedData = {
  originalStreamEventType: StreamEventType;
  kiloEventName?: string;
  originalBytes: number;
  compactedBytes?: number;
  reason: string;
};

/**
 * Preparation step identifiers for async preparation progress events.
 *
 * This module goes into the isolated wrapper bundle, which cannot resolve a
 * workspace package, so the step list and preparation wire types stay local.
 * `protocol.preparation-steps.parity.test.ts` holds the list and wire type
 * shapes equal to the canonical contract in `@kilocode/cloud-agent-sdk`.
 */
export const PREPARING_STEPS = [
  'disk_check',
  'workspace_setup',
  'cloning',
  'branch',
  'devcontainer_setup',
  'setup_commands',
  'session_setup_commands',
  'start_commands',
  'workspace_restore',
  'workspace_backup',
  'sandbox_provision',
  'environment_snapshot',
  'sandbox_boot',
  'snapshot_fallback',
  'kilo_server',
  'kilo_session',
  'workspace_reset',
  'restore_incomplete',
  'ready',
  'failed',
] as const;

export type PreparingStep = (typeof PREPARING_STEPS)[number];

export type PreparationAttemptStatus = 'running' | 'completed' | 'failed';
export type PreparationStepKind = 'phase' | 'setup_command';
export type PreparationStepStatus = 'running' | 'completed' | 'failed';

export type PreparationStepSnapshot = {
  id: string;
  key: PreparingStep;
  kind: PreparationStepKind;
  label: string;
  status: PreparationStepStatus;
  startedAt: number;
  startedRevision?: number;
  completedAt?: number;
  revision: number;
  latestDetail?: string;
  /** Capture time of the selected snapshot, in Unix epoch milliseconds. */
  snapshotCapturedAt?: number;
  safeError?: string;
  command?: string;
  commandIndex?: number;
  commandCount?: number;
  parentStepId?: string;
  outputTail?: string;
  outputTruncated?: boolean;
  exitCode?: number;
};

export type PreparationAttempt = {
  id: string;
  triggerMessageId: string;
  status: PreparationAttemptStatus;
  startedAt: number;
  completedAt?: number;
  safeError?: string;
  revision: number;
  steps: PreparationStepSnapshot[];
};

type PreparingEventDataV2Base = {
  version: 2;
  attemptId: string;
  triggerMessageId: string;
  revision: number;
  timestamp: number;
  step: PreparingStep;
  message: string;
};

export type PreparingEventDataV2 = PreparingEventDataV2Base &
  (
    | { action: 'attempt_started' }
    | {
        action: 'step_started';
        stepId: string;
        kind: PreparationStepKind;
        label: string;
        command?: string;
        commandIndex?: number;
        commandCount?: number;
        parentStepId?: string;
      }
    | { action: 'step_progress'; stepId: string; detail: string; snapshotCapturedAt?: number }
    | { action: 'step_output'; stepId: string; output: string }
    | { action: 'step_completed'; stepId: string; exitCode?: number }
    | { action: 'step_failed'; stepId: string; safeError: string; exitCode?: number }
    | { action: 'attempt_completed' }
    | { action: 'attempt_failed'; safeError: string }
    | { action: 'attempt_snapshot'; attempt: Omit<PreparationAttempt, 'steps'> }
    | { action: 'step_snapshot'; stepSnapshot: PreparationStepSnapshot }
  );

/**
 * Data included in 'preparing' events (workspace preparation progress).
 */
export type PreparingEventData =
  | {
      step: PreparingStep;
      message: string;
      /** Branch name, included in the 'ready' step after preparation completes. */
      branch?: string;
    }
  | PreparingEventDataV2;

/** Cloud infrastructure status types. */
export const CLOUD_STATUS_TYPES = ['preparing', 'ready', 'finalizing', 'error'] as const;
export type CloudStatusType = (typeof CLOUD_STATUS_TYPES)[number];

/** Data included in 'cloud.status' events. Null clears the live status. */
export type CloudStatusData = {
  cloudStatus: {
    type: CloudStatusType;
    step?: string;
    message?: string;
  } | null;
};

/**
 * Data included in 'cloud.hosted.status' events. The chat learns that Session Sync refused its
 * hosted row while it is already open, and that a backfilled row restored it, without a reload.
 */
export type CloudHostedStatusData = {
  cloudSessionId: string;
  hostedStorageLimit: boolean;
};

/** Session status as reported by the Kilo server via session.status events. */
export type SessionStatus =
  | { type: 'busy' }
  | { type: 'idle' }
  | { type: 'retry'; attempt: number; message: string; next: number }
  | { type: 'offline'; requestID: string; message: string };

/** Data included in 'connected' events. */
export type ConnectedEventData = {
  bootstrapPending?: boolean;
  ancillaryOmittedItemCount?: number;
  sessionStatus?: SessionStatus;
  cloudStatus?: { type: CloudStatusType; step?: string; message?: string };
  activeMessageId?: string | null;
  pendingInteractions?: { questions: unknown[]; permissions: unknown[] };
};

/**
 * Data included in 'commands.available' events.
 * The catalog of kilo slash commands the user can invoke in this session.
 * `template` is intentionally stripped — kilo handles substitution server-side.
 */
export type CommandsAvailableData = {
  commands: SlashCommandInfo[];
  /**
   * Present when the wrapper bounded the catalog to the shared limits. The
   * client renders a notice for it, so a catalog that is missing rows is never
   * silent. Absent means the commands are the whole catalog.
   */
  catalogStatus?: SlashCommandCatalogStatus;
};

/**
 * Regex for validating session IDs (`workspace_<uuid>`).
 * Shared between worker (zod schema) and wrapper (defense-in-depth validation).
 */
export const SESSION_ID_RE = new RegExp(
  `^${WORKSPACE_SESSION_ID_PREFIX}[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`
);
