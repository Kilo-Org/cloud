import { describe, expect, it } from 'vitest';

import {
  buildStackedWorkspaceCandidates,
  resolveStackedWorkspaceSelectionState,
  stackedWorkspaceBlocksStart,
  type StackedWorkspaceCandidate,
  stackedWorkspaceCandidateLabel,
  stackedWorkspacePrepareInput,
  type StackedWorkspaceSourceSummary,
} from './stacked-workspace-state';

type StackedWorkspaceSessionRow = Parameters<typeof buildStackedWorkspaceCandidates>[0][number];

const WORKTREE_ONE = 'worktree_00000000-0000-4000-8000-000000000001';
const WORKTREE_TWO = 'worktree_00000000-0000-4000-8000-000000000002';

function row(overrides: Partial<StackedWorkspaceSessionRow> = {}): StackedWorkspaceSessionRow {
  return {
    session_id: 'session-one',
    title: 'Add CSV export',
    organization_id: null,
    cloud_agent_worktree_id: WORKTREE_ONE,
    git_branch: 'feature/checkout',
    git_url: 'https://github.com/kilo-org/cloud.git',
    updated_at: '2026-01-01T00:00:00.000Z',
    associatedPr: null,
    ...overrides,
  };
}

const CANDIDATE: StackedWorkspaceCandidate = {
  worktreeId: WORKTREE_ONE as StackedWorkspaceCandidate['worktreeId'],
  sessionId: 'session-one',
  title: 'Add CSV export',
  branch: 'feature/checkout',
  repository: 'kilo-org/cloud',
  prNumber: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const SOURCE: StackedWorkspaceSourceSummary = {
  worktreeId: WORKTREE_ONE,
  repository: 'kilo-org/cloud',
  platform: 'github',
  branch: 'feature/checkout',
  prNumber: 42,
  basePushed: true,
  githubIntegrationId: null,
};

describe('buildStackedWorkspaceCandidates', () => {
  it('keeps only personal rows whose worktree id is valid, deduplicated by worktree', () => {
    const candidates = buildStackedWorkspaceCandidates([
      row(),
      row({ session_id: 'session-duplicate', git_branch: 'feature/other' }),
      row({
        session_id: 'session-two',
        cloud_agent_worktree_id: WORKTREE_TWO,
        git_branch: 'feature/billing',
      }),
      row({
        session_id: 'session-org',
        organization_id: 'org_00000000-0000-4000-8000-000000000001',
        cloud_agent_worktree_id: 'worktree_00000000-0000-4000-8000-000000000003',
      }),
      row({
        session_id: 'session-invalid',
        cloud_agent_worktree_id: 'workspace_00000000-0000-4000-8000-000000000004',
      }),
      row({ session_id: 'session-null', cloud_agent_worktree_id: null }),
    ]);

    expect(candidates.map(candidate => candidate.worktreeId)).toEqual([WORKTREE_ONE, WORKTREE_TWO]);
    expect(candidates.map(candidate => candidate.branch)).toEqual([
      'feature/checkout',
      'feature/billing',
    ]);
    expect(candidates[0]?.sessionId).toBe('session-one');
    expect(candidates[0]?.repository).toBe('kilo-org/cloud');
  });
});

describe('resolveStackedWorkspaceSelectionState', () => {
  it('is idle without a candidate', () => {
    expect(resolveStackedWorkspaceSelectionState({ candidate: null, phase: 'loading' })).toEqual({
      status: 'idle',
    });
  });

  it('is loading while the preflight runs', () => {
    expect(
      resolveStackedWorkspaceSelectionState({ candidate: CANDIDATE, phase: 'loading' })
    ).toEqual({ status: 'loading', candidate: CANDIDATE });
  });

  it('is ready for a pushed parent branch', () => {
    expect(
      resolveStackedWorkspaceSelectionState({
        candidate: CANDIDATE,
        phase: 'success',
        source: SOURCE,
      })
    ).toEqual({ status: 'ready', candidate: CANDIDATE, source: SOURCE });
  });

  it('enters error state for an unpushed parent branch', () => {
    const state = resolveStackedWorkspaceSelectionState({
      candidate: CANDIDATE,
      phase: 'success',
      source: { ...SOURCE, basePushed: false },
    });

    expect(state).toEqual({
      status: 'error',
      candidate: CANDIDATE,
      reason: 'unpushed',
      message: null,
    });
    expect(stackedWorkspaceBlocksStart(state)).toBe(true);
    expect(stackedWorkspacePrepareInput(state)).toBeNull();
  });

  it('classifies the GitHub IP allow-list upstream error as an error state', () => {
    const error = Object.assign(new Error('IP allow list blocked the request'), {
      data: { code: 'FORBIDDEN', upstreamCode: 'github_ip_allow_list' },
    });
    const state = resolveStackedWorkspaceSelectionState({
      candidate: CANDIDATE,
      phase: 'error',
      error,
    });

    expect(state).toEqual({
      status: 'error',
      candidate: CANDIDATE,
      reason: 'ip-allow-list',
      message: 'IP allow list blocked the request',
    });
    expect(stackedWorkspaceBlocksStart(state)).toBe(true);
  });

  it.each(['BAD_REQUEST', 'FORBIDDEN', 'NOT_FOUND', 'PRECONDITION_FAILED'])(
    'classifies the %s server refusal as a refused error state',
    code => {
      const error = Object.assign(new Error('Server refused the stack target'), {
        data: { code },
      });
      expect(
        resolveStackedWorkspaceSelectionState({
          candidate: CANDIDATE,
          phase: 'error',
          error,
        })
      ).toEqual({
        status: 'error',
        candidate: CANDIDATE,
        reason: 'refused',
        message: 'Server refused the stack target',
      });
    }
  );

  it('enters the unavailable error state for a generic failure', () => {
    const state = resolveStackedWorkspaceSelectionState({
      candidate: CANDIDATE,
      phase: 'error',
      error: Object.assign(new Error('Service unavailable'), {
        data: { code: 'INTERNAL_SERVER_ERROR' },
      }),
    });

    expect(state).toEqual({
      status: 'error',
      candidate: CANDIDATE,
      reason: 'unavailable',
      message: null,
    });
    expect(stackedWorkspaceBlocksStart(state)).toBe(true);
  });
});

describe('stacked workspace start gate', () => {
  it('blocks Start while loading or in error, and allows idle or ready', () => {
    expect(stackedWorkspaceBlocksStart({ status: 'idle' })).toBe(false);
    expect(stackedWorkspaceBlocksStart({ status: 'loading', candidate: CANDIDATE })).toBe(true);
    expect(
      stackedWorkspaceBlocksStart({ status: 'ready', candidate: CANDIDATE, source: SOURCE })
    ).toBe(false);
  });

  it('emits the parent worktree id and base branch only when ready', () => {
    expect(stackedWorkspacePrepareInput({ status: 'idle' })).toBeNull();
    expect(stackedWorkspacePrepareInput({ status: 'loading', candidate: CANDIDATE })).toBeNull();
    expect(
      stackedWorkspacePrepareInput({ status: 'ready', candidate: CANDIDATE, source: SOURCE })
    ).toEqual({ worktreeId: WORKTREE_ONE, baseBranch: 'feature/checkout' });
  });

  it('labels a candidate by branch, then title, then session id', () => {
    expect(stackedWorkspaceCandidateLabel(CANDIDATE)).toBe('feature/checkout');
    expect(stackedWorkspaceCandidateLabel({ ...CANDIDATE, branch: null })).toBe('Add CSV export');
    expect(stackedWorkspaceCandidateLabel({ ...CANDIDATE, branch: null, title: null })).toBe(
      'session-one'
    );
  });
});
