import { withTimeout } from '@kilocode/worker-utils';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { z } from 'zod';
import type { ProviderAdapter } from '../../sandbox-control/provider.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  controlPlaneWorktreeDeletionPayloadSchema,
  type ControlPlaneWrapperFrame,
} from '../../shared/control-plane-protocol.js';
import {
  SANDBOX_CONTROL_ATTACH_TIMEOUT_MS,
  worktreeDeleteResultSchema,
  worktreePrepareDeletionResultSchema,
} from '../../shared/sandbox-control-protocol.js';
import type { AgentSandboxProvider } from '../../types.js';
import { getWorktreeWorkspacePath } from '../../workspace.js';
import { ALARM_FAILURE_BACKOFF_MS } from '../alarm-failure-backoff.js';
import type { AllocationState } from './allocation.js';
import { beginControlRequest, type ControlOwners } from './control-requests.js';
import { deleteNetworkSecretSnapshot } from './network-secret-snapshot.js';
import type { Platform } from './platform.js';
import { deleteRoute, listRoutes } from './routes.js';
import { abandonSandboxProcesses } from './sandbox-processes.js';
import {
  clearWorkspaceArtifactsForDeletion,
  type WorkspaceArtifactIndex,
} from './workspace-artifacts.js';
import { dropWorkspacePrepareGrants } from './workspace-prepare.js';
import { deleteWorkspaceSnapshot } from './workspace-snapshot.js';
import {
  isSandboxV1Workspace,
  markWorkspaceDeleted,
  type WorkspaceSpecRecord,
  readWorkspaceSpec,
} from './workspace-spec.js';
import {
  beginWorktreeDeletion,
  controlPlaneWorktreeDeletionInputSchema,
  finishWorktreeDeletion,
  loadWorktreeDeletionJournal,
  persistWorktreeDeletionManifest,
  WorktreeDeletionIncompleteError,
  worktreeOwnedRoutes,
  type ControlPlaneWorktreeDeletionInput,
  type WorktreeDeletionPlan,
} from './worktree-deletion.js';

const RETAINED_WORKSPACE_DELETION_KEY = 'retained_workspace_deletion';
const WORKSPACE_DELETION_RETRY_AT_KEY = 'workspace_deletion_retry_at';
const retainedWorkspaceDeletionSchema = z.object({
  generation: z.string(),
  allocationId: z.string().nullable(),
  retryAt: z.number(),
});

/**
 * The workspace teardown: the one deletion in flight, when a deletion that has not finished is
 * retried, and the retained provider disk that is still to be destroyed.
 */
export function createWorkspaceTeardownState(kv: DurableObjectStorage['kv']) {
  let flight: Promise<'complete' | 'pending'> | null = null;
  const nextRetryAt = (): number => Date.now() + ALARM_FAILURE_BACKOFF_MS;
  return {
    /**
     * Returns the deletion in flight or starts `run`. The flight ends when `run` calls `settle`,
     * which it does before it rearms the alarm.
     */
    join(
      run: (settle: () => void) => Promise<'complete' | 'pending'>
    ): Promise<'complete' | 'pending'> {
      if (flight !== null) return flight;
      const started = run(() => {
        flight = null;
      });
      flight = started;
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
    /** The retained disk still to destroy. */
    retained: () =>
      retainedWorkspaceDeletionSchema.optional().parse(kv.get(RETAINED_WORKSPACE_DELETION_KEY)),
    retain(deletion: z.infer<typeof retainedWorkspaceDeletionSchema>): void {
      kv.put(RETAINED_WORKSPACE_DELETION_KEY, deletion);
    },
    forgetRetained(): void {
      kv.delete(RETAINED_WORKSPACE_DELETION_KEY);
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
};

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
    if (readWorkspaceSpec(db)?.desiredState === 'deleted') return;
    // The tombstone is also the durable cleanup intent, and its retry is an alarm deadline. The
    // alarm is armed for that retry before the tombstone is written: once it is, a deletion that
    // fails or is evicted anywhere after it, even before its provider journal, is retried.
    const retryAt = owners.teardown.nextRetryAt();
    await platform.armBy(retryAt);
    storage.transactionSync(() => {
      owners.teardown.scheduleRetry(retryAt);
      markWorkspaceDeleted(db);
      abandonSandboxProcesses(db);
      dropWorkspacePrepareGrants(db, workspace.workspaceId);
    });
    owners.snapshots.fence('workspace_deleted');
    logControlDiagnostic('sandbox_v1_workspace_delete_started', {
      sandboxId: platform.sandboxId,
      workspaceId: workspace.workspaceId,
    });
    await platform.reschedule();
  });
  return {
    deleted: true,
    cleanup: await finishWorkspaceDeletion(platform, storage, db, owners, workspace),
  };
}

async function workspaceDeletionPending(
  storage: DurableObjectStorage,
  workspace: WorkspaceSpecRecord | null
): Promise<boolean> {
  if (workspace?.desiredState !== 'deleted') return false;
  const journal = await loadWorktreeDeletionJournal(storage, workspace.workspaceId);
  return journal?.resourcesCleaned !== true || !journal.destroyed;
}

/** When the alarm retries a deletion that has not finished; null while none is pending. */
export async function workspaceDeletionRetryAt(
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners
): Promise<number | null> {
  return (await workspaceDeletionPending(storage, readWorkspaceSpec(db)))
    ? (owners.teardown.retryAt() ?? owners.teardown.nextRetryAt())
    : null;
}

function finishWorkspaceDeletion(
  platform: Platform,
  storage: DurableObjectStorage,
  db: TeardownDatabase,
  owners: TeardownOwners,
  workspace: WorkspaceSpecRecord
): Promise<'complete' | 'pending'> {
  return owners.teardown.join(settle =>
    deleteWorktree(platform, storage, db, owners, {
      worktreeId: workspace.workspaceId as ControlPlaneWorktreeDeletionInput['worktreeId'],
      kiloUserId: workspace.spec.owner.userId,
      ...(workspace.spec.owner.orgId === null
        ? {}
        : { organizationId: workspace.spec.owner.orgId }),
      location: { sandboxId: platform.sandboxId, provider: deletionLocation(owners) },
      sessionIds: [],
    })
      .then(
        () => {
          owners.teardown.clearRetry();
          return 'complete' as const;
        },
        error => {
          logControlDiagnostic(
            'sandbox_v1_workspace_delete_pending',
            {
              sandboxId: platform.sandboxId,
              workspaceId: workspace.workspaceId,
              reason: error instanceof Error ? error.name : 'unknown',
            },
            'warn'
          );
          return 'pending' as const;
        }
      )
      .finally(async () => {
        settle();
        await platform.enqueue(async () => platform.reschedule());
      })
  );
}

/** The provider name the durable deletion journal records for this sandbox. */
function deletionLocation(
  owners: TeardownOwners
): 'cloudflare' | 'cloudflare-containers' | 'vercel' | 'aws' {
  const provider = owners.provider.kind();
  return provider === 'aws-ec2' ? 'aws' : provider;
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
): Promise<{ deleted: true; sessionIds: string[] }> {
  const parsed = controlPlaneWorktreeDeletionInputSchema.parse(input);
  if (parsed.location.sandboxId !== platform.sandboxId) {
    throw new Error('Worktree deletion location does not match this sandbox');
  }

  // Phase 1 (serial queue): owner admission, route/state reads, journal
  // decision. No provider call here.
  const handoff = await platform.enqueue(async () => {
    await owners.sessions.claimOwner(parsed.kiloUserId);
    // Prove the stored binding before any snapshot, secret or compute
    // cleanup. `routes.length === 0` alone cannot show which workspace a
    // zero-chat sandbox serves.
    const workspace = readWorkspaceSpec(db);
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
    const routes = await listRoutes(db);
    if (deleteWorkspaceSnapshot(db, parsed.worktreeId, 'workspace_deleted'))
      owners.status.broadcast(await owners.allocation.read());
    deleteNetworkSecretSnapshot(db, parsed.worktreeId);
    owners.snapshots.fence('workspace_deleted');
    const target =
      workspace?.desiredState === 'deleted' && isSandboxV1Workspace(workspace)
        ? routes
        : worktreeOwnedRoutes(routes, parsed);
    const state = await owners.allocation.read();
    const exclusive =
      routes.length === target.length &&
      (workspace === null || workspace.workspaceId === parsed.worktreeId);
    const retainedWorkspace = exclusive ? owners.provider.adapter().retainedWorkspace : undefined;
    const plan = await beginWorktreeDeletion({
      request: parsed,
      exclusive,
      storage,
      allocation: state,
      hasConnection: owners.wrapper.bound(state) !== null,
      ...(retainedWorkspace
        ? { retainedGeneration: (await retainedWorkspace.generation()) ?? null }
        : {}),
    });
    // A create still waiting on preflight may reserve a generation after we
    // read its identity. Fence launch while we still own the allocation queue.
    if (retainedWorkspace && state.kind === 'creating' && plan.action !== 'replay') {
      await platform.dispatch({
        type: 'stop-requested',
        at: Date.now(),
        reason: 'sandbox_stopped',
      });
    }
    await platform.reschedule();
    return {
      // The checkout directory comes from the request, not the routes, so a
      // connected shared sandbox with no route for this worktree still cleans
      // up (legacy `getWorktreeWorkspacePath` parity).
      directory: getWorktreeWorkspacePath(
        parsed.organizationId ?? null,
        parsed.kiloUserId,
        parsed.worktreeId
      ),
      plan,
      targetSessionIds: target.map(route => route.sessionId),
    };
  });

  if (handoff.plan.action === 'replay') {
    if (handoff.plan.exclusive) {
      await platform.enqueue(() =>
        clearWorkspaceArtifactsForDeletion(platform, storage, db, owners)
      );
    }
    return { deleted: true, sessionIds: handoff.plan.journal.sessionIds };
  }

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
      handoff.directory,
      handoff.plan
    );
    // Phase 3 (serial queue): apply the confirmed result.
    return platform.enqueue(async () => {
      if (!cleanup.ok) {
        throw new WorktreeDeletionIncompleteError('Shared worktree cleanup is not confirmed');
      }
      await revokeWorktreeRoutes(storage, db, owners, handoff.targetSessionIds);
      owners.worktreeChanges.purge(parsed.worktreeId);
      if (handoff.plan.exclusive)
        await clearWorkspaceArtifactsForDeletion(platform, storage, db, owners);
      const journal = await finishWorktreeDeletion(
        storage,
        parsed.worktreeId,
        handoff.plan,
        cleanup.sessionIds
      );
      return { deleted: true, sessionIds: journal.sessionIds };
    });
  }

  // Phase 2 (off-queue): the bounded provider stop or observation.
  const confirmed = await confirmWorktreeRemoval(platform, owners, handoff.plan);

  // Phase 3 (serial queue): apply the confirmed result.
  return platform.enqueue(async () => {
    if (!confirmed) {
      throw new WorktreeDeletionIncompleteError(
        handoff.plan.action === 'destroy'
          ? 'Worktree provider deletion is unconfirmed'
          : handoff.plan.action === 'stop'
            ? 'Worktree provider stop is unconfirmed'
            : 'Shared worktree runtime must reconnect before cleanup'
      );
    }
    // Revoke the worktree's routes/grants even for a confirmed stop, so a
    // failed route cannot keep the sandbox looking shared forever.
    await revokeWorktreeRoutes(storage, db, owners, handoff.targetSessionIds);
    owners.worktreeChanges.purge(parsed.worktreeId);
    if (handoff.plan.exclusive)
      await clearWorkspaceArtifactsForDeletion(platform, storage, db, owners);
    if (handoff.plan.action === 'stop' || handoff.plan.action === 'destroy') {
      // Fence by allocation identity: a sibling prepare may have created a new
      // allocation while the provider stop ran off-queue.
      const current = await owners.allocation.read();
      if (current.allocationId === handoff.plan.allocationId) {
        await platform.dispatch({ type: 'provider-gone', at: Date.now() });
      }
    }
    const journal = await finishWorktreeDeletion(storage, parsed.worktreeId, handoff.plan);
    return { deleted: true, sessionIds: journal.sessionIds };
  });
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
  const payload = controlPlaneWorktreeDeletionPayloadSchema.parse({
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
      provider.destroy(generation),
      platform.timers().providerStopAttemptMs,
      'Worktree provider deletion timed out'
    ).then(
      result => result === 'terminal',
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
  for (const sessionId of sessionIds) {
    owners.sessions.retire(sessionId);
    await deleteRoute(db, storage.kv, sessionId);
  }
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

/** Records the retained provider disk for the alarm to destroy, unless one is already recorded. */
export async function scheduleRetainedWorkspaceDeletion(
  owners: TeardownOwners,
  state: AllocationState
): Promise<void> {
  if (owners.teardown.retained()) return;
  const generation = await owners.provider.adapter().retainedWorkspace?.generation();
  if (generation) {
    owners.teardown.retain({
      generation,
      allocationId: state.allocationId,
      retryAt: Date.now(),
    });
  }
}

async function reconcileRetainedWorkspaceDeletion(
  platform: Platform,
  owners: TeardownOwners
): Promise<void> {
  const deletion = owners.teardown.retained();
  if (!deletion || deletion.retryAt > Date.now()) return;
  const provider = owners.provider.adapter().retainedWorkspace;
  if (!provider) throw new Error('Retained workspace provider is unavailable');
  owners.teardown.retain({ ...deletion, retryAt: Date.now() + 15_000 });
  if ((await provider.destroy(deletion.generation)) !== 'terminal') return;
  await platform.enqueue(async () => {
    if (owners.teardown.retained()?.generation !== deletion.generation) return;
    owners.teardown.forgetRetained();
    const current = await owners.allocation.read();
    if (current.kind !== 'stopped' && current.allocationId === deletion.allocationId) {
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
  const workspace = readWorkspaceSpec(db);
  if (workspace?.desiredState === 'deleted' && (await workspaceDeletionPending(storage, workspace)))
    platform.waitUntil(finishWorkspaceDeletion(platform, storage, db, owners, workspace));
  if (owners.teardown.retained()) {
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
}
