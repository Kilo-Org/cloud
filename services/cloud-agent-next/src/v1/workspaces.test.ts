import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type * as WorktreeDeletionModule from '../router/handlers/worktree-deletion.js';
import type * as AdmissionModule from './admission.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import type { V1WorkspaceSummary } from './workspace-peer.js';
import { deleteSandbox, startOutcome, type SandboxHandle } from './workspaces.js';
import {
  deleteWorktreeResources,
  WORKTREE_DELETION_PENDING,
} from '../router/handlers/worktree-deletion.js';
import { loadWorkspaceForOwner } from './admission.js';

vi.mock('../router/handlers/worktree-deletion.js', async importOriginal => ({
  ...(await importOriginal<typeof WorktreeDeletionModule>()),
  deleteWorktreeResources: vi.fn(),
}));

vi.mock('./admission.js', async importOriginal => ({
  ...(await importOriginal<typeof AdmissionModule>()),
  loadWorkspaceForOwner: vi.fn(),
}));

const workspaceId = 'worktree_00000000-0000-4000-8000-000000000001';
const auth = { principal: { userId: 'user-1', orgId: null }, token: 'token' } as V1Auth;
const env = {} as Env;

function handle(status: SandboxHandle['status'], lastError: string | null = null): SandboxHandle {
  const workspace = {
    workspaceId,
    contract: 'sandbox_v1',
    spec: {
      mode: 'repository',
      directory: '/workspace',
      owner: { userId: 'user-1', orgId: null },
      provider: 'kilo-managed',
      providerBinding: { kind: 'cloudflare-containers' },
      allocation: 'cloudflare-containers-standard-3',
      payer: { type: 'user', id: 'user-1' },
      placement: {},
      repositories: [{ fullName: 'o/r', branch: 'main' }],
      environment: null,
      environmentSetupCommandCount: 0,
      environmentId: null,
      profileId: null,
      label: null,
      idleTimeoutMs: null,
    },
    lastError,
  } as WorkspaceSpecRecord;
  return {
    row: {
      worktreeId: workspaceId,
      userId: 'user-1',
      orgId: null,
      runtimeLocations: [],
      gitUrl: 'https://github.com/o/r',
      gitBranch: 'main',
      deletionStartedAt: null,
      deletionCompletedAt: null,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
    },
    control: {} as SandboxHandle['control'],
    status,
    sandboxId: 'ses' as SandboxHandle['sandboxId'],
    runtime: { status: 'sleeping', workspace } as V1WorkspaceSummary,
    summaryUnavailable: false,
  };
}

function refusal(current: SandboxHandle): unknown {
  try {
    startOutcome(current);
  } catch (error) {
    return error;
  }
  throw new Error('Expected a refusal');
}

function deletingHandle(deletionStartedAt: string | null) {
  const base = handle('stopped');
  const deleteWorkspaceSandbox = vi.fn(async () => ({
    deleted: true as const,
    cleanup: 'complete' as const,
  }));
  return {
    handle: {
      ...base,
      row: { ...base.row, deletionStartedAt },
      control: { deleteWorkspaceSandbox } as unknown as SandboxHandle['control'],
    },
    deleteWorkspaceSandbox,
  };
}

function pendingJournal(): TRPCError {
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Worktree deletion is incomplete; retry the same worktree',
    cause: {
      error: WORKTREE_DELETION_PENDING,
      message: 'Worktree deletion is incomplete; retry the same worktree',
      retryable: true,
    },
  });
}

function intentRow(deletionStartedAt: string | null) {
  return { deletionStartedAt } as unknown as Awaited<ReturnType<typeof loadWorkspaceForOwner>>;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadWorkspaceForOwner).mockResolvedValue(
    null as unknown as Awaited<ReturnType<typeof loadWorkspaceForOwner>>
  );
});

describe('the one readiness outcome of a start attempt', () => {
  it('dispatches to compute that is already ready', () => {
    const ready = handle('running');
    expect(startOutcome(ready)).toBe(ready);
  });

  it('reports the bounded public reason of a failed start instead of a generic retry', () => {
    expect(refusal(handle('failed', 'provider_admission_failed'))).toMatchObject({
      status: 409,
      code: 'sandbox_start_failed',
      options: {
        retryable: true,
        details: { reason: 'provider_admission_failed' },
      },
    });
  });

  it('keeps a stopped or still-preparing workspace pending', () => {
    expect(startOutcome(handle('stopped'))).toBeNull();
    expect(startOutcome(handle('starting'))).toBeNull();
  });

  it('keeps the quota refusal for a stopped workspace over its quota', () => {
    expect(refusal(handle('stopped', 'quota_exceeded'))).toMatchObject({
      status: 403,
      code: 'quota_exceeded',
    });
  });
});

describe('the deferred sandbox delete', () => {
  it('answers a transient Durable Object failure as retryable on a first delete', async () => {
    const { handle: deleting, deleteWorkspaceSandbox } = deletingHandle(null);
    deleteWorkspaceSandbox.mockRejectedValueOnce(
      new Error('Durable Object is overloaded. Too many requests queued.')
    );

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
    expect(deleteWorktreeResources).not.toHaveBeenCalled();
  });

  it('answers the same transient Durable Object failure as retryable on a resumed delete', async () => {
    const { handle: deleting, deleteWorkspaceSandbox } = deletingHandle('2026-12-10T00:00:00.000Z');
    deleteWorkspaceSandbox.mockRejectedValueOnce(new Error('Network connection lost.'));

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
    expect(deleteWorktreeResources).not.toHaveBeenCalled();
  });

  it('keeps an owner or workspace mismatch terminal and never runs the journal', async () => {
    const { handle: deleting, deleteWorkspaceSandbox } = deletingHandle('2026-12-10T00:00:00.000Z');
    const mismatch = new Error('Sandbox owner mismatch');
    deleteWorkspaceSandbox.mockRejectedValueOnce(mismatch);

    await expect(deleteSandbox(env, auth, deleting)).rejects.toBe(mismatch);
    expect(deleteWorktreeResources).not.toHaveBeenCalled();
  });

  it('answers the deleting state for a pending journal with durable intent', async () => {
    const { handle: deleting, deleteWorkspaceSandbox } = deletingHandle('2026-12-10T00:00:00.000Z');
    vi.mocked(loadWorkspaceForOwner).mockResolvedValueOnce(intentRow('2026-12-10T00:00:00.000Z'));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());

    await expect(deleteSandbox(env, auth, deleting)).resolves.toBeUndefined();
    expect(deleteWorkspaceSandbox).toHaveBeenCalledExactlyOnceWith({
      workspaceId,
      kiloUserId: 'user-1',
    });
    expect(deleteWorkspaceSandbox.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deleteWorktreeResources).mock.invocationCallOrder[0] ?? 0
    );
  });

  it('reads durable intent from the reloaded row, not the loaded handle', async () => {
    // A first delete: the handle predates the journal, which records the intent during the call.
    const first = deletingHandle(null);
    vi.mocked(loadWorkspaceForOwner).mockResolvedValueOnce(intentRow('2026-12-10T00:00:00.000Z'));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());
    await expect(deleteSandbox(env, auth, first.handle)).resolves.toBeUndefined();

    // A resumed delete whose stale handle says deleting, but whose reloaded row does not.
    const resumed = deletingHandle('2026-12-10T00:00:00.000Z');
    vi.mocked(loadWorkspaceForOwner).mockResolvedValueOnce(intentRow(null));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());
    await expect(deleteSandbox(env, auth, resumed.handle)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('answers a retryable refusal when the intent re-read fails', async () => {
    const { handle: deleting } = deletingHandle('2026-12-10T00:00:00.000Z');
    vi.mocked(loadWorkspaceForOwner).mockRejectedValueOnce(new Error('Postgres unavailable'));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('propagates a journal tenant refusal unchanged', async () => {
    const { handle: deleting } = deletingHandle(null);
    const forbidden = new TRPCError({ code: 'FORBIDDEN', message: 'Worktree access denied' });
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(forbidden);

    await expect(deleteSandbox(env, auth, deleting)).rejects.toBe(forbidden);
  });

  it('answers a retryable refusal when the pending acceptance is unconfirmed', async () => {
    const { handle: deleting } = deletingHandle(null);
    vi.mocked(loadWorkspaceForOwner).mockResolvedValueOnce(intentRow(null));
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingJournal());

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('answers a journal precondition refusal as a workspace conflict', async () => {
    const { handle: deleting } = deletingHandle(null);
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(
      new TRPCError({ code: 'PRECONDITION_FAILED', message: 'worktree_membership_changed' })
    );

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 409,
      code: 'workspace_conflict',
    });
  });
});
