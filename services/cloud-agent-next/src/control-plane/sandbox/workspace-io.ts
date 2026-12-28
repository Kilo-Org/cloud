import {
  logControlDiagnostic,
  sanitizeDiagnosticToken,
} from '../../sandbox-control/diagnostics.js';
import {
  CONTROL_PLANE_REQUEST_TIMEOUT_MS,
  type ControlPlaneControlResult,
  type ControlPlaneRequestError,
  type ControlPlaneSandboxFileDataFrame,
  type ControlPlaneSandboxRequestFrame,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import { touchWorkspaceActivity, type WorkspaceTouchOwners } from './allocation-events.js';
import { beginControlRequest, type ControlOwners } from './control-requests.js';
import type { Platform } from './platform.js';
import { SandboxFileTransfers } from './sandbox-files.js';
import { readSandboxProcess, type SandboxProcessDatabase } from './sandbox-processes.js';
import { readWorkspaceSpecState, workspaceMutable } from './workspace-spec.js';

/**
 * The owners Sandbox v1 workspace I/O asks, besides those its control requests ask. Each answer is
 * read when it is used.
 */
type IoOwners = ControlOwners &
  WorkspaceTouchOwners & {
    wrapper: { send(socket: WebSocket, frame: ControlPlaneWrapperFrame): boolean };
    /** The open uploads, each with the socket that accepted its write window. */
    pending: {
      uploadSocket(requestId: string): WebSocket | undefined;
      trackUpload(requestId: string, socket: WebSocket): void;
      dropUpload(requestId: string): void;
    };
    stop: { inFlight(): boolean };
    /** Whether the stored workspace is still ready on the allocation generation a request began on. */
    prepare: { ready(generation: string | null | undefined): boolean };
    /** Fences the workspace disk snapshot: the disk is about to change. */
    snapshots: { fence(reason?: string): void };
  };

/** A mutation's workspace activity touch, deferred until after its reply. */
type PendingActivity = {
  generation: string | null | undefined;
  allocationId: string | null;
  connectionId: string | null;
  /** How many times this touch has failed and been restored for retry. */
  retries: number;
};

/** Failed deferred touches are retried this many times before they are dropped. */
const MAX_ACTIVITY_TOUCH_RETRIES = 2;

/**
 * Sandbox v1 workspace I/O: how a file or process request is admitted, fenced and sent to the
 * wrapper, and the workspace file API on top of it.
 */
export class WorkspaceIo {
  private activityTouchRunning = false;
  private pendingActivity: PendingActivity | null = null;

  /**
   * The workspace file API, confined by the wrapper to the workspace root: assembled read frames
   * and bounded write windows. A chunk goes out only on the connection that opened its upload.
   */
  private readonly sandboxFileTransfers = new SandboxFileTransfers({
    admitWrite: requestId => {
      const socket = this.owners.pending.uploadSocket(requestId);
      if (socket === undefined || !workspaceMutable(this.db) || this.owners.stop.inFlight()) {
        this.owners.pending.dropUpload(requestId);
        return false;
      }
      return true;
    },
    send: frame => {
      const socket = this.owners.pending.uploadSocket(frame.requestId);
      if (socket === undefined) {
        this.owners.pending.dropUpload(frame.requestId);
        return false;
      }
      return this.owners.wrapper.send(socket, frame);
    },
    request: (frame, timeoutMs) => this.request(frame, timeoutMs),
    finishWrite: requestId => this.owners.pending.dropUpload(requestId),
  });

  constructor(
    private readonly platform: Platform,
    private readonly db: SandboxProcessDatabase,
    private readonly owners: IoOwners
  ) {}

  /**
   * One `sandbox.*` request to the wrapper. The reply is resolved on the raw
   * socket path, so the caller awaits it outside the serial queue.
   */
  async request(
    frame: ControlPlaneSandboxRequestFrame,
    timeoutMs: number = CONTROL_PLANE_REQUEST_TIMEOUT_MS,
    onWrapperReply?: () => void
  ): Promise<ControlPlaneControlResult> {
    const expected = await this.owners.allocation.read();
    const generation = readWorkspaceSpecState(this.db)?.allocationGeneration;
    let isSandboxV1: boolean = false;
    const handoff = await this.platform.enqueue(() =>
      beginControlRequest(
        this.db,
        this.owners,
        frame,
        timeoutMs,
        undefined,
        (state, socket) => {
          const workspace = readWorkspaceSpecState(this.db);
          if (workspace?.desiredState === 'deleted') return 'workspace_deleted';
          isSandboxV1 = workspace?.contract === 'sandbox_v1';
          if (isSandboxV1 && !this.owners.prepare.ready(generation)) return 'workspace_not_ready';
          if (
            state.allocationId !== expected.allocationId ||
            state.connectionId !== expected.connectionId
          )
            return 'connection_changed';
          if (this.owners.stop.inFlight()) return 'workspace_stopping';
          if (frame.type === 'sandbox.process.start') {
            const record = readSandboxProcess(this.db, frame.processId);
            if (record?.status !== 'starting' || record.allocationGeneration !== state.allocationId)
              return 'allocation_changed';
            this.owners.snapshots.fence('process_start');
          }
          if (frame.type === 'sandbox.terminal.create')
            this.owners.snapshots.fence('terminal_start');
          if (
            frame.type === 'sandbox.file.write.begin' ||
            frame.type === 'sandbox.file.write.end' ||
            (frame.type === 'sandbox.file.op' && frame.op !== 'read' && frame.op !== 'list')
          )
            this.owners.snapshots.fence('file_mutation');
          if (
            frame.type === 'sandbox.file.write.end' &&
            this.owners.pending.uploadSocket(frame.requestId) !== socket
          )
            return 'connection_changed';
          if (frame.type === 'sandbox.file.write.begin')
            this.owners.pending.trackUpload(frame.requestId, socket);
        },
        onWrapperReply
      )
    );
    if ('error' in handoff) {
      if (frame.type === 'sandbox.file.write.end' || frame.type === 'sandbox.file.write.begin')
        this.owners.pending.dropUpload(frame.requestId);
      return handoff.error;
    }
    if (frame.type === 'sandbox.file.write.begin') {
      const reply = await handoff.promise;
      if (!reply.ok) this.owners.pending.dropUpload(frame.requestId);
      return reply;
    }
    if (frame.type === 'sandbox.file.write.end') this.owners.pending.dropUpload(frame.requestId);
    const result = await handoff.promise;
    if (
      result.ok &&
      isSandboxV1 &&
      (frame.type === 'sandbox.file.write.end' ||
        (frame.type === 'sandbox.file.op' && frame.op !== 'read' && frame.op !== 'list'))
    ) {
      this.scheduleWorkspaceActivityTouch(generation, expected);
    }
    return result;
  }

  /**
   * Coalesces concurrent post-mutation activity touches into one deferred serial-queue task. The
   * mutation reply never waits for it; the latest mutation's generation and connection are checked
   * again on the queue before the idle clock, alarm and provider lease are moved.
   */
  private scheduleWorkspaceActivityTouch(
    generation: string | null | undefined,
    expected: { allocationId: string | null; connectionId: string | null }
  ): void {
    this.pendingActivity = {
      generation,
      allocationId: expected.allocationId,
      connectionId: expected.connectionId,
      retries: 0,
    };
    this.drainWorkspaceActivity();
  }

  /**
   * Drains coalesced activity touches on the serial queue. A failed touch is restored and retried
   * a bounded number of times; a newer mutation's touch supersedes it.
   */
  private drainWorkspaceActivity(): void {
    if (this.activityTouchRunning || this.pendingActivity === null) return;
    this.activityTouchRunning = true;
    let failed: PendingActivity | null = null;
    const work = this.platform
      .enqueue(async () => {
        try {
          for (;;) {
            if (failed === null) {
              if (this.pendingActivity === null) return;
              failed = this.pendingActivity;
              this.pendingActivity = null;
            }
            const activity = failed;
            const state = await this.owners.allocation.read();
            if (
              this.owners.prepare.ready(activity.generation) &&
              state.allocationId === activity.allocationId &&
              state.connectionId === activity.connectionId
            ) {
              await touchWorkspaceActivity(this.platform, this.db, this.owners, state.allocationId);
            }
            failed = null;
          }
        } finally {
          this.activityTouchRunning = false;
        }
      })
      .catch(error => {
        logControlDiagnostic(
          'workspace_activity_touch_failed',
          {
            sandboxId: this.platform.sandboxId,
            errorName: error instanceof Error ? sanitizeDiagnosticToken(error.name) : 'unknown',
            cause: error instanceof Error ? sanitizeDiagnosticToken(error.message) : 'unknown',
          },
          'warn'
        );
        const pending =
          this.pendingActivity ??
          (failed !== null && failed.retries < MAX_ACTIVITY_TOUCH_RETRIES
            ? { ...failed, retries: failed.retries + 1 }
            : null);
        if (pending === null) return;
        this.pendingActivity = pending;
        this.drainWorkspaceActivity();
      });
    this.platform.waitUntil(work);
  }

  readFile(path: string) {
    return this.sandboxFileTransfers.readFile(path);
  }

  async writeFile(
    path: string,
    content: Uint8Array,
    mode?: number,
    fileMode?: 'create' | 'append'
  ) {
    if (!workspaceMutable(this.db)) return this.workspaceDeletedRefusal();
    return this.sandboxFileTransfers.writeFile(path, content, mode, fileMode);
  }

  listFiles(path: string, cursor?: string, limit?: number) {
    return this.sandboxFileTransfers.list(path, cursor, limit);
  }

  async removePath(path: string) {
    if (!workspaceMutable(this.db)) return this.workspaceDeletedRefusal();
    return this.sandboxFileTransfers.remove(path);
  }

  /** Captures a `sandbox.file.data` frame for the read that requested it. */
  acceptData(frame: ControlPlaneSandboxFileDataFrame): void {
    this.sandboxFileTransfers.acceptData(frame);
  }

  private workspaceDeletedRefusal(): { ok: false; error: ControlPlaneRequestError } {
    logControlDiagnostic('sandbox_v1_file_refused', {
      sandboxId: this.platform.sandboxId,
      reason: 'workspace_deleted',
    });
    return {
      ok: false,
      error: {
        code: 'workspace_deleted',
        message: 'The workspace is being deleted',
        retryable: false,
      },
    };
  }
}
