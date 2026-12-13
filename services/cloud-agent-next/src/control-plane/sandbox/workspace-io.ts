import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  CONTROL_PLANE_REQUEST_TIMEOUT_MS,
  type ControlPlaneControlResult,
  type ControlPlaneRequestError,
  type ControlPlaneSandboxFileDataFrame,
  type ControlPlaneSandboxRequestFrame,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import type { AllocationState } from './allocation.js';
import type { Platform } from './platform.js';
import { SandboxFileTransfers } from './sandbox-files.js';
import { readSandboxProcess, type SandboxProcessDatabase } from './sandbox-processes.js';
import type { ControlRequestHandoff } from './wrapper-control-errors.js';
import { isSandboxV1Workspace, type WorkspaceSpecRecord } from './workspace-spec.js';

/** The owners Sandbox v1 workspace I/O asks. Each answer is read when it is used. */
type IoOwners = {
  allocation: {
    read(): Promise<AllocationState>;
    /** Moves the idle clock after a workspace mutation; on containers it also renews the lease. */
    touchWorkspace(allocationId: string | null): Promise<void>;
  };
  wrapper: { send(socket: WebSocket, frame: ControlPlaneWrapperFrame): boolean };
  /** The open uploads, each with the socket that accepted its write window. */
  pending: {
    uploadSocket(requestId: string): WebSocket | undefined;
    trackUpload(requestId: string, socket: WebSocket): void;
    dropUpload(requestId: string): void;
  };
  control: {
    /**
     * Sends a request on the bound socket under the serial queue, unless `validateDispatch` names
     * a refusal, and hands back the reply to await outside the queue.
     */
    begin(
      frame: Extract<ControlPlaneWrapperFrame, { requestId: string }>,
      timeoutMs?: number,
      timeoutFailure?: ControlPlaneControlResult,
      validateDispatch?: (state: AllocationState, socket: WebSocket) => string | undefined,
      onWrapperReply?: () => void
    ): Promise<ControlRequestHandoff>;
  };
  stop: { inFlight(): boolean };
  /** Fences the workspace disk snapshot: the disk is about to change. */
  snapshots: { fence(reason?: string): void };
  workspace: {
    spec(): WorkspaceSpecRecord | null;
    /** False once the workspace is being deleted. */
    mutable(): boolean;
  };
};

/**
 * Sandbox v1 workspace I/O: how a file or process request is admitted, fenced and sent to the
 * wrapper, and the workspace file API on top of it.
 */
export class WorkspaceIo {
  /**
   * The workspace file API, confined by the wrapper to the workspace root: assembled read frames
   * and bounded write windows. A chunk goes out only on the connection that opened its upload.
   */
  private readonly sandboxFileTransfers = new SandboxFileTransfers({
    send: frame => {
      const socket = this.owners.pending.uploadSocket(frame.requestId);
      if (socket === undefined || !this.owners.workspace.mutable() || this.owners.stop.inFlight()) {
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
    const generation = this.owners.workspace.spec()?.allocationGeneration;
    const handoff = await this.platform.enqueue(() =>
      this.owners.control.begin(
        frame,
        timeoutMs,
        undefined,
        (state, socket) => {
          const workspace = this.owners.workspace.spec();
          if (workspace?.desiredState === 'deleted') return 'workspace_deleted';
          if (
            isSandboxV1Workspace(workspace) &&
            (workspace?.desiredState !== 'ready' || workspace.allocationGeneration !== generation)
          )
            return 'workspace_not_ready';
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
      isSandboxV1Workspace(this.owners.workspace.spec()) &&
      (frame.type === 'sandbox.file.write.end' ||
        (frame.type === 'sandbox.file.op' && frame.op !== 'read' && frame.op !== 'list'))
    ) {
      await this.platform.enqueue(async () => {
        const state = await this.owners.allocation.read();
        const workspace = this.owners.workspace.spec();
        if (
          workspace?.desiredState === 'ready' &&
          workspace.allocationGeneration === generation &&
          state.allocationId === expected.allocationId &&
          state.connectionId === expected.connectionId
        ) {
          await this.owners.allocation.touchWorkspace(state.allocationId);
        }
      });
    }
    return result;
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
    if (!this.owners.workspace.mutable()) return this.workspaceDeletedRefusal();
    return this.sandboxFileTransfers.writeFile(path, content, mode, fileMode);
  }

  listFiles(path: string, cursor?: string, limit?: number) {
    return this.sandboxFileTransfers.list(path, cursor, limit);
  }

  async removePath(path: string) {
    if (!this.owners.workspace.mutable()) return this.workspaceDeletedRefusal();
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
