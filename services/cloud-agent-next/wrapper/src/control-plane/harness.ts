import type {
  ControlPlaneAnswerReply,
  ControlPlaneSessionCredentialsPayload,
} from '../../../src/shared/control-plane-protocol.js';
import type { BoundedSlashCommandCatalog } from '../../../src/shared/slash-commands.js';
import type { WorktreeKiloCleanupClient } from '../control/delete-worktree.js';
import type { CondenseResult } from '../condense-on-complete.js';
import type { SessionObservation } from './session-supervisor.js';
import type { RestoreRoots } from '../restore-roots.js';
import type { WrapperKiloClient } from '../kilo-api.js';
import type { BackgroundActivityInventory } from '../../../src/shared/background-activity.js';
import type { AgentBoard } from '../../../src/shared/agent-board.js';
import type { ControlDiagnosticReporter } from '../../../src/shared/control-diagnostics.js';

/** The runtime's harness does not serve this native operation. */
export class UnsupportedOperationError extends Error {}

export type HarnessSession = { sessionId: string; directory: string; signal?: AbortSignal };
export type HarnessPrompt = HarnessSession & {
  messageId: string;
  prompt?: string;
  parts?: Array<
    { type: 'text'; text: string } | { type: 'file'; mime: string; url: string; filename?: string }
  >;
  agent?: string;
  model?: string;
  variant?: string;
  /** Server-owned context the model reads before the prompt. */
  context?: string;
  wakeup?: { instruction: string | null; firing?: true };
};
export type HarnessObservationInput = {
  directory: string;
  observedDirectories: Iterable<string>;
  knownSessions: Array<{ id: string; directory: string; messageIds: string[] }>;
  signal: AbortSignal;
};
/**
 * Pre-dispatch model catalog check for the Kilo v2 harness. The model list
 * alone cannot distinguish a settled catalog failure from an incomplete
 * startup catalog or a missing model, so the harness reads `catalog.status`.
 */
export type ModelCatalogFailureKind = 'network' | 'http';
export type ModelCatalogCheck =
  | { state: 'ready' }
  | { state: 'transient_failure'; kind: ModelCatalogFailureKind; status?: number }
  | { state: 'unavailable' };
export type HarnessTerminal = {
  id: string;
  title: string;
  command: string;
  args: string[];
  cwd: string;
  status: 'running' | 'exited';
  pid: number;
};
export type HarnessTerminalConnection = {
  socket: WebSocket;
  /** Sent to the browser before any socket message, to restore the screen. */
  greeting?: string;
  /** Persistent PTY status when the harness tracks it; absent means running. */
  status?: HarnessTerminal['status'];
};
export type HarnessTerminals = {
  createPty(input: {
    /** The Kilo session that owns the terminal. */
    sessionId: string;
    cwd: string;
    title: string;
    env: Record<string, string>;
  }): Promise<HarnessTerminal>;
  resizePty(
    id: string,
    size: { cols: number; rows: number },
    directory?: string
  ): Promise<HarnessTerminal>;
  deletePty(id: string, directory?: string): Promise<boolean>;
  /** `attachmentId` is unique to one browser connection. */
  connectPty(
    id: string,
    directory: string,
    attachmentId: string
  ): Promise<HarnessTerminalConnection>;
  isIdle(directory: string, signal: AbortSignal): Promise<boolean>;
  /** Synchronous canonical status cache for immediate liveness checks. */
  peekPtyStatus?(id: string, directory?: string): HarnessTerminal['status'] | undefined;
  /** Persistent PTY liveness; harnesses without per-PTY status omit it. */
  getPtyStatus?(
    id: string,
    directory?: string,
    signal?: AbortSignal
  ): Promise<HarnessTerminal['status'] | undefined>;
  /** Records a PTY exit observed outside the persistent PTY service. */
  markPtyExited?(id: string, directory?: string): void;
};

export type HarnessReads = Pick<
  WrapperKiloClient,
  | 'getSessionDetails'
  | 'getSessionStatuses'
  | 'getSessionTodos'
  | 'getSessionDiff'
  | 'getQuestions'
  | 'getPermissions'
> & {
  getBackgroundActivity?: (
    sessionId: string,
    directory: string,
    signal: AbortSignal
  ) => Promise<BackgroundActivityInventory>;
  getAgentBoard?: (
    sessionId: string,
    directory: string,
    signal: AbortSignal,
    onDiagnostic?: ControlDiagnosticReporter
  ) => Promise<AgentBoard>;
  /** Kilo v1 message rows. Other harnesses keep native messages in Cloud history. */
  getRecentSessionMessages?: WrapperKiloClient['getRecentSessionMessages'];
};

export type Harness = {
  clearWakeupInstruction?(sessionId: string): Promise<void>;
  /** Safe to open siblings without suppressing later session-ingest file restoration. */
  supportsHistoryPreload?: boolean;
  open(
    input: HarnessSession & {
      /** Reads one page of this session's Cloud history; v2 restores from it. */
      readHistoryPage?(cursor: string | undefined): Promise<unknown>;
      env: Record<string, string>;
      freshAllocation?: true;
      /** Restore workspace files from session ingest. Kilo v2 has no such source. */
      restoreFiles: boolean;
      roots?: RestoreRoots;
      onRestore(): void;
      snapshotRestore?: {
        startedAt?: number;
        timings: Partial<Record<'downloadMs' | 'importMs' | 'diffsMs', number>>;
        durationMs?: number;
        result?: {
          outcome: 'restored' | 'partial' | 'fallback' | 'failed';
          reason?: 'download' | 'import' | 'diffs' | 'not_found' | 'empty';
        };
      };
    }
  ): Promise<boolean>;
  submit(input: HarnessPrompt): Promise<void>;
  /** Kilo v2 only: reads the model catalog before the first native prompt. */
  checkModelCatalog?(input: HarnessSession & { model: string }): Promise<ModelCatalogCheck>;
  command(
    input: HarnessSession & {
      command: string;
      args?: string;
      messageId?: string;
      agent?: string;
      model?: string;
      variant?: string;
    }
  ): Promise<void>;
  compact(
    input: HarnessSession & {
      /** Native message identity for Kilo v2; the Kilo v1 summarize API cannot accept an ID. */
      messageId: string;
      model: string;
      auto?: boolean;
    }
  ): Promise<'executed' | 'replayed'>;
  condense(input: HarnessSession & { model: string }): Promise<CondenseResult>;
  answer(input: {
    directory: string;
    reply: ControlPlaneAnswerReply;
    interactive?: boolean;
    signal?: AbortSignal;
  }): Promise<boolean>;
  interrupt(input: HarnessSession): Promise<boolean>;
  /** Full-tree HTTP/marker completion proof, supported only by the Kilo v2 harness. */
  drainSession?: (input: HarnessSession & { token?: string }) => Promise<boolean>;
  observe(input: HarnessObservationInput): Promise<SessionObservation[]>;
  release(input: HarnessSession & { deadlineMs: number; signal: AbortSignal }): Promise<{
    ok: boolean;
    sessions: number;
    failures: number;
    elapsedMs: number;
  }>;
  listCommands(): Promise<BoundedSlashCommandCatalog>;
  generateCommitMessage(input: {
    path: string;
    signal?: AbortSignal;
  }): Promise<{ message: string }>;
  updateCloudAgentMcp(
    credential: NonNullable<ControlPlaneSessionCredentialsPayload['cloudAgentMcp']>,
    signal?: AbortSignal
  ): Promise<void>;
  isUnavailableError(error: unknown): boolean;
  reads: HarnessReads;
  terminals: HarnessTerminals;
  worktree: WorktreeKiloCleanupClient;
};
