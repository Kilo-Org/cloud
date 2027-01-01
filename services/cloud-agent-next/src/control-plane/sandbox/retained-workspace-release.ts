import type { SandboxInteractionPolicy } from '../../shared/control-plane-permission.js';
import type { AllocationKind } from './allocation.js';
import type { RouteRecord } from './routes.js';
import type { WorkspaceSnapshotAllocation } from './workspace-snapshot.js';

/** The grace period a stopped workspace uses. */
export type RetainedWorkspaceGraceKind = SandboxInteractionPolicy;

/**
 * How long a stopped workspace with no interactive session keeps its retained
 * disk. Ten minutes: webhook, code-review and scheduled work rarely resumes
 * its disk, and every retained disk is a paid EBS volume. A production account
 * filled its gp3 quota with one-off workspaces held for a full day.
 */
export const DEFAULT_RETAINED_WORKSPACE_RELEASE_MS = 10 * 60 * 1_000;

/**
 * How long a stopped workspace with an interactive session keeps its retained
 * disk. Fourteen days: the user of the web UI, desktop or Agent Manager may
 * return, so its disk is the fast resume point rather than idle capacity.
 */
export const DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS = 14 * 24 * 60 * 60 * 1_000;

/** A configured period. An absent or invalid value keeps `fallback`. */
function configuredMs(raw: string | undefined, fallback: number): number {
  const value = raw?.trim();
  if (value === undefined || !/^\d{1,15}$/.test(value)) return fallback;
  return Number(value);
}

/** The configured unattended grace period. */
export function retainedWorkspaceReleaseMs(source: {
  BYOC_RETAINED_DISK_IDLE_MS?: string;
}): number {
  return configuredMs(source.BYOC_RETAINED_DISK_IDLE_MS, DEFAULT_RETAINED_WORKSPACE_RELEASE_MS);
}

/** The configured interactive grace period. */
export function retainedWorkspaceInteractiveReleaseMs(source: {
  BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS?: string;
}): number {
  return configuredMs(
    source.BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS,
    DEFAULT_RETAINED_WORKSPACE_INTERACTIVE_RELEASE_MS
  );
}

/**
 * The grace a stopped workspace uses. The workspace's persisted interactive
 * mark selects the longer period: the stop path retires the routes that would
 * show an interactive session, so a live route cannot answer this.
 */
export function retainedWorkspaceGrace(
  source: {
    BYOC_RETAINED_DISK_IDLE_MS?: string;
    BYOC_RETAINED_INTERACTIVE_DISK_IDLE_MS?: string;
  },
  interactive: boolean
): { kind: RetainedWorkspaceGraceKind; ms: number } {
  return interactive
    ? { kind: 'interactive', ms: retainedWorkspaceInteractiveReleaseMs(source) }
    : { kind: 'unattended', ms: retainedWorkspaceReleaseMs(source) };
}

/**
 * The one-time notice on the first interactive resume after a confirmed
 * release. The period comes from the release record, so the copy names the
 * grace that actually applied.
 */
export function workspaceResetNotice(graceMs: number): string {
  const period = gracePeriodText(graceMs);
  return `Your workspace files were reset because the workspace was not used for ${period}. This session started on a fresh VM.`;
}

/** The configured period in the unit that represents it without overstating it. */
function gracePeriodText(graceMs: number): string {
  if (graceMs >= 86_400_000) {
    const days = Math.round(graceMs / 86_400_000);
    return `${days} ${days === 1 ? 'day' : 'days'}`;
  }
  if (graceMs >= 3_600_000) {
    const hours = Math.max(1, Math.round(graceMs / 3_600_000));
    return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  }
  if (graceMs >= 60_000) {
    const minutes = Math.max(1, Math.round(graceMs / 60_000));
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  }
  return 'less than a minute';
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
  | 'pending_restore';

export type RetainedWorkspaceReleaseInput = {
  allocationKind: AllocationKind;
  /** The stop ladder exhausted without a provider confirmation. */
  unconfirmedStop: boolean;
  workspace: { contract: string; desiredState: string; idleTimeoutMs: number | null } | null;
  routes: readonly Pick<RouteRecord, 'state'>[];
  disk: Pick<WorkspaceSnapshotAllocation, 'restore' | 'prepared' | 'recovery'> | undefined;
};

type RetainedWorkspaceReleaseGuardInput = Pick<
  RetainedWorkspaceReleaseInput,
  'allocationKind' | 'unconfirmedStop' | 'workspace'
>;

/**
 * The blockers decided before reading route state or the disk allocation. It
 * keeps the exact precedence prefix of the full release decision for callers
 * that can short-circuit those reads.
 */
export function retainedWorkspaceReleaseGuardBlocker(
  input: RetainedWorkspaceReleaseGuardInput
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
  return undefined;
}

export type RetainedWorkspaceReleasePostGuardInput = {
  /** Whether any route is preparing. Evaluated lazily so guards short-circuit it. */
  hasPreparingRoute: () => boolean;
  /** The persisted disk allocation. Evaluated lazily so guards short-circuit it. */
  readDisk: () => RetainedWorkspaceReleaseInput['disk'];
};

/**
 * The post-guard part of the release decision, shared by the pure policy and
 * the production reader so precedence and blockers cannot drift apart.
 */
export function retainedWorkspaceReleasePostGuardBlocker(
  input: RetainedWorkspaceReleasePostGuardInput
): RetainedWorkspaceReleaseBlocker | undefined {
  if (input.hasPreparingRoute()) return 'preparing_route';
  if (retainedRestorePending(input.readDisk())) return 'pending_restore';
  return undefined;
}

/**
 * The one owner of the release decision for a retained BYOC disk. A workspace
 * with no route at all is unattended: nothing can resume it without a new
 * prepare, and that prepare warms the workspace again. An interactive origin
 * does not block the release; it selects the longer grace period.
 */
export function retainedWorkspaceReleaseBlocker(
  input: RetainedWorkspaceReleaseInput
): RetainedWorkspaceReleaseBlocker | undefined {
  const guardBlocker = retainedWorkspaceReleaseGuardBlocker(input);
  if (guardBlocker !== undefined) return guardBlocker;
  return retainedWorkspaceReleasePostGuardBlocker({
    hasPreparingRoute: () => input.routes.some(route => route.state === 'preparing'),
    readDisk: () => input.disk,
  });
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
