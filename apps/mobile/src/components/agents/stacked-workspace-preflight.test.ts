import { describe, expect, it } from 'vitest';

import {
  canStartStackedWorkspaceSession,
  resolveStackedWorkspacePreflight,
  stackedWorkspaceBlockedReason,
  type StackedWorkspaceSource,
} from './stacked-workspace-preflight';

const WORKTREE_ID = 'worktree_11111111-1111-4111-8111-111111111111';

function source(overrides: Partial<StackedWorkspaceSource> = {}): StackedWorkspaceSource {
  return {
    worktreeId: WORKTREE_ID,
    repository: 'acme/repo',
    gitUrl: 'https://github.com/acme/repo.git',
    platform: 'github',
    branch: 'feat/base',
    prNumber: null,
    basePushed: true,
    githubIntegrationId: null,
    providerInput: { githubRepo: 'acme/repo' },
    ...overrides,
  };
}

describe('resolveStackedWorkspacePreflight', () => {
  it('is idle when no workspace is selected', () => {
    const preflight = resolveStackedWorkspacePreflight({
      worktreeId: null,
      isPending: false,
      isError: false,
    });

    expect(preflight).toEqual({ status: 'idle' });
    expect(canStartStackedWorkspaceSession(preflight)).toBe(true);
    expect(stackedWorkspaceBlockedReason(preflight)).toBeNull();
  });

  it('is checking while the source read is pending', () => {
    const preflight = resolveStackedWorkspacePreflight({
      worktreeId: WORKTREE_ID,
      isPending: true,
      isError: false,
    });

    expect(preflight).toEqual({ status: 'checking', worktreeId: WORKTREE_ID });
    expect(canStartStackedWorkspaceSession(preflight)).toBe(false);
    expect(stackedWorkspaceBlockedReason(preflight)).toEqual({ kind: 'checking' });
  });

  it('is ready when the parent branch is pushed', () => {
    const preflight = resolveStackedWorkspacePreflight({
      worktreeId: WORKTREE_ID,
      isPending: false,
      isError: false,
      source: source(),
    });

    expect(preflight.status).toBe('ready');
    expect(canStartStackedWorkspaceSession(preflight)).toBe(true);
    expect(stackedWorkspaceBlockedReason(preflight)).toBeNull();
  });

  it('blocks start when the parent branch is unpushed', () => {
    const preflight = resolveStackedWorkspacePreflight({
      worktreeId: WORKTREE_ID,
      isPending: false,
      isError: false,
      source: source({ basePushed: false }),
    });

    expect(preflight.status).toBe('unpushed');
    expect(canStartStackedWorkspaceSession(preflight)).toBe(false);
    expect(stackedWorkspaceBlockedReason(preflight)).toEqual({
      kind: 'unpushed',
      branch: 'feat/base',
    });
  });

  it('distinguishes a user-facing refusal from a server fault', () => {
    const refused = resolveStackedWorkspacePreflight({
      worktreeId: WORKTREE_ID,
      isPending: false,
      isError: true,
      errorCode: 'PRECONDITION_FAILED',
      errorMessage: 'That workspace has no session yet.',
    });
    const failed = resolveStackedWorkspacePreflight({
      worktreeId: WORKTREE_ID,
      isPending: false,
      isError: true,
      errorCode: 'INTERNAL_SERVER_ERROR',
      errorMessage: 'Server error',
    });

    expect(refused).toEqual({
      status: 'refused',
      worktreeId: WORKTREE_ID,
      message: 'That workspace has no session yet.',
    });
    expect(failed).toEqual({
      status: 'error',
      worktreeId: WORKTREE_ID,
      message: 'Server error',
    });
    expect(canStartStackedWorkspaceSession(refused)).toBe(false);
    expect(canStartStackedWorkspaceSession(failed)).toBe(false);
  });

  it('keeps checking when a stale source arrives for another worktree', () => {
    const preflight = resolveStackedWorkspacePreflight({
      worktreeId: WORKTREE_ID,
      isPending: false,
      isError: false,
      source: source({ worktreeId: 'worktree_22222222-2222-4222-8222-222222222222' }),
    });

    expect(preflight).toEqual({ status: 'checking', worktreeId: WORKTREE_ID });
    expect(canStartStackedWorkspaceSession(preflight)).toBe(false);
  });
});
