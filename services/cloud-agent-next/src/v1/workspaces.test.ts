import { describe, expect, it } from 'vitest';
import type { WorkspaceSpecRecord } from '../control-plane/sandbox/workspace-spec.js';
import type { V1WorkspaceSummary } from './workspace-peer.js';
import { startOutcome, type SandboxHandle } from './workspaces.js';

const workspaceId = 'worktree_00000000-0000-4000-8000-000000000001';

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
