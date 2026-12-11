import { isInteractiveSessionOrigin } from '../../shared/control-plane-permission.js';
import type { AllocationKind } from './allocation.js';
import type { RouteRecord } from './routes.js';
import type { WorkspaceSnapshotAllocation } from './workspace-snapshot.js';

/**
 * How long a retained BYOC workspace disk waits with no interactive session
 * before the Worker releases it. The retained disk is the fast resume point,
 * so the default keeps a workspace warm for a full day of ordinary use.
 */
export const DEFAULT_RETAINED_WORKSPACE_RELEASE_MS = 24 * 60 * 60 * 1_000;

/** The configured grace period. An absent or invalid value keeps the default. */
export function retainedWorkspaceReleaseMs(source: {
  BYOC_RETAINED_DISK_IDLE_MS?: string;
}): number {
  const raw = source.BYOC_RETAINED_DISK_IDLE_MS?.trim();
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return DEFAULT_RETAINED_WORKSPACE_RELEASE_MS;
  return Number(raw);
}

/**
 * A durable reason the retained disk must stay. Every value names a state the
 * caller can read; the release runs only when none applies.
 */
export type RetainedWorkspaceReleaseBlocker =
  | 'allocation_not_stopped'
  | 'unconfirmed_stop'
  | 'workspace_deleted'
  | 'workspace_preparing'
  | 'sandbox_v1_workspace'
  | 'explicit_lifetime'
  | 'preparing_route'
  | 'interactive_route'
  | 'pending_restore';

export type RetainedWorkspaceReleaseInput = {
  allocationKind: AllocationKind;
  /** The stop ladder exhausted without a provider confirmation. */
  unconfirmedStop: boolean;
  workspace: { contract: string; desiredState: string; idleTimeoutMs: number | null } | null;
  routes: readonly Pick<RouteRecord, 'state' | 'credentialSource'>[];
  disk: Pick<WorkspaceSnapshotAllocation, 'restore' | 'prepared' | 'recovery'> | undefined;
};

/**
 * The one owner of the release decision for a retained BYOC disk. A workspace
 * with no route at all is unattended: nothing can resume it without a new
 * prepare, and that prepare warms the workspace again.
 */
export function retainedWorkspaceReleaseBlocker(
  input: RetainedWorkspaceReleaseInput
): RetainedWorkspaceReleaseBlocker | undefined {
  if (input.allocationKind !== 'stopped') return 'allocation_not_stopped';
  if (input.unconfirmedStop) return 'unconfirmed_stop';
  const workspace = input.workspace;
  if (workspace?.desiredState === 'deleted') return 'workspace_deleted';
  if (workspace?.desiredState === 'preparing') return 'workspace_preparing';
  // A sandbox_v1 workspace stays resumable with zero chats on its preserved
  // disk; only its explicit deletion owns that disk (`.specs/sandbox-api.md`).
  if (workspace?.contract === 'sandbox_v1') return 'sandbox_v1_workspace';
  // An explicit lifetime is the caller's choice: it wins over the default.
  if (workspace !== null && workspace.idleTimeoutMs !== null) return 'explicit_lifetime';
  if (input.routes.some(route => route.state === 'preparing')) return 'preparing_route';
  if (
    input.routes.some(route =>
      isInteractiveSessionOrigin(route.credentialSource?.createdOnPlatform)
    )
  )
    return 'interactive_route';
  if (retainedRestorePending(input.disk)) return 'pending_restore';
  return undefined;
}

/**
 * A retained-disk restore that has not completed, or a failed one that still
 * offers recovery. The disk holds the only copy of the workspace there.
 */
export function retainedRestorePending(
  disk: Pick<WorkspaceSnapshotAllocation, 'restore' | 'prepared' | 'recovery'> | undefined
): boolean {
  if (disk?.recovery !== undefined) return true;
  return disk?.restore?.retained === true && disk.prepared !== true;
}
