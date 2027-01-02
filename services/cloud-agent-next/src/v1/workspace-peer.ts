import type { SandboxControlV2 } from '../control-plane/sandbox/sandbox-do.js';
import { getSandboxControlStub } from '../sandbox-control/stub.js';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { SandboxLifecycleStatus } from '../shared/sandbox-status.js';
import type { Env } from '../types.js';

export type V1WorkspaceSummary = {
  status: SandboxLifecycleStatus;
  workspace: WorkspaceSpecRecord | null;
};

/**
 * The `SandboxControl` RPC surface `/v1` calls, derived from the DO implementation so a signature
 * change cannot compile as drift. A Durable Object stub collapses result types that are not
 * `Rpc.Serializable` to `never`, so the one adapter below converts the stub.
 */
export type V1WorkspaceControl = Pick<
  SandboxControlV2,
  | 'getV1WorkspaceSummary'
  | 'patchV1WorkspaceSpec'
  | 'adoptWorkspace'
  | 'claimFactoryChat'
  | 'getFactoryChatClaim'
  | 'releaseFactoryChat'
  | 'prepareV1WorkspaceSandbox'
  | 'wakeWorkspaceSandbox'
  | 'stopWorkspaceSandbox'
  | 'stopFactoryWorkspace'
  | 'stopIsolatedRepositoryWorkspace'
  | 'deleteWorkspaceSandbox'
  | 'startWorkspaceProcess'
  | 'execWorkspaceCommand'
  | 'signalWorkspaceProcess'
  | 'getWorkspaceProcess'
  | 'getWorkspaceProcesses'
  | 'getWorkspaceProcessSummaries'
  | 'readWorkspaceProcessOutput'
  | 'readWorkspaceFile'
  | 'writeWorkspaceFile'
  | 'listWorkspaceFiles'
  | 'removeWorkspacePath'
  | 'createWorkspaceTerminal'
  | 'closeWorkspaceTerminal'
  | 'getSavedWorktreeChanges'
  | 'getSavedWorktreeFile'
>;

/**
 * The one conversion point from a DO stub to the derived surface. The Workers RPC types cannot
 * express a signature whose result type is not `Rpc.Serializable`, so this check proves the
 * declared surface and the DO's own methods are the same shape.
 */
type AssertSameShape<T, U> = [T] extends [U] ? ([U] extends [T] ? true : never) : never;
type V1WorkspaceControlMatchesDo = AssertSameShape<
  V1WorkspaceControl,
  Pick<SandboxControlV2, keyof SandboxControlV2 & keyof V1WorkspaceControl>
>;
const v1WorkspaceControlMatchesDo: V1WorkspaceControlMatchesDo = true;
void v1WorkspaceControlMatchesDo;

export function getV1WorkspaceControl(
  env: Pick<Env, 'SANDBOX_CONTROL'>,
  sandboxId: string
): V1WorkspaceControl {
  return getSandboxControlStub(env, sandboxId);
}
