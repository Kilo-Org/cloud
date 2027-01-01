import { withTimeout } from '@kilocode/worker-utils';
import type { CredentialContainmentRequirements } from '../../sandbox-control/credential-containment.js';
import {
  COMPACT_STOP_PREFIX,
  factoryProviderCallUnsettled,
  recordFactoryAllocationStop,
} from './factory-allocation-evidence.js';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import type { ProviderAdapter, RetainedWorkspaceTarget } from '../../sandbox-control/provider.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { SANDBOX_INTERACTION_POLICIES } from '../../shared/control-plane-permission.js';
import { CONTROL_PLANE_TIMERS } from '../../shared/control-plane-timers.js';
import type { ControlPlaneWrapperFrame } from '../../shared/control-plane-protocol.js';
import {
  SANDBOX_CONTROL_ATTACH_TIMEOUT_MS,
  worktreeDeletePayloadSchema,
  worktreeDeleteResultSchema,
  worktreePrepareDeletionResultSchema,
} from '../../shared/sandbox-control-protocol.js';
import type { AgentSandboxProvider } from '../../types.js';
import { getWorktreeWorkspacePath } from '../../workspace.js';
import { worktreeLocationProvider } from '../../sandbox-v1-catalog.js';
import { ALARM_FAILURE_BACKOFF_MS } from '../alarm-failure-backoff.js';
import { classifySandboxId } from '../../sandbox-id.js';
import type { AllocationState } from './allocation.js';
import { beginControlRequest, type ControlOwners } from './control-requests.js';
import { deleteNetworkSecretSnapshot } from './network-secret-snapshot.js';
import type { Platform } from './platform.js';
import {
  retainedRestorePending,
  retainedWorkspaceGrace,
  type RetainedWorkspaceReleaseBlocker,
} from './retained-workspace-release.js';
import {
  deleteRoutes,
  hasAnyRoute,
  hasPreparingRoute,
  listRoutes,
  type RouteRecord,
} from './routes.js';
import { abandonSandboxProcesses } from './sandbox-processes.js';
import {
  clearWorkspaceArtifactsForDeletion,
  type WorkspaceArtifactIndex,
} from './workspace-artifacts.js';
import { dropWorkspacePrepareGrants } from './workspace-prepare.js';
import { dropWorkspaceScmGrant } from './workspace-scm.js';
import { deleteWorkspaceSnapshot, readWorkspaceSnapshotAllocation } from './workspace-snapshot.js';
import {
  isSandboxV1Workspace,
  markWorkspaceDeleted,
  type WorkspaceSpecRecord,
  type WorkspaceTeardownSpec,
  readWorkspaceSpec,
  readWorkspaceSpecState,
  readWorkspaceTeardownSpec,
} from './workspace-spec.js';
import { FACTORY_EXPLICIT_STOP_PREFIX } from './workspace-stop.js';
import type { WorkspaceProcesses } from './workspace-processes.js';
import {
  beginWorktreeDeletion,
  controlPlaneWorktreeDeletionInputSchema,
  finishWorktreeDeletion,
  loadWorktreeDeletionJournal,
  persistWorktreeDeletionManifest,
  WorktreeDeletionIncompleteError,
  worktreeDeletionCompleted,
  worktreeDeletionIsReplay,
  worktreeOwnedRoutes,
  type ControlPlaneWorktreeDeletionInput,
  type WorktreeDeletionPlan,
} from './worktree-deletion.js';

const RETAINED_WORKSPACE_LIFECYCLE_KEY = 'retained_workspace_lifecycle';
/** Legacy split records, still readable until the next state write migrates them. */
const RETAINED_WORKSPACE_DELETION_KEY = 'retained_workspace_deletion';
const RETAINED_WORKSPACE_RELEASE_KEY = 'retained_workspace_release';
const WORKSPACE_INTERACTIVE_KEY = 'workspace_interactive';
const WORKSPACE_RESET_KEY = 'workspace_reset';
const WORKSPACE_DELETION_RETRY_AT_KEY = 'workspace_deletion_retry_at';
const WORKSPACE_STOP_PRUNE_BATCH_SIZE = 128;
const WORKSPACE_STOP_PRUNE_PREFIXES = [FACTORY_EXPLICIT_STOP_PREFIX, COMPACT_STOP_PREFIX];
/** Bounds re-reads of the retained disk while an allocation change settles. */
const WORKTREE_DELETION_TARGET_READ_LIMIT = 5;
/** Bounded retry of an unattended release: 15 s, doubling to 5 minutes. */
const RETAINED_WORKSPACE_RELEASE_RETRY_BASE_MS = 15_000;
const RETAINED_WORKSPACE_RELEASE_RETRY_MAX_MS = 5 * 60_000;
/** Bounded retry of an immediate retained-disk deletion. */
const RETAINED_WORKSPACE_DELETION_RETRY_MS = 15_000;
/** Bounded retry when scheduling retained-disk teardown could not read the provider target. */
const RETAINED_WORKSPACE_SCHEDULE_RETRY_BASE_MS = 15_000;
const RETAINED_WORKSPACE_SCHEDULE_RETRY_MAX_MS = 5 * 60_000;
const RETAINED_WORKSPACE_RELEASE_SCHEDULE_RETRY_KEY = 'retained_workspace_release_schedule_retry';
const RETAINED_WORKSPACE_DELETION_SCHEDULE_RETRY_KEY = 'retained_workspace_deletion_schedule_retry';
/** A durable retry deadline for a retained-disk teardown that could not be scheduled. */
const retainedWorkspaceScheduleRetrySchema = z.object({
  retryAt: z.number(),
  attempts: z.number().int().positive(),
});
type RetainedWorkspaceScheduleRetry = z.infer<typeof retainedWorkspaceScheduleRetrySchema>;
function retainedWorkspaceScheduleRetryDelay(attempts: number): number {
  return Math.min(
    RETAINED_WORKSPACE_SCHEDULE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    RETAINED_WORKSPACE_SCHEDULE_RETRY_MAX_MS
  );
}
function retainedWorkspaceReleaseRetryDelay(attempts: number): number {
  return Math.min(
    RETAINED_WORKSPACE_RELEASE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    RETAINED_WORKSPACE_RELEASE_RETRY_MAX_MS
  );
}
/** The immediate deletion phase of the retained-disk lifecycle. */
const retainedWorkspaceDeletionSchema = z.object({
  generation: z.string(),
  allocationId: z.string().nullable(),
  retryAt: z.number(),
});
/**
 * The unattended release phase. The grace period never blocks a create: a
 * resume before expiry cancels this phase and reuses the retained disk.
 * `allocationId` is the provider's allocation that used the disk, so a newer
 * allocation with the same generation keeps it.
 */
const retainedWorkspaceReleaseSchema = z.object({
  generation: z.string(),
  allocationId: z.string(),
  scheduledAt: z.number(),
  dueAt: z.number(),
  /** The next attempt instant: `dueAt` until the first attempt starts. */
  retryAt: z.number(),
  /** Set once a destroy attempt starts; the release is no longer cancellable. */
  startedAt: z.number().optional(),
  /** Attempts made, which bound the retry backoff. */
  attempts: z.number().optional(),
  /**
   * The grace that selected this deadline. Optional: a record written before
   * the kind existed reads as unattended.
   */
  graceKind: z.enum(SANDBOX_INTERACTION_POLICIES).optional(),
  /**
   * The grace in milliseconds when this release was scheduled. Optional: an
   * older record derives it from `dueAt - scheduledAt`.
   */
  graceMs: z.number().int().nonnegative().optional(),
});
/**
 * A confirmed release of an interactive workspace's disk, kept until the first
 * interactive resume reports it. The grace period is stored so the notice names
 * the period that applied, not a compile-time default.
 */
const workspaceResetSchema = z.object({ graceMs: z.number().int().nonnegative() });
type WorkspaceResetMarker = z.infer<typeof workspaceResetSchema>;
type RetainedWorkspaceDeletion = z.infer<typeof retainedWorkspaceDeletionSchema>;
type RetainedWorkspaceRelease = z.infer<typeof retainedWorkspaceReleaseSchema>;
/**
 * The one retained-disk lifecycle record: a scheduled release or an immediate
 * deletion, never both.
 */
const retainedWorkspaceLifecycleSchema = z.discriminatedUnion('phase', [
  retainedWorkspaceReleaseSchema.extend({ phase: z.literal('release') }),
  retainedWorkspaceDeletionSchema.extend({ phase: z.literal('deletion') }),
]);
export type RetainedWorkspaceLifecycle = z.infer<typeof retainedWorkspaceLifecycleSchema>;

type LifecycleEntry = {
  lifecycle: RetainedWorkspaceLifecycle | undefined;
  canonicalPresent: boolean;
};

/** The bounded single-slot lifecycle cache lifetime. */
const LIFECYCLE_CACHE_TTL_MS = 1_000;

/**
 * Compares cached raw KV snapshots field-by-field without allocating copies or
 * serializing, so direct KV writes and rolled-back transactions are observed.
 */
function samePlainValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArray = Array.isArray(a);
  if (aArray !== Array.isArray(b)) return false;
  if (aArray) {
    const left = a as readonly unknown[];
    const right = b as readonly unknown[];
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!samePlainValue(left[index], right[index])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let leftCount = 0;
  for (const key in left) {
    if (!Object.prototype.hasOwnProperty.call(left, key)) continue;
    leftCount += 1;
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!samePlainValue(left[key], right[key])) return false;
  }
  let rightCount = 0;
  for (const key in right) {
    if (Object.prototype.hasOwnProperty.call(right, key)) rightCount += 1;
  }
  return leftCount === rightCount;
}

/**
 * Reads the canonical lifecycle record, falling back to the legacy split
 * records when it is absent. An in-flight release owns the provider teardown,
 * so it wins over a legacy deletion; otherwise immediate deletion wins over an
 * unstarted release.
 */
function parseRetainedWorkspaceLifecycle(
  releaseRaw: unknown,
  deletionRaw: unknown
): RetainedWorkspaceLifecycle | undefined {
  const release = retainedWorkspaceReleaseSchema.optional().parse(releaseRaw);
  const deletion = retainedWorkspaceDeletionSchema.optional().parse(deletionRaw);
  if (release?.startedAt !== undefined) return { ...release, phase: 'release' };
  if (deletion !== undefined) return { ...deletion, phase: 'deletion' };
  return release === undefined ? undefined : { ...release, phase: 'release' };
}

/**
 * True when the stored record is still the same release attempt this pass read.
 * `generation` and `allocationId` alone identify the disk, not the release: a
 * wake can cancel one release and schedule a replacement for the same disk.
 */
function isSameRetainedWorkspaceRelease(
  current: RetainedWorkspaceRelease | undefined,
  expected: RetainedWorkspaceRelease
): current is RetainedWorkspaceRelease {
  return (
    current !== undefined &&
    current.generation === expected.generation &&
    current.allocationId === expected.allocationId &&
    current.scheduledAt === expected.scheduledAt &&
    current.dueAt === expected.dueAt &&
    current.retryAt === expected.retryAt &&
    current.attempts === expected.attempts
  );
}

/**
 * True when the stored record is still the same deletion attempt this pass read.
 * The retry deadline is part of the identity: claiming an attempt moves it
 * forward, so a concurrent pass that read the due record loses.
 */
function isSameRetainedWorkspaceDeletion(
  current: RetainedWorkspaceDeletion | undefined,
  expected: RetainedWorkspaceDeletion
): current is RetainedWorkspaceDeletion {
  return (
    current !== undefined &&
    current.generation === expected.generation &&
    current.allocationId === expected.allocationId &&
    current.retryAt === expected.retryAt
  );
}

/**
 * True when a persisted schedule-retry marker still belongs to the attempt
 * that claimed its lease.
 */
function isSameWorkspaceScheduleRetry(
  current: RetainedWorkspaceScheduleRetry | undefined,
  retryAt: number
): current is RetainedWorkspaceScheduleRetry {
  return current !== undefined && current.retryAt === retryAt;
}

type WorktreeDeletionResult = { deleted: true; sessionIds: string[] };

/**
 * The workspace teardown: the deletions in flight (one per worktree), when a deletion that has
 * not finished is retried, and the retained provider disk that is still to be destroyed.
 */
export function createWorkspaceTeardownState(kv: DurableObjectStorage['kv']) {
  const flights = new Map<string, Promise<WorktreeDeletionResult>>();
  const nextRetryAt = (): number => Date.now() + ALARM_FAILURE_BACKOFF_MS;
  let lifecycleCache:
    | {
        rawCanonical: unknown;
        rawRelease: unknown;
        rawDeletion: unknown;
        entry: LifecycleEntry;
        expiresAt: number;
      }
    | undefined;
  const cacheLifecycle = (
    entry: LifecycleEntry,
    rawCanonical: unknown,
    rawRelease: unknown,
    rawDeletion: unknown
  ): void => {
    lifecycleCache = {
      rawCanonical,
      rawRelease,
      rawDeletion,
      entry,
      expiresAt: Date.now() + LIFECYCLE_CACHE_TTL_MS,
    };
  };
  const readLifecycleEntry = (): LifecycleEntry => {
    const now = Date.now();
    const canonical = kv.get(RETAINED_WORKSPACE_LIFECYCLE_KEY);
    if (canonical !== undefined) {
      if (
        lifecycleCache !== undefined &&
        now < lifecycleCache.expiresAt &&
        lifecycleCache.entry.canonicalPresent &&
        samePlainValue(canonical, lifecycleCache.rawCanonical)
      )
        return lifecycleCache.entry;
      const entry: LifecycleEntry = {
        lifecycle: retainedWorkspaceLifecycleSchema.parse(canonical),
        canonicalPresent: true,
      };
      cacheLifecycle(entry, canonical, undefined, undefined);
      return entry;
    }
    const releaseRaw = kv.get(RETAINED_WORKSPACE_RELEASE_KEY);
    const deletionRaw = kv.get(RETAINED_WORKSPACE_DELETION_KEY);
    if (
      lifecycleCache !== undefined &&
      now < lifecycleCache.expiresAt &&
      !lifecycleCache.entry.canonicalPresent &&
      samePlainValue(releaseRaw, lifecycleCache.rawRelease) &&
      samePlainValue(deletionRaw, lifecycleCache.rawDeletion)
    )
      return lifecycleCache.entry;
    const entry: LifecycleEntry = {
      lifecycle: parseRetainedWorkspaceLifecycle(releaseRaw, deletionRaw),
      canonicalPresent: false,
    };
    cacheLifecycle(entry, undefined, releaseRaw, deletionRaw);
    return entry;
  };
  const clearReleaseScheduleRetry = (): void => {
    kv.delete(RETAINED_WORKSPACE_RELEASE_SCHEDULE_RETRY_KEY);
  };
  const writeLifecycle = (lifecycle: RetainedWorkspaceLifecycle): void => {
    kv.put(RETAINED_WORKSPACE_LIFECYCLE_KEY, lifecycle);
    kv.delete(RETAINED_WORKSPACE_DELETION_KEY);
    kv.delete(RETAINED_WORKSPACE_RELEASE_KEY);
    // The deletion schedule retry is cleared only once its cleanup completes
    // its stop dispatch and artifact cleanup; recording the deletion or
    // advancing its retry deadline must not lose a pending cleanup.
    clearReleaseScheduleRetry();
    cacheLifecycle({ lifecycle, canonicalPresent: true }, lifecycle, undefined, undefined);
  };
  const clearLifecycle = (): void => {
    kv.delete(RETAINED_WORKSPACE_LIFECYCLE_KEY);
    kv.delete(RETAINED_WORKSPACE_DELETION_KEY);
    kv.delete(RETAINED_WORKSPACE_RELEASE_KEY);
    clearReleaseScheduleRetry();
    cacheLifecycle(
      { lifecycle: undefined, canonicalPresent: false },
      undefined,
      undefined,
      undefined
    );
  };
  const readRelease = (): RetainedWorkspaceRelease | undefined => {
    const lifecycle = readLifecycleEntry().lifecycle;
    if (lifecycle?.phase !== 'release') return undefined;
    const { phase: _phase, ...release } = lifecycle;
    return release;
  };
  return {
    /**
     * Returns the deletion for `worktreeId` in flight or starts `run`. The flight ends when `run`
     * calls `settle`, which it does before it rearms the alarm. Different worktrees have
     * separate routes and journals, so only the same worktree joins a flight.
     */
    join(
      worktreeId: string,
      run: (settle: () => void) => Promise<WorktreeDeletionResult>
    ): Promise<WorktreeDeletionResult> {
      const inFlight = flights.get(worktreeId);
      if (inFlight !== undefined) return inFlight;
      const started = run(() => {
        flights.delete(worktreeId);
      });
      flights.set(worktreeId, started);
      return started;
    },
    /** When an unfinished deletion is retried; unset before one starts and once it completes. */
    retryAt: (): number | undefined => kv.get<number>(WORKSPACE_DELETION_RETRY_AT_KEY),
    /** When a deletion that has not finished by now is retried: one backoff out. */
    nextRetryAt,
    /** Retries the deletion at `at` unless it completes first. */
    scheduleRetry(at: number): void {
      kv.put(WORKSPACE_DELETION_RETRY_AT_KEY, at);
    },
    clearRetry(): void {
      kv.delete(WORKSPACE_DELETION_RETRY_AT_KEY);
    },
    /**
     * Moves a due retry one backoff out. The alarm calls this before it rearms and only then starts
     * the deletion, so a due instant would fire again at once.
     */
    postponeDueRetry(): void {
      const retryAt = kv.get<number>(WORKSPACE_DELETION_RETRY_AT_KEY);
      if (retryAt !== undefined && retryAt <= Date.now())
        kv.put(WORKSPACE_DELETION_RETRY_AT_KEY, nextRetryAt());
    },
    /** The active lifecycle record, if any. */
    lifecycle(): RetainedWorkspaceLifecycle | undefined {
      return readLifecycleEntry().lifecycle;
    },
    /** The retained disk still to destroy, from the active deletion phase. */
    retained(): RetainedWorkspaceDeletion | undefined {
      const lifecycle = readLifecycleEntry().lifecycle;
      if (lifecycle?.phase !== 'deletion') return undefined;
      const { phase: _phase, ...deletion } = lifecycle;
      return deletion;
    },
    retain(deletion: RetainedWorkspaceDeletion): void {
      const entry = readLifecycleEntry();
      const lifecycle = entry.lifecycle;
      // A started release already owns the provider teardown. Keep it instead
      // of replacing it with a second destroy path; migrate a legacy record so
      // the next state write leaves one canonical key.
      if (lifecycle?.phase === 'release' && lifecycle.startedAt !== undefined) {
        if (!entry.canonicalPresent) writeLifecycle(lifecycle);
        return;
      }
      // Immediate deletion replaces an unstarted release atomically.
      writeLifecycle({ ...deletion, phase: 'deletion' });
    },
    forgetRetained(): void {
      // Never clear a release phase that took ownership.
      if (readLifecycleEntry().lifecycle?.phase !== 'deletion') return;
      clearLifecycle();
    },
    /** The unattended release of a retained disk, from the active release phase. */
    release: readRelease,
    /**
     * True once a release attempt has started. The provider teardown owns the disk, so a create
     * must not reuse it and a wake reports the retryable pending state.
     */
    releaseStarted(): boolean {
      const lifecycle = readLifecycleEntry().lifecycle;
      return lifecycle?.phase === 'release' && lifecycle.startedAt !== undefined;
    },
    putRelease(release: RetainedWorkspaceRelease): void {
      writeLifecycle({ ...release, phase: 'release' });
    },
    forgetRelease(): void {
      // Never clear a deletion phase that replaced a canceled release.
      if (readLifecycleEntry().lifecycle?.phase !== 'release') return;
      clearLifecycle();
    },
    /** The durable retry marker for an unattended release that could not read its target. */
    releaseScheduleRetry: (): RetainedWorkspaceScheduleRetry | undefined =>
      retainedWorkspaceScheduleRetrySchema
        .optional()
        .parse(kv.get(RETAINED_WORKSPACE_RELEASE_SCHEDULE_RETRY_KEY)),
    putReleaseScheduleRetry(retry: RetainedWorkspaceScheduleRetry): void {
      kv.put(RETAINED_WORKSPACE_RELEASE_SCHEDULE_RETRY_KEY, retry);
    },
    forgetReleaseScheduleRetry(): void {
      kv.delete(RETAINED_WORKSPACE_RELEASE_SCHEDULE_RETRY_KEY);
    },
    /** The durable retry marker for an immediate deletion that could not read its target. */
    deletionScheduleRetry: (): RetainedWorkspaceScheduleRetry | undefined =>
      retainedWorkspaceScheduleRetrySchema
        .optional()
        .parse(kv.get(RETAINED_WORKSPACE_DELETION_SCHEDULE_RETRY_KEY)),
    putDeletionScheduleRetry(retry: RetainedWorkspaceScheduleRetry): void {
      kv.put(RETAINED_WORKSPACE_DELETION_SCHEDULE_RETRY_KEY, retry);
    },
    forgetDeletionScheduleRetry(): void {
      kv.delete(RETAINED_WORKSPACE_DELETION_SCHEDULE_RETRY_KEY);
    },
    /**
     * True once an interactive route attached to this workspace. It survives
     * the stop that retires that route, and the workspace deletion clears it.
     */
    interactive(): boolean {
      return kv.get<boolean>(WORKSPACE_INTERACTIVE_KEY) === true;
    },
    markInteractive(): void {
      kv.put(WORKSPACE_INTERACTIVE_KEY, true);
    },
    forgetInteractive(): void {
      kv.delete(WORKSPACE_INTERACTIVE_KEY);
    },
    /** The one-time reset notice for the first interactive resume after a release. */
    resetMarker: (): WorkspaceResetMarker | undefined =>
      workspaceResetSchema.optional().parse(kv.get(WORKSPACE_RESET_KEY)),
    writeResetMarker(marker: WorkspaceResetMarker): void {
      kv.put(WORKSPACE_RESET_KEY, marker);
    },
    forgetResetMarker(): void {
      kv.delete(WORKSPACE_RESET_KEY);
    },
  };
}

export type WorkspaceTeardownState = ReturnType<typeof createWorkspaceTeardownState>;

type TeardownDatabase = ReturnType<typeof drizzle>;

/**
 * The owners a workspace teardown asks, besides those its worktree deletion requests ask. Each
 * answer is read when it is used.
 */
export type TeardownOwners = ControlOwners & {
  teardown: WorkspaceTeardownState;
  allocation: { read(): Promise<AllocationState> };
  wrapper: { bound(state: AllocationState): WebSocket | null };
  provider: {
    adapter(): ProviderAdapter;
    kind(): AgentSandboxProvider;
    allocationName?(): string;
    containment?(): CredentialContainmentRequirements;
    /** A bounded provider stop that resolves true once the provider confirms it. */
    stopConfirmed(providerRef: string | null, allocationId: string | null): Promise<boolean>;
  };
  /** Fences the workspace disk snapshot: the disk is about to go. */
  snapshots: { fence(reason?: string): void };
  sessions: {
    /** Admits `userId` as the sandbox owner; throws for anyone else. */
    claimOwner(userId: string): Promise<void>;
    /** Drops the notifications still queued for a session. */
    retire(sessionId: string): void;
  };
  /** Sends the status snapshot to every status socket that may receive it. */
  status: { broadcast(state: AllocationState): void };
  artifacts: WorkspaceArtifactIndex;
  /** Drops the cached worktree changes of a deleted worktree. */
  worktreeChanges: { purge(worktreeId: string): void };
  /** Settles in-flight `exec` waiters after a committed teardown abandons live processes. */
  processes: Pick<WorkspaceProcesses, 'settleProcesses'>;
};

/**
 * Writes the durable deletion intent for an adopted workspace: arms its retry alarm, records the
 * tombstone and retry deadline atomically, abandons live processes, revokes the workspace prepare,
 * network-secret and SCM grants, cancels any scheduled retained-disk release, and clears the
 * interactive/reset markers. Callers must have admitted the owner and proved the workspace binding.
 */
async function tombstoneWorkspace(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  workspace: Pick<WorkspaceSpecRecord, 'workspaceId'>
): Promise<boolean> {
  if (readWorkspaceSpecState(db)?.desiredState === 'deleted') return false;
  // The tombstone is also the durable cleanup intent, and its retry is an alarm deadline. The
  // alarm is armed for that retry before the tombstone is written: once it is, a deletion that
  // fails or is evicted anywhere after it, even before its provider journal, is retried.
  const retryAt = owners.teardown.nextRetryAt();
  await platform.armBy(retryAt);
  let abandoned: string[] = [];
  storage.transactionSync(() => {
    owners.teardown.scheduleRetry(retryAt);
    markWorkspaceDeleted(db);
    abandoned = abandonSandboxProcesses(db);
    dropWorkspacePrepareGrants(db, workspace.workspaceId);
    dropWorkspaceScmGrant(platform, db, 'workspace_deleted');
  });
  // Only after the tombstone transaction committed may in-flight `exec` waiters settle.
  owners.processes.settleProcesses(abandoned);
  // The deletion owns the disk now, so a scheduled release stops tracking it.
  await cancelRetainedWorkspaceRelease(platform, owners, 'workspace_deleted');
  owners.teardown.forgetInteractive();
  owners.teardown.forgetResetMarker();
  owners.snapshots.fence('workspace_deleted');
  logControlDiagnostic('sandbox_v1_workspace_delete_started', {
    sandboxId: platform.sandboxId,
    workspaceId: workspace.workspaceId,
  });
  await platform.reschedule();
  return true;
}

/**
 * Deletes the workspace through the durable deletion journal. It admits `kiloUserId` as the
 * sandbox owner before the tombstone, which fences later wake and prepare; the deletion then proves
 * the stored workspace binding before any snapshot, secret or compute cleanup. Reports whether the
 * runtime cleanup already completed.
 */
export async function deleteWorkspace(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  input: { workspaceId: string; kiloUserId: string }
): Promise<{ deleted: true; cleanup: 'complete' | 'pending' }> {
  const workspace = readWorkspaceSpec(db);
  if (workspace === null) throw new Error('The sandbox has no workspace record');
  if (workspace.workspaceId !== input.workspaceId)
    throw new Error('The stored workspace does not match the deleted workspace');
  // Authorize before any tombstone or grant change: a wrong owner must not
  // disable the workspace on its way to a rejected request.
  await owners.sessions.claimOwner(input.kiloUserId);
  await platform.enqueue(async () => {
    await tombstoneWorkspace(platform, storage, db, owners, workspace);
  });
  return {
    deleted: true,
    cleanup: await finishWorkspaceDeletion(platform, storage, db, owners, workspace),
  };
}

async function workspaceDeletionPending(
  storage: DurableObjectStorage,
  workspace: Pick<WorkspaceSpecRecord, 'desiredState' | 'workspaceId'> | null
): Promise<boolean> {
  if (workspace?.desiredState !== 'deleted') return false;
  const journal = await loadWorktreeDeletionJournal(storage, workspace.workspaceId);
  return !worktreeDeletionCompleted(journal, { exclusive: true });
}

export function pruneDeletedWorkspaceStopRecords(
  storage: DurableObjectStorage,
  db: TeardownDatabase
): void {
  if (readWorkspaceSpecState(db)?.desiredState !== 'deleted') return;
  const workspace = readWorkspaceTeardownSpec(db);
  if (!workspace?.requiresExactStop) return;
  storage.transactionSync(() => {
    let remaining = WORKSPACE_STOP_PRUNE_BATCH_SIZE;
    for (const prefix of WORKSPACE_STOP_PRUNE_PREFIXES) {
      const entries = [...storage.kv.list({ prefix, limit: remaining })];
      for (const [key] of entries) storage.kv.delete(key);
      remaining -= entries.length;
      if (remaining === 0) break;
    }
  });
}

/** When the alarm retries workspace deletion or prunes its fenced stop records. */
export async function workspaceDeletionRetryAt(
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners
): Promise<number | null> {
  if (readWorkspaceSpecState(db)?.desiredState !== 'deleted') return null;
  const workspace = readWorkspaceTeardownSpec(db);
  if (workspace === null) return null;
  const hasStopRecords =
    workspace.requiresExactStop &&
    WORKSPACE_STOP_PRUNE_PREFIXES.some(prefix => {
      const [record] = storage.kv.list({ prefix, limit: 1 });
      return record !== undefined;
    });
  return hasStopRecords || (await workspaceDeletionPending(storage, workspace))
    ? (owners.teardown.retryAt() ?? owners.teardown.nextRetryAt())
    : null;
}

async function finishWorkspaceDeletion(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  workspace: WorkspaceSpecRecord
): Promise<'complete' | 'pending'> {
  try {
    const parsed = controlPlaneWorktreeDeletionInputSchema.parse({
      worktreeId: workspace.workspaceId,
      kiloUserId: workspace.spec.owner.userId,
      ...(workspace.spec.owner.orgId === null
        ? {}
        : { organizationId: workspace.spec.owner.orgId }),
      location: { sandboxId: platform.sandboxId, provider: deletionLocation(owners) },
      sessionIds: [],
    });
    await owners.sessions.claimOwner(parsed.kiloUserId);
    await owners.teardown.join(parsed.worktreeId, settle =>
      deleteWorktreeInternal(platform, storage, db, owners, parsed).finally(settle)
    );
    owners.teardown.clearRetry();
    return 'complete';
  } catch (error) {
    logControlDiagnostic(
      'sandbox_v1_workspace_delete_pending',
      {
        sandboxId: platform.sandboxId,
        workspaceId: workspace.workspaceId,
        reason: error instanceof Error ? error.name : 'unknown',
      },
      'warn'
    );
    return 'pending';
  } finally {
    await platform.enqueue(async () => platform.reschedule());
  }
}

/** The provider name the durable deletion journal records for this sandbox. */
function deletionLocation(
  owners: TeardownOwners
): 'cloudflare' | 'cloudflare-containers' | 'vercel' | 'aws' {
  return worktreeLocationProvider(owners.provider.kind());
}

/**
 * Deletes a worktree for the Worker's worktree deletion and for a workspace deletion (spec §6
 * "Billing, credentials and deletion"). Port of the legacy DO cleanup: when the provider stop or
 * the shared runtime is confirmed, the worktree's routes are removed; otherwise it throws
 * `WorktreeDeletionIncompleteError`, an incomplete, retryable result. Exclusivity is V2-native:
 * the sandbox is destroyed only when the deleted worktree owns the last route.
 *
 * The bounded provider call runs between two serial-queue phases, so a slow
 * provider cannot stall a sibling's hello/events/status (like worktreeCapture).
 */
export async function deleteWorktree(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  input: ControlPlaneWorktreeDeletionInput
): Promise<WorktreeDeletionResult> {
  // Validate before joining a flight: the worktree id keys it, and a refused
  // request must not share another deletion's result.
  const parsed = controlPlaneWorktreeDeletionInputSchema.parse(input);
  if (parsed.location.sandboxId !== platform.sandboxId) {
    throw new Error('Worktree deletion location does not match this sandbox');
  }
  await owners.sessions.claimOwner(parsed.kiloUserId);
  return owners.teardown.join(parsed.worktreeId, settle =>
    deleteWorktreeInternal(platform, storage, db, owners, parsed).finally(settle)
  );
}

async function deleteWorktreeInternal(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  parsed: ControlPlaneWorktreeDeletionInput
): Promise<WorktreeDeletionResult> {
  // The checkout directory comes from the request, not the routes, so a
  // connected shared sandbox with no route for this worktree still cleans up
  // (legacy `getWorktreeWorkspacePath` parity).
  const directory = getWorktreeWorkspacePath(
    parsed.organizationId ?? null,
    parsed.kiloUserId,
    parsed.worktreeId
  );

  const proveWorkspaceBinding = (workspace: WorkspaceTeardownSpec | null) => {
    if (workspace !== null && workspace.workspaceId !== parsed.worktreeId) {
      logControlDiagnostic(
        'worktree_deletion_refused',
        {
          sandboxId: platform.sandboxId,
          workspaceId: parsed.worktreeId,
          storedWorkspaceId: workspace.workspaceId,
          reason: 'workspace_binding_mismatch',
        },
        'warn'
      );
      throw new Error('Sandbox workspace binding does not match the deleted worktree');
    }
  };
  const allocationIdentity = (state: AllocationState) => ({
    kind: state.kind,
    allocationId: state.allocationId,
  });
  const deletedWorkspace = (
    workspace: WorkspaceTeardownSpec | null
  ): WorkspaceTeardownSpec | null =>
    workspace === null ? null : { ...workspace, desiredState: 'deleted' };
  const targetAndRetained = (
    workspace: WorkspaceTeardownSpec | null,
    routes: Awaited<ReturnType<typeof listRoutes>>
  ) => {
    const target =
      workspace?.desiredState === 'deleted' && isSandboxV1Workspace(workspace)
        ? routes
        : worktreeOwnedRoutes(routes, parsed);
    const exclusive =
      routes.length === target.length &&
      (workspace === null || workspace.workspaceId === parsed.worktreeId);
    const retainedWorkspace = exclusive ? owners.provider.adapter().retainedWorkspace : undefined;
    return { target, exclusive, retainedWorkspace };
  };
  const fenceCreatingLaunch = async (state: AllocationState): Promise<AllocationState> => {
    if (state.kind !== 'creating') return state;
    return platform.dispatch({
      type: 'stop-requested',
      at: Date.now(),
      reason: 'sandbox_stopped',
    });
  };
  const revokePreparingRoutes = async (target: readonly RouteRecord[]): Promise<void> => {
    const preparingSessionIds = target
      .filter(route => route.state === 'preparing')
      .map(route => route.sessionId);
    if (preparingSessionIds.length > 0)
      await revokeWorktreeRoutes(storage, db, owners, preparingSessionIds);
  };

  const planDeletion = async (
    workspace: WorkspaceTeardownSpec | null,
    routes: Awaited<ReturnType<typeof listRoutes>>,
    retainedGeneration?: string | null,
    allocation?: AllocationState
  ) => {
    const { target, exclusive, retainedWorkspace } = targetAndRetained(
      deletedWorkspace(workspace),
      routes
    );
    const state = allocation ?? (await owners.allocation.read());
    const plan = await beginWorktreeDeletion({
      request: parsed,
      exclusive,
      storage,
      allocation: state,
      hasConnection: owners.wrapper.bound(state) !== null,
      ...(retainedWorkspace ? { retainedGeneration: retainedGeneration ?? null } : {}),
    });
    // A create still waiting on preflight may reserve a generation after we
    // read its identity. Fence launch while we still own the allocation queue.
    if (retainedWorkspace && state.kind === 'creating' && plan.action !== 'replay') {
      await fenceCreatingLaunch(state);
    }
    if (plan.action === 'replay' && plan.exclusive) {
      // Replay still clears the exclusive workspace artifacts and any adopted
      // workspace retry, but inside this planning pass rather than a second
      // serial-queue round-trip.
      await clearWorkspaceArtifactsForDeletion(platform, storage, db, owners);
      if (workspace !== null) owners.teardown.clearRetry();
    }
    await platform.reschedule();
    return {
      plan,
      targetSessionIds: target.map(route => route.sessionId),
      adoptedWorkspace: workspace !== null,
    };
  };

  // Phase 1a (serial queue): owner admission, binding proof, snapshot/secret
  // fencing, creating-allocation launch fencing, and the retained-generation
  // decision. The provider target read never runs on the queue.
  const phase1 = await platform.enqueue(async () => {
    // Prove the stored binding before any snapshot, secret or compute
    // cleanup. `routes.length === 0` alone cannot show which workspace a
    // zero-chat sandbox serves.
    const workspace = readWorkspaceTeardownSpec(db);
    proveWorkspaceBinding(workspace);
    const routes = await listRoutes(db);
    if (deleteWorkspaceSnapshot(db, parsed.worktreeId, 'workspace_deleted'))
      owners.status.broadcast(await owners.allocation.read());
    deleteNetworkSecretSnapshot(db, parsed.worktreeId);
    if (workspace === null || !isSandboxV1Workspace(workspace)) {
      owners.snapshots.fence('workspace_deleted');
    } else {
      const tombstoned = await tombstoneWorkspace(platform, storage, db, owners, workspace);
      if (!tombstoned) owners.snapshots.fence('workspace_deleted');
    }
    const { target, exclusive, retainedWorkspace } = targetAndRetained(
      deletedWorkspace(workspace),
      routes
    );
    const previous = retainedWorkspace
      ? await loadWorktreeDeletionJournal(storage, parsed.worktreeId)
      : undefined;
    if (
      retainedWorkspace &&
      previous?.retainedGeneration === undefined &&
      !worktreeDeletionIsReplay(previous, parsed.sessionIds, exclusive)
    ) {
      // A preparing route for the deleted worktree would recreate an
      // allocation as soon as this stop confirms. Revoke it before fencing so
      // the stop/create cycle cannot continue while the provider read runs.
      await revokePreparingRoutes(target);
      // Fence an in-flight create before releasing the queue so it cannot
      // launch from a reserved generation while the provider read runs.
      const fenced = await fenceCreatingLaunch(await owners.allocation.read());
      return { kind: 'read-target' as const, allocation: allocationIdentity(fenced) };
    }
    // A pinned generation from an earlier attempt is passed through so a
    // retry never re-reads the target or drops the journal's generation.
    const planned = await planDeletion(workspace, routes, previous?.retainedGeneration);
    return { kind: 'planned' as const, ...planned };
  });

  let handoff: {
    plan: WorktreeDeletionPlan;
    targetSessionIds: string[];
    adoptedWorkspace: boolean;
  };
  let phase = phase1;
  let targetReads = 0;
  for (;;) {
    if (phase.kind === 'planned') {
      handoff = phase;
      break;
    }
    if (targetReads >= WORKTREE_DELETION_TARGET_READ_LIMIT) {
      throw new WorktreeDeletionIncompleteError(
        'Worktree allocation kept changing while reading the retained disk'
      );
    }
    targetReads += 1;
    // Phase 1b (off-queue): read the retained disk generation without holding
    // the serial queue, so a sibling lifecycle task still makes progress. The
    // read is bounded so a hung provider settles the flight as incomplete and
    // a retry can run instead of pinning this worktree deletion forever.
    let retainedGeneration: string | null = null;
    const retainedWorkspace = owners.provider.adapter().retainedWorkspace;
    if (retainedWorkspace !== undefined) {
      let timedOut = false;
      try {
        retainedGeneration =
          (
            await withTimeout(
              retainedWorkspace.target(),
              platform.timers().providerStopAttemptMs,
              'Retained workspace target read timed out',
              () => {
                timedOut = true;
              }
            )
          )?.generation ?? null;
      } catch (error) {
        if (timedOut)
          throw new WorktreeDeletionIncompleteError(
            'Retained workspace target read is unconfirmed'
          );
        throw error;
      }
    }
    const expected = phase.allocation;
    phase = await platform.enqueue(async () => {
      // Re-read binding, routes and allocation state: a create may have
      // changed them or reserved a generation while the provider read ran.
      const workspace = readWorkspaceTeardownSpec(db);
      proveWorkspaceBinding(workspace);
      const routes = await listRoutes(db);
      const { target, retainedWorkspace } = targetAndRetained(deletedWorkspace(workspace), routes);
      if (retainedWorkspace) {
        const previous = await loadWorktreeDeletionJournal(storage, parsed.worktreeId);
        if (previous?.retainedGeneration !== undefined) {
          const planned = await planDeletion(workspace, routes, previous.retainedGeneration);
          return { kind: 'planned' as const, ...planned };
        }
        const state = await owners.allocation.read();
        if (state.kind !== expected.kind || state.allocationId !== expected.allocationId) {
          // The allocation changed while off-queue: the generation we read may
          // be stale. Revoke any preparing route that would recreate it again,
          // fence a new create, and re-read the target.
          await revokePreparingRoutes(target);
          const fenced = await fenceCreatingLaunch(state);
          return { kind: 'read-target' as const, allocation: allocationIdentity(fenced) };
        }
        const planned = await planDeletion(workspace, routes, retainedGeneration, state);
        return { kind: 'planned' as const, ...planned };
      }
      const planned = await planDeletion(workspace, routes);
      return { kind: 'planned' as const, ...planned };
    });
  }

  if (handoff.plan.action === 'replay') {
    return { deleted: true, sessionIds: handoff.plan.journal.sessionIds };
  }

  const applyConfirmedDeletion = (
    confirmation:
      | { kind: 'shared'; cleanup: { ok: true; sessionIds: string[] } | { ok: false } }
      | { kind: 'provider'; confirmed: boolean }
  ): Promise<WorktreeDeletionResult> =>
    // Phase 3 (serial queue): apply the confirmed result.
    platform.enqueue(async () => {
      const factory = readWorkspaceTeardownSpec(db)?.hasFactoryGrant === true;
      let confirmedSessionIds: string[] | undefined;
      if (confirmation.kind === 'shared') {
        if (!confirmation.cleanup.ok) {
          throw new WorktreeDeletionIncompleteError('Shared worktree cleanup is not confirmed');
        }
        confirmedSessionIds = confirmation.cleanup.sessionIds;
      } else if (!confirmation.confirmed) {
        throw new WorktreeDeletionIncompleteError(
          handoff.plan.action === 'destroy'
            ? 'Worktree provider deletion is unconfirmed'
            : handoff.plan.action === 'stop'
              ? 'Worktree provider stop is unconfirmed'
              : 'Shared worktree runtime must reconnect before cleanup'
        );
      }
      if (
        factory &&
        confirmation.kind === 'provider' &&
        handoff.plan.allocationId !== null &&
        factoryProviderCallUnsettled(storage.kv, handoff.plan.allocationId)
      ) {
        throw new WorktreeDeletionIncompleteError('The Factory provider call is unsettled');
      }
      // Revoke the worktree's routes/grants even for a confirmed stop, so a
      // failed route cannot keep the sandbox looking shared forever.
      await revokeWorktreeRoutes(storage, db, owners, handoff.targetSessionIds);
      owners.worktreeChanges.purge(parsed.worktreeId);
      if (handoff.plan.exclusive)
        await clearWorkspaceArtifactsForDeletion(platform, storage, db, owners);
      if (
        confirmation.kind === 'provider' &&
        (handoff.plan.action === 'stop' || handoff.plan.action === 'destroy')
      ) {
        // Fence by allocation identity: a sibling prepare may have created a new
        // allocation while the provider stop ran off-queue.
        const current = await owners.allocation.read();
        if (current.allocationId === handoff.plan.allocationId) {
          if (factory && handoff.plan.action === 'stop' && current.allocationId !== null) {
            recordFactoryAllocationStop(storage.kv, current.allocationId);
          }
          await platform.dispatch({ type: 'provider-gone', at: Date.now() });
        }
      }
      const journal = await finishWorktreeDeletion(
        storage,
        parsed.worktreeId,
        handoff.plan,
        confirmedSessionIds
      );
      if (confirmation.kind === 'provider' && handoff.adoptedWorkspace && handoff.plan.exclusive) {
        owners.teardown.clearRetry();
        await platform.reschedule();
      }
      return { deleted: true, sessionIds: journal.sessionIds };
    });

  if (handoff.plan.action === 'shared') {
    // Phase 2 (off-queue): clean up the shared checkout through the wrapper
    // (R2). The bounded request awaits run outside the serial queue, exactly
    // like worktree captures.
    const cleanup = await runSharedWorktreeCleanup(
      platform,
      storage,
      db,
      owners,
      parsed.worktreeId,
      directory,
      handoff.plan
    );
    return applyConfirmedDeletion({ kind: 'shared', cleanup });
  }

  // Phase 2 (off-queue): the bounded provider stop or observation.
  const allocationId = handoff.plan.allocationId;
  const workspace = readWorkspaceTeardownSpec(db);
  const fenceAndStop = workspace?.hasFactoryGrant
    ? owners.provider.adapter().fenceAndStop
    : undefined;
  if (allocationId !== null && fenceAndStop && handoff.plan.action === 'stop') {
    let confirmed: boolean;
    try {
      const result = await withTimeout(
        fenceAndStop(handoff.plan.providerRef, {
          intentId: allocationId,
          allocationName: owners.provider.allocationName?.() ?? platform.sandboxId,
          createdAt: Date.now(),
          containment: owners.provider.containment?.(),
        }),
        platform.timers().providerStopAttemptMs,
        'Factory provider stop timed out'
      );
      confirmed = result === 'terminal';
    } catch {
      confirmed = false;
    }
    if (confirmed) recordFactoryAllocationStop(storage.kv, allocationId, true);
    return applyConfirmedDeletion({ kind: 'provider', confirmed });
  }
  const callUnsettled =
    workspace?.hasFactoryGrant === true &&
    allocationId !== null &&
    factoryProviderCallUnsettled(storage.kv, allocationId);
  const confirmed =
    (await confirmWorktreeRemoval(platform, owners, handoff.plan)) && !callUnsettled;
  return applyConfirmedDeletion({ kind: 'provider', confirmed });
}

/**
 * R2 shared checkout cleanup: ask the wrapper to prepare the deletion manifest
 * and then delete it. Mirrors the legacy `shared_wrapper` path: discovery first
 * so the wrapper's `deleteWorktree` manifest does not grow, then delete, then
 * require the wrapper to confirm every discovered session. A failed or
 * unconfirmed step reports incomplete, so the caller retries.
 */
async function runSharedWorktreeCleanup(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  worktreeId: string,
  directory: string,
  plan: WorktreeDeletionPlan
): Promise<{ ok: true; sessionIds: string[] } | { ok: false }> {
  try {
    const discovery = await forwardWorktreeDeletion(
      platform,
      db,
      owners,
      worktreeId,
      directory,
      plan.journal.sessionIds,
      'prepareDeletion'
    );
    if (discovery === null) return { ok: false };
    const prepared = worktreePrepareDeletionResultSchema.safeParse(discovery);
    if (!prepared.success) return { ok: false };
    const manifest = [...new Set([...plan.journal.sessionIds, ...prepared.data.sessionIds])];
    // Persist the discovered manifest before the delete so a delete that
    // removes a child and then fails does not lose that child on retry
    // (legacy `sandbox-control/worktree-deletion.ts` parity).
    await platform.enqueue(() =>
      persistWorktreeDeletionManifest(storage, worktreeId, plan.journal, manifest)
    );
    const deleted = await forwardWorktreeDeletion(
      platform,
      db,
      owners,
      worktreeId,
      directory,
      manifest,
      'delete'
    );
    if (deleted === null) return { ok: false };
    const confirmed = worktreeDeleteResultSchema.safeParse(deleted);
    if (!confirmed.success) return { ok: false };
    if (manifest.some(sessionId => !confirmed.data.sessionIds.includes(sessionId))) {
      return { ok: false };
    }
    return { ok: true, sessionIds: [...new Set([...manifest, ...confirmed.data.sessionIds])] };
  } catch {
    // Any unexpected failure is still an unconfirmed cleanup (spec §6).
    return { ok: false };
  }
}

/**
 * One wrapper worktree-deletion request. Returns null on any failure
 * (`not_ready`, a closed socket, a timeout or a rejected frame) so the caller
 * reports incomplete instead of trusting an unconfirmed cleanup. Uses the
 * legacy attach bound: `deleteWorktree` waits on in-flight directory
 * operations, Kilo calls, retirement and `fs.rm -rf`.
 */
async function forwardWorktreeDeletion(
  platform: Platform,
  db: TeardownDatabase,
  owners: TeardownOwners,
  worktreeId: string,
  directory: string,
  sessionIds: readonly string[],
  operation: 'prepareDeletion' | 'delete'
): Promise<unknown> {
  const payload = worktreeDeletePayloadSchema.parse({
    worktreeId,
    directory,
    sessionIds: [...sessionIds],
  });
  const requestId = crypto.randomUUID();
  const frame: ControlPlaneWrapperFrame =
    operation === 'prepareDeletion'
      ? { type: 'worktree.prepareDeletion', requestId, payload }
      : { type: 'worktree.delete', requestId, payload };
  const handoff = await platform.enqueue(() =>
    beginControlRequest(db, owners, frame, SANDBOX_CONTROL_ATTACH_TIMEOUT_MS)
  );
  const result = 'error' in handoff ? handoff.error : await handoff.promise;
  return result.ok ? result.result : null;
}

/** Deletion phase 2: the bounded provider call, outside the serial queue. */
async function confirmWorktreeRemoval(
  platform: Platform,
  owners: TeardownOwners,
  plan: WorktreeDeletionPlan
): Promise<boolean> {
  if (plan.action === 'complete') return true;
  if (plan.action === 'destroy') {
    const generation = plan.journal.retainedGeneration;
    const provider = owners.provider.adapter().retainedWorkspace;
    if (!generation || !provider) return false;
    return await withTimeout(
      provider.destroy({ generation }),
      platform.timers().providerStopAttemptMs,
      'Worktree provider deletion timed out'
    ).then(
      // The journal pins the generation. A refusal means a newer disk now owns
      // it (or it is gone), which completes the deletion and leaves that disk.
      result => result === 'destroyed' || result === 'refused',
      () => false
    );
  }
  if (plan.action === 'stop') {
    return owners.provider.stopConfirmed(plan.providerRef, plan.allocationId);
  }
  return (await observeWorktreeRuntime(platform, owners, plan.providerRef)).status === 'terminal';
}

async function revokeWorktreeRoutes(
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  sessionIds: readonly string[]
): Promise<void> {
  const uniqueIds = [...new Set(sessionIds)];
  for (const sessionId of uniqueIds) owners.sessions.retire(sessionId);
  await deleteRoutes(db, storage.kv, uniqueIds);
}

async function observeWorktreeRuntime(
  platform: Platform,
  owners: TeardownOwners,
  providerRef: string | null
): Promise<{ status: 'active' | 'terminal' | 'unknown' }> {
  try {
    return await withTimeout(
      owners.provider.adapter().observe(providerRef),
      platform.timers().providerStopAttemptMs,
      'Worktree runtime observation timed out'
    );
  } catch {
    return { status: 'unknown' };
  }
}

/** A provider's retained disk target, bounded so a hung provider call cannot pin a caller. */
async function boundedRetainedWorkspaceTarget(
  provider: ProviderAdapter['retainedWorkspace'],
  timeoutMs: number
): Promise<RetainedWorkspaceTarget | undefined> {
  if (provider === undefined) return undefined;
  return withTimeout(provider.target(), timeoutMs, 'Retained workspace target read timed out');
}

/** Reads the provider's retained disk target off the serial queue within the stop bound. */
export async function readRetainedWorkspaceTarget(
  platform: Platform,
  owners: { provider: { adapter(): ProviderAdapter } }
): Promise<RetainedWorkspaceTarget | undefined> {
  return boundedRetainedWorkspaceTarget(
    owners.provider.adapter().retainedWorkspace,
    platform.timers().providerStopAttemptMs
  );
}

export type LifecycleCapable = {
  lifecycle?: () => RetainedWorkspaceLifecycle | undefined;
};

function readOptionalLifecycle(teardown: LifecycleCapable): {
  known: boolean;
  lifecycle: RetainedWorkspaceLifecycle | undefined;
} {
  const reader = teardown.lifecycle;
  if (typeof reader !== 'function') return { known: false, lifecycle: undefined };
  return { known: true, lifecycle: reader() };
}

/**
 * The earliest retained-disk retry instant, reading the lifecycle once when the
 * teardown exposes `lifecycle()` and falling back for partial test doubles.
 */
export function retainedWorkspaceLifecycleRetryAt(teardown: LifecycleCapable): number | null {
  const { known, lifecycle } = readOptionalLifecycle(teardown);
  if (known) return lifecycle?.retryAt ?? null;
  const retained = teardown as Partial<Pick<WorkspaceTeardownState, 'retained' | 'release'>>;
  const retainedAt = retained.retained?.()?.retryAt;
  const releaseAt = retained.release?.()?.retryAt;
  if (retainedAt === undefined) return releaseAt ?? null;
  if (releaseAt === undefined) return retainedAt;
  return Math.min(retainedAt, releaseAt);
}

/** True when the lifecycle may still schedule immediate deletion of a retained disk. */
export function canScheduleRetainedWorkspaceDeletion(
  owners: Pick<TeardownOwners, 'teardown' | 'provider'>
): boolean {
  if (owners.provider.adapter().retainedWorkspace === undefined) return false;
  const { known, lifecycle } = readOptionalLifecycle(owners.teardown);
  if (known) {
    if (lifecycle?.phase === 'deletion') return false;
    // A started release already owns the provider teardown; never replace it.
    return !(lifecycle?.phase === 'release' && lifecycle.startedAt !== undefined);
  }
  return owners.teardown.retained() === undefined && !owners.teardown.releaseStarted();
}

/**
 * True when the current state still names the allocation a caller prepared
 * against. A live allocation keeps its identity across transient kind changes
 * (`creating -> starting -> connected -> disconnected`); a confirmed stop is
 * the explicit stopped/null state.
 */
export function sameRetainedAllocation(
  expected: Pick<AllocationState, 'kind' | 'allocationId'>,
  current: Pick<AllocationState, 'kind' | 'allocationId'>
): boolean {
  if (expected.allocationId === null) {
    return current.allocationId === null && current.kind === 'stopped';
  }
  return current.allocationId === expected.allocationId;
}

/** Records a retained disk for immediate deletion, re-checking lifecycle ownership. */
export function recordRetainedWorkspaceDeletion(
  owners: Pick<TeardownOwners, 'teardown'>,
  disk: RetainedWorkspaceTarget
): boolean {
  const { known, lifecycle } = readOptionalLifecycle(owners.teardown);
  if (known) {
    if (lifecycle?.phase === 'deletion') return false;
    // A started release already owns the provider teardown; never replace it.
    if (lifecycle?.phase === 'release' && lifecycle.startedAt !== undefined) return false;
  } else {
    if (owners.teardown.retained() !== undefined) return false;
    if (owners.teardown.releaseStarted()) return false;
  }
  // Immediate deletion atomically replaces an unstarted release. The provider
  // target's allocation is the disk's identity, not the cleared stopped state.
  owners.teardown.retain({
    generation: disk.generation,
    allocationId: disk.allocationId,
    retryAt: Date.now(),
  });
  return true;
}

/** Records the retained provider disk for the alarm to destroy, unless one is already recorded. */
export async function scheduleRetainedWorkspaceDeletion(
  owners: TeardownOwners,
  _state: AllocationState,
  timeoutMs: number = CONTROL_PLANE_TIMERS.sandbox.providerStopAttemptMs
): Promise<void> {
  if (!canScheduleRetainedWorkspaceDeletion(owners)) return;
  const disk = await boundedRetainedWorkspaceTarget(
    owners.provider.adapter().retainedWorkspace,
    timeoutMs
  );
  if (!disk) return;
  recordRetainedWorkspaceDeletion(owners, disk);
}

/** Persists a durable retry for an immediate retained-disk deletion that could not be scheduled. */
export async function markRetainedWorkspaceDeletionScheduleRetry(
  platform: Platform,
  owners: Pick<TeardownOwners, 'teardown'>,
  attempts = 1
): Promise<void> {
  const retryAt = Date.now() + retainedWorkspaceScheduleRetryDelay(attempts);
  try {
    await platform.armBy(retryAt);
  } catch (error) {
    // The marker is still persisted; a later reschedule arms it from storage.
    logControlDiagnostic(
      'retained_workspace_deletion_schedule_failed',
      {
        sandboxId: platform.sandboxId,
        errorName: error instanceof Error ? error.name : 'unknown',
        phase: 'arm',
      },
      'warn'
    );
  }
  owners.teardown.putDeletionScheduleRetry?.({ retryAt, attempts });
}

/** The release record's operations, as the release flows and their callers use them. */
export type RetainedWorkspaceReleaseState = Pick<
  WorkspaceTeardownState,
  | 'interactive'
  | 'markInteractive'
  | 'release'
  | 'releaseStarted'
  | 'putRelease'
  | 'forgetRelease'
  | 'retained'
  | 'releaseScheduleRetry'
  | 'putReleaseScheduleRetry'
  | 'forgetReleaseScheduleRetry'
  | 'resetMarker'
  | 'writeResetMarker'
  | 'forgetResetMarker'
> &
  LifecycleCapable;

/** The owners the retained-disk release asks: its record, the allocation and the provider disk. */
export type RetainedWorkspaceReleaseOwners = {
  allocation: { read(): Promise<AllocationState> };
  teardown: RetainedWorkspaceReleaseState;
  provider: { adapter(): ProviderAdapter };
};

/** Why the retained disk must stay now, or undefined when it may be released. */
export async function retainedWorkspaceReleaseBlockerFor(
  db: TeardownDatabase,
  state: AllocationState
): Promise<RetainedWorkspaceReleaseBlocker | undefined> {
  if (state.kind !== 'stopped') return 'allocation_not_stopped';
  if (state.unconfirmedProviderRef !== null) return 'unconfirmed_stop';
  const workspace = readWorkspaceSpecState(db);
  if (workspace?.desiredState === 'deleted') return 'workspace_deleted';
  if (workspace?.desiredState === 'preparing') return 'workspace_preparing';
  if (workspace?.contract === 'sandbox_v1') return 'sandbox_v1_workspace';
  if (workspace !== null) {
    const teardown = readWorkspaceTeardownSpec(db);
    // The canonical lifetime: a legacy record keeps it in the spec.
    if (teardown !== null && teardown.idleTimeoutMs !== null) return 'explicit_lifetime';
  }
  if (hasPreparingRoute(db)) return 'preparing_route';
  if (retainedRestorePending(readWorkspaceSnapshotAllocation(db))) return 'pending_restore';
  return undefined;
}

/** True when the lifecycle may still create a new unattended release. */
export function canScheduleRetainedWorkspaceRelease(
  owners: Pick<RetainedWorkspaceReleaseOwners, 'teardown' | 'provider'>
): boolean {
  if (owners.provider.adapter().retainedWorkspace === undefined) return false;
  const { known, lifecycle } = readOptionalLifecycle(owners.teardown);
  if (known) return lifecycle === undefined;
  return owners.teardown.retained() === undefined && owners.teardown.release() === undefined;
}

/**
 * Whether the lifecycle and policy currently allow creating a release for this
 * state. Call on the serial queue to gate an off-queue target read and again
 * before writing the record.
 */
export async function retainedWorkspaceReleaseScheduleReady(
  db: TeardownDatabase,
  owners: Pick<RetainedWorkspaceReleaseOwners, 'teardown' | 'provider'>,
  state: AllocationState
): Promise<boolean> {
  return (
    canScheduleRetainedWorkspaceRelease(owners) &&
    (await retainedWorkspaceReleaseBlockerFor(db, state)) === undefined
  );
}

/** The provider's retained disk for a first release, read off-queue within the stop bound. */
export async function readRetainedWorkspaceReleaseTarget(
  platform: Platform,
  owners: Pick<RetainedWorkspaceReleaseOwners, 'provider'>
): Promise<RetainedWorkspaceTarget | undefined> {
  const disk = await readRetainedWorkspaceTarget(platform, owners);
  // A first release only targets a disk the provider holds for a resume. A
  // reserved or live disk belongs to an allocation that is still starting.
  return disk?.retained ? disk : undefined;
}

/** Persists a durable retry for a release that could not read its provider target. */
export async function markRetainedWorkspaceReleaseScheduleRetry(
  platform: Platform,
  owners: Pick<RetainedWorkspaceReleaseOwners, 'teardown'>,
  attempts = 1
): Promise<void> {
  const retryAt = Date.now() + retainedWorkspaceScheduleRetryDelay(attempts);
  try {
    await platform.armBy(retryAt);
  } catch (error) {
    // The marker is still persisted; a later reschedule arms it from storage.
    logControlDiagnostic(
      'retained_workspace_release_schedule_failed',
      {
        sandboxId: platform.sandboxId,
        errorName: error instanceof Error ? error.name : 'unknown',
        phase: 'arm',
      },
      'warn'
    );
  }
  owners.teardown.putReleaseScheduleRetry?.({ retryAt, attempts });
}

/** The workspace disk identity that must stay unchanged while a target read runs. */
function retainedWorkspaceDiskAllocationId(db: TeardownDatabase): string | null {
  return readWorkspaceSnapshotAllocation(db)?.allocationId ?? null;
}

/** Writes a checked release record and its diagnostic, re-checking lifecycle and policy. */
export async function commitRetainedWorkspaceRelease(
  platform: Platform,
  db: TeardownDatabase,
  owners: RetainedWorkspaceReleaseOwners,
  state: AllocationState,
  disk: RetainedWorkspaceTarget,
  expectedDiskAllocationId?: string | null
): Promise<boolean> {
  if (!(await retainedWorkspaceReleaseScheduleReady(db, owners, state))) return false;
  if (
    expectedDiskAllocationId !== undefined &&
    retainedWorkspaceDiskAllocationId(db) !== expectedDiskAllocationId
  ) {
    return false;
  }
  const now = Date.now();
  const grace = retainedWorkspaceGrace(platform.env(), owners.teardown.interactive());
  owners.teardown.putRelease({
    generation: disk.generation,
    allocationId: disk.allocationId,
    scheduledAt: now,
    dueAt: now + grace.ms,
    retryAt: now + grace.ms,
    graceKind: grace.kind,
    graceMs: grace.ms,
  });
  logControlDiagnostic('retained_workspace_release_scheduled', {
    sandboxId: platform.sandboxId,
    graceKind: grace.kind,
    graceMs: grace.ms,
    diskSizeGiB: owners.provider.adapter().retainedWorkspace?.diskSizeGiB,
  });
  return true;
}

/**
 * Schedules the unattended release after the grace period. This is the only
 * place that creates one: every caller reads the same policy, so a stale route
 * cannot schedule it and a warm workspace cannot cancel another.
 */
export async function scheduleRetainedWorkspaceRelease(
  platform: Platform,
  db: TeardownDatabase,
  owners: RetainedWorkspaceReleaseOwners,
  state: AllocationState
): Promise<void> {
  if (!(await retainedWorkspaceReleaseScheduleReady(db, owners, state))) {
    owners.teardown.forgetReleaseScheduleRetry?.();
    return;
  }
  const diskAllocationId = retainedWorkspaceDiskAllocationId(db);
  let disk: RetainedWorkspaceTarget | undefined;
  try {
    disk = await readRetainedWorkspaceReleaseTarget(platform, owners);
  } catch (error) {
    await markRetainedWorkspaceReleaseScheduleRetry(
      platform,
      owners,
      (owners.teardown.releaseScheduleRetry?.()?.attempts ?? 0) + 1
    );
    throw error;
  }
  if (disk === undefined) {
    owners.teardown.forgetReleaseScheduleRetry?.();
    return;
  }
  const committed = await commitRetainedWorkspaceRelease(
    platform,
    db,
    owners,
    state,
    disk,
    diskAllocationId
  );
  if (!committed && (await retainedWorkspaceReleaseScheduleReady(db, owners, state))) {
    await markRetainedWorkspaceReleaseScheduleRetry(
      platform,
      owners,
      (owners.teardown.releaseScheduleRetry?.()?.attempts ?? 0) + 1
    );
    return;
  }
  owners.teardown.forgetReleaseScheduleRetry?.();
}

/**
 * Retries scheduling an unattended release after a target read could not
 * complete. The attempt is leased past the bounded provider read so a
 * concurrent alarm pass cannot start a second read for the same retry.
 */
export async function retryRetainedWorkspaceReleaseSchedule(
  platform: Platform,
  db: TeardownDatabase,
  owners: RetainedWorkspaceReleaseOwners
): Promise<void> {
  const pending = owners.teardown.releaseScheduleRetry?.();
  if (pending === undefined || pending.retryAt > Date.now()) return;
  const timeoutMs = platform.timers().providerStopAttemptMs;
  const claimed = await platform.enqueue(async () => {
    const current = owners.teardown.releaseScheduleRetry?.();
    if (current === undefined || current.retryAt !== pending.retryAt) return undefined;
    if (current.retryAt > Date.now()) return undefined;
    const state = await owners.allocation.read();
    if (!(await retainedWorkspaceReleaseScheduleReady(db, owners, state))) {
      owners.teardown.forgetReleaseScheduleRetry?.();
      return undefined;
    }
    const leaseRetryAt =
      Date.now() + timeoutMs + retainedWorkspaceScheduleRetryDelay(current.attempts);
    owners.teardown.putReleaseScheduleRetry?.({
      ...current,
      retryAt: leaseRetryAt,
    });
    return {
      attempts: current.attempts,
      leaseRetryAt,
      state,
      diskAllocationId: retainedWorkspaceDiskAllocationId(db),
    };
  });
  if (claimed === undefined) return;
  let disk: RetainedWorkspaceTarget | undefined;
  try {
    disk = await readRetainedWorkspaceReleaseTarget(platform, owners);
  } catch (error) {
    await platform.enqueue(async () => {
      if (
        !isSameWorkspaceScheduleRetry(
          owners.teardown.releaseScheduleRetry?.(),
          claimed.leaseRetryAt
        )
      )
        return;
      await markRetainedWorkspaceReleaseScheduleRetry(platform, owners, claimed.attempts + 1);
    });
    throw error;
  }
  await platform.enqueue(async () => {
    // A newer marker written while the target was read owns the next attempt;
    // do not forget or overwrite it from this stale pass.
    if (
      !isSameWorkspaceScheduleRetry(owners.teardown.releaseScheduleRetry?.(), claimed.leaseRetryAt)
    )
      return;
    const current = await owners.allocation.read();
    if (disk === undefined) {
      owners.teardown.forgetReleaseScheduleRetry?.();
      await platform.reschedule(current);
      return;
    }
    const committed = sameRetainedAllocation(claimed.state, current)
      ? await commitRetainedWorkspaceRelease(
          platform,
          db,
          owners,
          current,
          disk,
          claimed.diskAllocationId
        )
      : false;
    if (!committed) {
      if (await retainedWorkspaceReleaseScheduleReady(db, owners, current)) {
        await markRetainedWorkspaceReleaseScheduleRetry(platform, owners, claimed.attempts + 1);
      } else {
        owners.teardown.forgetReleaseScheduleRetry?.();
      }
    }
    await platform.reschedule(current);
  });
}

/** Everything the immediate retained-disk cleanup prepared before reading the provider target. */
export type RetainedWorkspaceDeletionCleanupPreparation = {
  allocation: Pick<AllocationState, 'kind' | 'allocationId'>;
  diskAllocationId: string | null;
  readTarget: boolean;
};

/**
 * Reads the provider target off-queue and records the immediate deletion for
 * the stopped standalone sandbox. A failed target read persists a durable
 * retry so the alarm retries the disk and artifact cleanup.
 */
export async function scheduleRetainedWorkspaceDeletionCleanup(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  prepared: RetainedWorkspaceDeletionCleanupPreparation,
  attempts = 0,
  leaseRetryAt?: number
): Promise<void> {
  let disk: RetainedWorkspaceTarget | undefined;
  let targetReadFailed = false;
  if (prepared.readTarget) {
    try {
      // Read the provider target off the serial queue, bounded by the stop timer.
      disk = await readRetainedWorkspaceTarget(platform, owners);
    } catch (error) {
      targetReadFailed = true;
      logControlDiagnostic(
        'retained_workspace_deletion_schedule_failed',
        {
          sandboxId: platform.sandboxId,
          errorName: error instanceof Error ? error.name : 'unknown',
        },
        'warn'
      );
    }
  }
  await platform.enqueue(async () => {
    // A retry pass owns the marker only while its lease is still stored; a
    // newer marker written while the target was read owns the next attempt.
    if (
      leaseRetryAt !== undefined &&
      !isSameWorkspaceScheduleRetry(owners.teardown.deletionScheduleRetry?.(), leaseRetryAt)
    )
      return;
    // A route may have attached while the provider target read ran; leave it live.
    if (hasAnyRoute(db)) {
      owners.teardown.forgetDeletionScheduleRetry?.();
      return;
    }
    const current = await owners.allocation.read();
    const diskRecordUnchanged = retainedWorkspaceDiskAllocationId(db) === prepared.diskAllocationId;
    const allocationMatches =
      sameRetainedAllocation(prepared.allocation, current) ||
      // The allocation that owned the disk stopped while the target was read.
      // A stopped/null state alone cannot name a new allocation; the disk
      // record above keeps a completed replacement cycle out.
      (diskRecordUnchanged && current.kind === 'stopped' && current.allocationId === null);
    if (!allocationMatches || !diskRecordUnchanged) {
      // A new allocation started while the provider read ran; do not stop it
      // or queue its disk for deletion.
      owners.teardown.forgetDeletionScheduleRetry?.();
      await platform.reschedule(current);
      return;
    }
    if (targetReadFailed) {
      if (canScheduleRetainedWorkspaceDeletion(owners)) {
        // Never stop the sandbox without recording the retained disk when one
        // may exist; keep the durable retry so the alarm retries the cleanup.
        await markRetainedWorkspaceDeletionScheduleRetry(platform, owners, attempts + 1);
        await platform.reschedule(current);
        return;
      }
      owners.teardown.forgetDeletionScheduleRetry?.();
    }
    const diskMatchesAllocation =
      disk !== undefined &&
      (prepared.allocation.allocationId !== null
        ? disk.allocationId === prepared.allocation.allocationId
        : disk.retained);
    if (disk !== undefined && diskMatchesAllocation) {
      recordRetainedWorkspaceDeletion(owners, disk);
    }
    await platform.dispatch({
      type: 'stop-requested',
      at: Date.now(),
      reason: 'sandbox_stopped',
    });
    await clearWorkspaceArtifactsForDeletion(platform, storage, db, owners);
    // Keep the durable retry until both the stop dispatch and artifact cleanup
    // succeed, so a failure is retried instead of stranding the sandbox.
    owners.teardown.forgetDeletionScheduleRetry?.();
  });
}

async function retryRetainedWorkspaceDeletionSchedule(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  pending: RetainedWorkspaceScheduleRetry
): Promise<void> {
  const sandboxClass = classifySandboxId(platform.sandboxId);
  if (sandboxClass === 'shared' || sandboxClass === 'legacy-shared') return;
  const timeoutMs = platform.timers().providerStopAttemptMs;
  const claimed = await platform.enqueue(async () => {
    const current = owners.teardown.deletionScheduleRetry?.();
    if (current === undefined || current.retryAt !== pending.retryAt) return undefined;
    if (current.retryAt > Date.now()) return undefined;
    // A route means the sandbox is in use again; abandon the cleanup retry.
    if (hasAnyRoute(db)) {
      owners.teardown.forgetDeletionScheduleRetry?.();
      return undefined;
    }
    const leaseRetryAt =
      Date.now() + timeoutMs + retainedWorkspaceScheduleRetryDelay(current.attempts);
    owners.teardown.putDeletionScheduleRetry?.({
      ...current,
      retryAt: leaseRetryAt,
    });
    const allocation = await owners.allocation.read();
    return {
      attempts: current.attempts,
      leaseRetryAt,
      prepared: {
        allocation: { kind: allocation.kind, allocationId: allocation.allocationId },
        diskAllocationId: retainedWorkspaceDiskAllocationId(db),
        readTarget: canScheduleRetainedWorkspaceDeletion(owners),
      },
    };
  });
  if (claimed === undefined) return;
  await scheduleRetainedWorkspaceDeletionCleanup(
    platform,
    storage,
    db,
    owners,
    claimed.prepared,
    claimed.attempts,
    claimed.leaseRetryAt
  );
}

/**
 * Drops a release that has not started, because the workspace is in use again
 * or the policy blocker returned. A started release is not cancellable.
 */
export async function cancelRetainedWorkspaceRelease(
  platform: Platform,
  owners: RetainedWorkspaceReleaseOwners,
  reason: string
): Promise<boolean> {
  const release = owners.teardown.release();
  if (release === undefined || release.startedAt !== undefined) return false;
  owners.teardown.forgetRelease();
  logControlDiagnostic('retained_workspace_release_cancelled', {
    sandboxId: platform.sandboxId,
    reason,
    idleMs: Math.max(0, Date.now() - release.scheduledAt),
    diskSizeGiB: owners.provider.adapter().retainedWorkspace?.diskSizeGiB,
  });
  await platform.reschedule();
  return true;
}

/**
 * One attempt of the unattended release. The policy is re-read and the attempt
 * persisted inside the serial queue, so a create that cancels the timer and a
 * destroy that starts can never both win. Once an attempt starts, the record is
 * committed: a wake cannot cancel it, and only the provider's own teardown or an
 * explicit deletion ends it. Every attempt, including a continuation after a
 * restart, advances the backoff.
 */
export async function reconcileRetainedWorkspaceRelease(
  platform: Platform,
  db: TeardownDatabase,
  owners: RetainedWorkspaceReleaseOwners
): Promise<void> {
  const release = owners.teardown.release();
  if (!release || release.retryAt > Date.now()) return;
  const provider = owners.provider.adapter().retainedWorkspace;
  if (!provider) throw new Error('Retained workspace provider is unavailable');
  const timeoutMs = platform.timers().providerStopAttemptMs;
  const cancel = (current: RetainedWorkspaceRelease, reason: string) => {
    owners.teardown.forgetRelease();
    logControlDiagnostic('retained_workspace_release_cancelled', {
      sandboxId: platform.sandboxId,
      reason,
      idleMs: Math.max(0, Date.now() - current.scheduledAt),
      diskSizeGiB: provider.diskSizeGiB,
    });
  };
  const claim = await platform.enqueue(async () => {
    const current = owners.teardown.release();
    // The record must still be the one read outside. A replacement for another
    // allocation, or a fresh release for the same disk, is not this attempt.
    if (!isSameRetainedWorkspaceRelease(current, release)) return { kind: 'lost' as const };
    // A concurrent pass may have claimed this attempt after the outer read.
    if (current.retryAt > Date.now()) return { kind: 'not_due' as const };
    const attempts = (current.attempts ?? 0) + 1;
    // Persist the backoff before any provider read. The deadline also covers
    // the bounded provider call, so an alarm at retryAt cannot overlap a still
    // in-flight attempt or retry without backoff after a timeout.
    const paced = {
      ...current,
      attempts,
      retryAt: Date.now() + timeoutMs + retainedWorkspaceReleaseRetryDelay(attempts),
    };
    if (current.startedAt !== undefined) {
      // A started release does not re-read the target: the provider's teardown
      // fence decides, so a record can never be cancelled after it committed.
      const claimed = { ...paced, startedAt: current.startedAt };
      owners.teardown.putRelease(claimed);
      return { kind: 'claimed' as const, claimed };
    }
    owners.teardown.putRelease(paced);
    const blocker = await retainedWorkspaceReleaseBlockerFor(db, await owners.allocation.read());
    if (blocker !== undefined) {
      cancel(current, blocker);
      return { kind: 'cancelled' as const };
    }
    return { kind: 'needs_target' as const, paced };
  });
  if (claim.kind === 'lost' || claim.kind === 'not_due' || claim.kind === 'cancelled') return;

  let claimed: RetainedWorkspaceRelease;
  if (claim.kind === 'claimed') {
    // A started release does not re-read the target: the provider's teardown
    // fence decides, so a record can never be cancelled after it committed.
    claimed = claim.claimed;
  } else {
    const paced = claim.paced;
    // A first release needs the disk the provider still holds for a resume
    // under the allocation that retained it. Read it off-queue so the serial
    // queue keeps serving sibling lifecycle tasks, bounded so a hung provider
    // leaves the persisted retry deadline intact for the next alarm.
    const disk = await withTimeout(
      provider.target(),
      timeoutMs,
      'Retained workspace target read timed out'
    );
    const reason = !disk?.retained
      ? disk === undefined
        ? 'disk_gone'
        : 'disk_not_retained'
      : disk.generation !== paced.generation || disk.allocationId !== paced.allocationId
        ? 'allocation_changed'
        : undefined;
    const committed = await platform.enqueue(async () => {
      const current = owners.teardown.release();
      // A wake may have cancelled this release and scheduled a fresh one for
      // the same disk while the provider read ran. Only the paced record is
      // ours to start or cancel.
      if (!isSameRetainedWorkspaceRelease(current, paced)) return { kind: 'lost' as const };
      if (current.startedAt !== undefined) return { kind: 'lost' as const };
      if (reason !== undefined) {
        cancel(current, reason);
        return { kind: 'cancelled' as const };
      }
      const blocker = await retainedWorkspaceReleaseBlockerFor(db, await owners.allocation.read());
      if (blocker !== undefined) {
        cancel(current, blocker);
        return { kind: 'cancelled' as const };
      }
      const now = Date.now();
      const started = {
        ...current,
        startedAt: now,
        // Refresh the deadline from the start of the bounded destroy call.
        retryAt: now + timeoutMs + retainedWorkspaceReleaseRetryDelay(current.attempts ?? 1),
      };
      owners.teardown.putRelease(started);
      return { kind: 'claimed' as const, claimed: started };
    });
    if (committed.kind !== 'claimed') return;
    claimed = committed.claimed;
  }
  try {
    const destroyed = await withTimeout(
      provider.destroy({
        generation: claimed.generation,
        allocationId: claimed.allocationId,
      }),
      timeoutMs,
      'Retained workspace release timed out'
    );
    if (destroyed !== 'retryable') {
      await platform.enqueue(async () =>
        finishRetainedWorkspaceRelease(platform, owners, claimed, destroyed)
      );
      return;
    }
  } catch (error) {
    logControlDiagnostic(
      'retained_workspace_release_failed',
      {
        sandboxId: platform.sandboxId,
        idleMs: Math.max(0, Date.now() - claimed.scheduledAt),
        diskSizeGiB: provider.diskSizeGiB,
        errorName: error instanceof Error ? error.name : 'unknown',
      },
      'error'
    );
    return;
  }
  if (claimed.attempts === 1) {
    // A retryable attempt is normal progress; report only the first one.
    logControlDiagnostic(
      'retained_workspace_release_failed',
      {
        sandboxId: platform.sandboxId,
        idleMs: Math.max(0, Date.now() - claimed.scheduledAt),
        diskSizeGiB: provider.diskSizeGiB,
        reason: 'retryable',
      },
      'warn'
    );
  }
}

/**
 * Removes the release once its disk is gone, and reports the outcome. Only a
 * teardown the provider confirmed writes the reset notice: a refusal means a
 * newer allocation owns the disk, so nothing was deleted and nothing was reset.
 */
function finishRetainedWorkspaceRelease(
  platform: Platform,
  owners: RetainedWorkspaceReleaseOwners,
  release: RetainedWorkspaceRelease,
  outcome: 'destroyed' | 'refused'
): void {
  const record = owners.teardown.release();
  if (record?.generation !== release.generation || record.allocationId !== release.allocationId)
    return;
  owners.teardown.forgetRelease();
  if (outcome === 'destroyed' && (record.graceKind ?? 'unattended') === 'interactive')
    owners.teardown.writeResetMarker({
      graceMs: record.graceMs ?? Math.max(0, record.dueAt - record.scheduledAt),
    });
  logControlDiagnostic('retained_workspace_release_succeeded', {
    sandboxId: platform.sandboxId,
    idleMs: Math.max(0, Date.now() - record.scheduledAt),
    attempts: record.attempts ?? 1,
    graceKind: record.graceKind ?? 'unattended',
    outcome,
    diskSizeGiB: owners.provider.adapter().retainedWorkspace?.diskSizeGiB,
  });
}

/**
 * A fenced deletion refusal is retryable while the provider still names the
 * same disk and allocation: the provider also refuses before its workspace
 * reaches the retained phase (for example during the stop ladder). A missing
 * disk or a changed allocation/generation is a terminal refusal.
 */
async function retainedDeletionRefusalIsRetryable(
  provider: NonNullable<ProviderAdapter['retainedWorkspace']>,
  claimed: RetainedWorkspaceDeletion,
  timeoutMs: number
): Promise<boolean> {
  if (claimed.allocationId === null) return false;
  const target = await boundedRetainedWorkspaceTarget(provider, timeoutMs);
  return (
    target !== undefined &&
    target.generation === claimed.generation &&
    target.allocationId === claimed.allocationId
  );
}

async function reconcileRetainedWorkspaceDeletion(
  platform: Platform,
  owners: TeardownOwners
): Promise<void> {
  const deletion = owners.teardown.retained();
  if (!deletion || deletion.retryAt > Date.now()) return;
  const provider = owners.provider.adapter().retainedWorkspace;
  if (!provider) throw new Error('Retained workspace provider is unavailable');
  const timeoutMs = platform.timers().providerStopAttemptMs;
  const claimed = await platform.enqueue(async () => {
    const current = owners.teardown.retained();
    // The record must still be the one read outside: a concurrent pass may have
    // claimed this attempt, or an unstarted replacement may own the disk.
    if (!isSameRetainedWorkspaceDeletion(current, deletion)) return undefined;
    if (current.retryAt > Date.now()) return undefined;
    // Persist the next retry deadline before the off-queue provider calls. The
    // deadline covers both bounded calls — destroy plus the refusal probe — so a
    // slow or timed-out probe cannot overlap the next alarm or retry immediately.
    const next = {
      ...current,
      retryAt: Date.now() + 2 * timeoutMs + RETAINED_WORKSPACE_DELETION_RETRY_MS,
    };
    owners.teardown.retain(next);
    return next;
  });
  if (claimed === undefined) return;
  const destroyed = await withTimeout(
    provider.destroy(
      claimed.allocationId === null
        ? { generation: claimed.generation }
        : { generation: claimed.generation, allocationId: claimed.allocationId }
    ),
    timeoutMs,
    'Retained workspace deletion timed out'
  );
  if (destroyed === 'retryable') return;
  if (
    destroyed === 'refused' &&
    (await retainedDeletionRefusalIsRetryable(provider, claimed, timeoutMs))
  )
    return;
  await platform.enqueue(async () => {
    const current = owners.teardown.retained();
    // A stale completion must not clear a replacement record.
    if (!isSameRetainedWorkspaceDeletion(current, claimed)) return;
    owners.teardown.forgetRetained();
    const allocation = await owners.allocation.read();
    if (allocation.kind !== 'stopped' && allocation.allocationId === claimed.allocationId) {
      await platform.dispatch({ type: 'provider-gone', at: Date.now() });
    }
  });
}

/**
 * The alarm's teardown pass: retries a workspace deletion that has not finished and destroys a
 * retained disk whose retry is due. Both run in the background and rearm the alarm when they end.
 */
export async function resumeWorkspaceTeardown(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners
): Promise<void> {
  if (readWorkspaceSpecState(db)?.desiredState === 'deleted') {
    const workspace = readWorkspaceSpec(db);
    if (workspace !== null && (await workspaceDeletionPending(storage, workspace)))
      platform.waitUntil(finishWorkspaceDeletion(platform, storage, db, owners, workspace));
  }
  const now = Date.now();
  const { known, lifecycle } = readOptionalLifecycle(owners.teardown);
  const retainedAt = known
    ? lifecycle?.phase === 'deletion'
      ? lifecycle.retryAt
      : undefined
    : owners.teardown.retained()?.retryAt;
  if (retainedAt !== undefined && retainedAt <= now) {
    platform.waitUntil(
      reconcileRetainedWorkspaceDeletion(platform, owners)
        .catch(error => {
          logControlDiagnostic('retained_workspace_deletion_failed', {
            sandboxId: platform.sandboxId,
            error: error instanceof Error ? error.name : 'unknown',
          });
        })
        .finally(() => platform.enqueue(async () => platform.reschedule()))
    );
  }
  const deletionScheduleRetry = owners.teardown.deletionScheduleRetry?.();
  if (deletionScheduleRetry !== undefined && deletionScheduleRetry.retryAt <= now) {
    platform.waitUntil(
      retryRetainedWorkspaceDeletionSchedule(platform, storage, db, owners, deletionScheduleRetry)
        .catch(error => {
          logControlDiagnostic('retained_workspace_deletion_schedule_failed', {
            sandboxId: platform.sandboxId,
            error: error instanceof Error ? error.name : 'unknown',
          });
        })
        .finally(() => platform.enqueue(async () => platform.reschedule()))
    );
  }
  const releaseAt = known
    ? lifecycle?.phase === 'release'
      ? lifecycle.retryAt
      : undefined
    : owners.teardown.release()?.retryAt;
  if (releaseAt !== undefined && releaseAt <= now) {
    platform.waitUntil(
      reconcileRetainedWorkspaceRelease(platform, db, owners)
        .catch(error => {
          logControlDiagnostic('retained_workspace_release_failed', {
            sandboxId: platform.sandboxId,
            error: error instanceof Error ? error.name : 'unknown',
          });
        })
        .finally(() => platform.enqueue(async () => platform.reschedule()))
    );
  }
  const releaseScheduleRetry = owners.teardown.releaseScheduleRetry?.();
  if (releaseScheduleRetry !== undefined && releaseScheduleRetry.retryAt <= now) {
    platform.waitUntil(
      retryRetainedWorkspaceReleaseSchedule(platform, db, owners)
        .catch(error => {
          logControlDiagnostic('retained_workspace_release_schedule_failed', {
            sandboxId: platform.sandboxId,
            error: error instanceof Error ? error.name : 'unknown',
          });
        })
        .finally(() => platform.enqueue(async () => platform.reschedule()))
    );
  }
}
