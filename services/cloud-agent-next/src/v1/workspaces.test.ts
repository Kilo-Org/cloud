import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import type { V1WorkspaceSummary } from './workspace-peer.js';
import { deleteSandbox, startOutcome, type SandboxHandle } from './workspaces.js';
import { deleteWorktreeResources } from '../router/handlers/worktree-deletion.js';

vi.mock('../router/handlers/worktree-deletion.js', () => ({
  deleteWorktreeResources: vi.fn(),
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

function deletingHandle(deletionStartedAt: string | null): SandboxHandle {
  const base = handle('stopped');
  const deleteWorkspaceSandbox = vi.fn(async () => ({ deleted: true, cleanup: 'complete' }));
  return {
    ...base,
    row: { ...base.row, deletionStartedAt },
    control: { deleteWorkspaceSandbox } as unknown as SandboxHandle['control'],
  };
}

function pendingDeletion(): TRPCError {
  return new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Worktree deletion is incomplete; retry the same worktree',
    cause: {
      error: 'WORKTREE_DELETION_PENDING',
      message: 'Worktree deletion is incomplete; retry the same worktree',
      retryable: true,
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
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
  it('re-drives a pending journal and answers the deleting state', async () => {
    const deleting = deletingHandle('2026-12-10T00:00:00.000Z');
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingDeletion());

    await expect(deleteSandbox(env, auth, deleting)).resolves.toBeUndefined();
    expect(deleteWorktreeResources).toHaveBeenCalledExactlyOnceWith(
      { worktreeId: workspaceId },
      expect.objectContaining({ userId: 'user-1' })
    );
  });

  it('accepts a first delete whose journal starts but stays pending', async () => {
    const deleting = deletingHandle(null);
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(pendingDeletion());

    await expect(deleteSandbox(env, auth, deleting)).resolves.toBeUndefined();
  });

  it('answers a transient failure of a resumed delete as retryable', async () => {
    const deleting = deletingHandle('2026-12-10T00:00:00.000Z');
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(new Error('RPC unavailable'));

    await expect(deleteSandbox(env, auth, deleting)).rejects.toMatchObject({
      status: 503,
      code: 'sandbox_deletion_pending',
      options: { retryable: true, retryAfterSeconds: 2 },
    });
  });

  it('keeps a permanent refusal of a resumed delete visible', async () => {
    const deleting = deletingHandle('2026-12-10T00:00:00.000Z');
    const forbidden = new TRPCError({ code: 'FORBIDDEN', message: 'Worktree access denied' });
    vi.mocked(deleteWorktreeResources).mockRejectedValueOnce(forbidden);

    await expect(deleteSandbox(env, auth, deleting)).rejects.toBe(forbidden);
  });
});
