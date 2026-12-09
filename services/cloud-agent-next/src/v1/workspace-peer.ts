import type { SandboxControlV2 } from '../control-plane/sandbox/sandbox-do.js';
import type { SandboxFileList, SandboxFileResult } from '../control-plane/sandbox/sandbox-files.js';
import type { SandboxProcessRecord } from '../control-plane/sandbox/sandbox-processes.js';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type {
  ControlPlaneRequestError,
  SandboxPrepareCredentials,
  SandboxPrepareSpec,
} from '../shared/control-plane-protocol.js';
import type { SandboxLifecycleStatus } from '../shared/sandbox-status.js';
import type { EnsureAllocationInput } from '../control-plane/sandbox/sandbox-do.js';
import type { WorkspaceSpecPayload } from '../control-plane/sandbox/workspace-spec.js';

export type V1WorkspaceSummary = {
  status: SandboxLifecycleStatus;
  workspace: WorkspaceSpecRecord | null;
};

/**
 * The `SandboxControl` RPC surface `/v1` calls, named here because a Durable Object stub
 * collapses result types that are not `Rpc.Serializable` to `never`. Each signature mirrors the
 * DO method exactly; the router only forwards the call.
 */
export type V1WorkspaceControl = {
  getV1WorkspaceSummary(): Promise<V1WorkspaceSummary>;
  patchV1WorkspaceSpec(label: string | null): Promise<boolean>;
  adoptWorkspace(input: {
    workspaceId: string;
    contract: 'sandbox_v1' | 'legacy_chat_workspace';
    origin: string | null;
    spec: WorkspaceSpecPayload;
  }): Promise<{ specRevision: number; spec: WorkspaceSpecPayload }>;
  prepareV1WorkspaceSandbox(input: {
    spec: SandboxPrepareSpec;
    credentials?: SandboxPrepareCredentials;
  }): Promise<{ error?: ControlPlaneRequestError }>;
  wakeWorkspaceSandbox(input: {
    ensure?: EnsureAllocationInput;
    credentials?: SandboxPrepareCredentials;
  }): Promise<{ generation: string; preparing: boolean; error?: ControlPlaneRequestError }>;
  stopWorkspaceSandbox(): Promise<{
    generation: string;
    stopRequested: boolean;
    error?: ControlPlaneRequestError;
  }>;
  deleteWorkspaceSandbox(input: {
    workspaceId: string;
    kiloUserId: string;
  }): Promise<{ deleted: true; cleanup: 'complete' | 'pending' }>;
  startWorkspaceProcess(input: {
    processId: string;
    argv: string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs: number;
    detached?: true;
    idempotencyKey?: string;
    requestSha256?: string;
  }): Promise<
    | { ok: true; processId: string; replayed: boolean }
    | { ok: false; error: ControlPlaneRequestError }
  >;
  execWorkspaceCommand: SandboxControlV2['execWorkspaceCommand'];
  signalWorkspaceProcess(input: { processId: string; signal: 'TERM' | 'KILL' | 'INT' }): Promise<{
    ok: boolean;
    error?: ControlPlaneRequestError;
    deferred?: { operationId: string; generation: string };
  }>;
  getWorkspaceProcesses(): Promise<SandboxProcessRecord[]>;
  readWorkspaceProcessOutput(input: {
    processId: string;
    fromSeq: number;
    maxBytes?: number;
  }): Promise<
    | { ok: true; chunks: Array<{ seq: number; stream: 'stdout' | 'stderr'; data: string }> }
    | { ok: false; error: ControlPlaneRequestError }
  >;
  readWorkspaceFile(path: string): Promise<SandboxFileResult<Uint8Array>>;
  writeWorkspaceFile(
    path: string,
    content: Uint8Array,
    mode?: number,
    fileMode?: 'create' | 'append'
  ): Promise<SandboxFileResult<{ size: number }>>;
  listWorkspaceFiles(
    path: string,
    cursor?: string,
    limit?: number
  ): Promise<SandboxFileResult<SandboxFileList>>;
  removeWorkspacePath(path: string): Promise<SandboxFileResult<null>>;
  getWorkspaceChanges(): Promise<
    | { ok: true; diff: string; files: number; truncated: boolean }
    | { ok: false; error: ControlPlaneRequestError }
  >;
};
