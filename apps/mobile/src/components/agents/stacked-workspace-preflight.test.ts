import { type CloudAgentWorktreeId } from '@kilocode/session-ingest-contracts';
import { describe, expect, it } from 'vitest';

import {
  classifyStackedWorkspacePreflightError,
  resolveStackedWorkspacePreflight,
  type StackedWorkspaceCandidate,
  type StackedWorkspaceSource,
} from './stacked-workspace-state';

const WORKTREE_ONE: CloudAgentWorktreeId = 'worktree_00000000-0000-4000-8000-000000000001';

const MESSAGES = {
  unavailable: 'Workspace unavailable',
  unsupported: 'Repository unsupported',
  retryable: 'Workspace lookup failed',
  baseNotPushed: (branch: string) => `Push ${branch} first`,
};

function source(overrides: Partial<StackedWorkspaceSource> = {}): StackedWorkspaceSource {
  return {
    worktreeId: WORKTREE_ONE,
    repository: 'acme/kilo-mobile',
    gitUrl: 'https://github.com/acme/kilo-mobile.git',
    platform: 'github',
    branch: 'feat/stack-base',
    prNumber: 42,
    basePushed: true,
    githubIntegrationId: null,
    providerInput: {
      githubRepo: 'acme/kilo-mobile',
      githubIntegrationId: null,
    },
    ...overrides,
  };
}

function candidate(overrides: Partial<StackedWorkspaceCandidate> = {}): StackedWorkspaceCandidate {
  return {
    worktreeId: WORKTREE_ONE,
    repository: 'acme/kilo-mobile',
    branch: 'feat/stack-base',
    title: 'Improve mobile session setup',
    prNumber: 42,
    ...overrides,
  };
}

describe('classifyStackedWorkspacePreflightError', () => {
  it('keeps the GitHub IP allow-list sentence and user refusal messages', () => {
    const ipError = Object.assign(new Error('Blocked by the IP allow list'), {
      name: 'TRPCClientError',
      data: { code: 'FORBIDDEN', upstreamCode: 'github_ip_allow_list' },
    });
    expect(classifyStackedWorkspacePreflightError(ipError)).toEqual({
      ipAllowListMessage: 'Blocked by the IP allow list',
      refusalMessage: 'Blocked by the IP allow list',
      retryable: false,
    });

    const refusal = Object.assign(new Error('Base branch is missing'), {
      name: 'TRPCClientError',
      data: { code: 'PRECONDITION_FAILED' },
    });
    expect(classifyStackedWorkspacePreflightError(refusal)).toEqual({
      ipAllowListMessage: null,
      refusalMessage: 'Base branch is missing',
      retryable: true,
    });
  });

  it('drops server faults and non-tRPC errors while keeping retryability', () => {
    const serverFault = Object.assign(new Error('Internal failure'), {
      name: 'TRPCClientError',
      data: { code: 'INTERNAL_SERVER_ERROR' },
    });
    expect(classifyStackedWorkspacePreflightError(serverFault)).toEqual({
      ipAllowListMessage: null,
      refusalMessage: null,
      retryable: true,
    });
    expect(
      classifyStackedWorkspacePreflightError(
        Object.assign(new Error('Rate limited'), {
          name: 'TRPCClientError',
          data: { code: 'BAD_GATEWAY' },
        })
      )
    ).toEqual({
      ipAllowListMessage: null,
      refusalMessage: null,
      retryable: true,
    });
    expect(classifyStackedWorkspacePreflightError(new Error('offline'))).toEqual({
      ipAllowListMessage: null,
      refusalMessage: null,
      retryable: true,
    });
  });

  it('uses the shared authored-refusal reader and its terminal code list', () => {
    const conflict = Object.assign(new Error('Name already exists'), {
      name: 'TRPCClientError',
      data: { code: 'CONFLICT' },
    });
    expect(classifyStackedWorkspacePreflightError(conflict)).toEqual({
      ipAllowListMessage: null,
      refusalMessage: 'Name already exists',
      retryable: false,
    });
    const invalidInput = Object.assign(new Error('Invalid input'), {
      name: 'TRPCClientError',
      data: { code: 'FORBIDDEN', zodError: { issues: [] } },
    });
    expect(classifyStackedWorkspacePreflightError(invalidInput)).toEqual({
      ipAllowListMessage: null,
      refusalMessage: null,
      retryable: false,
    });
  });
});

describe('resolveStackedWorkspacePreflight', () => {
  const base = {
    parsedWorktreeId: WORKTREE_ONE,
    source: source(),
    isLoading: false,
    isError: false,
    retryableError: false,
    ipAllowListMessage: null,
    refusalMessage: null,
    messages: MESSAGES,
  };

  it('is idle without a target and invalid for a malformed worktree id', () => {
    expect(resolveStackedWorkspacePreflight({ ...base, target: null })).toEqual({
      status: 'idle',
      target: null,
      repository: null,
      baseBranch: null,
      message: null,
      retryable: false,
    });
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate(),
        parsedWorktreeId: null,
      })
    ).toMatchObject({ status: 'invalid', message: MESSAGES.unavailable });
  });

  it('reports loading, refusals, and ready sources as distinct states', () => {
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate(),
        source: null,
        isLoading: true,
      }).status
    ).toBe('loading');
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate(),
        source: null,
        isError: true,
        refusalMessage: 'That workspace has no session yet.',
      })
    ).toMatchObject({
      status: 'error',
      message: 'That workspace has no session yet.',
      repository: null,
    });
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate(),
        source: null,
        isError: true,
        ipAllowListMessage: 'IP allow list refusal',
        refusalMessage: 'Generic refusal',
      })
    ).toMatchObject({ status: 'error', message: 'IP allow list refusal' });
    expect(resolveStackedWorkspacePreflight({ ...base, target: candidate() })).toEqual({
      status: 'ready',
      target: candidate(),
      repository: {
        platform: 'github',
        fullName: 'acme/kilo-mobile',
        isPrivate: false,
      },
      baseBranch: 'feat/stack-base',
      message: null,
      retryable: false,
    });
  });

  it('refuses an unpushed base branch with push-specific copy', () => {
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate(),
        source: source({ basePushed: false }),
      })
    ).toEqual({
      status: 'error',
      target: candidate(),
      repository: {
        platform: 'github',
        fullName: 'acme/kilo-mobile',
        isPrivate: false,
      },
      baseBranch: null,
      message: 'Push feat/stack-base first',
      retryable: false,
    });
  });

  it('surfaces a retryable state for transient preflight failures', () => {
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate(),
        source: null,
        isError: true,
        retryableError: true,
      })
    ).toMatchObject({
      status: 'error',
      message: MESSAGES.retryable,
      retryable: true,
    });
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate(),
        source: null,
        isError: true,
        retryableError: false,
      })
    ).toMatchObject({
      status: 'error',
      message: MESSAGES.unavailable,
      retryable: false,
    });
  });

  it('falls back to the candidate branch and marks unsupported sources unavailable', () => {
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate({ branch: 'feature/fallback' }),
        source: source({ branch: '' }),
      })
    ).toMatchObject({ status: 'ready', baseBranch: 'feature/fallback' });
    expect(
      resolveStackedWorkspacePreflight({
        ...base,
        target: candidate(),
        source: source({
          platform: 'git',
          providerInput: { publicRepoUrl: 'https://example.com/r.git' },
        }),
      })
    ).toMatchObject({ status: 'error', message: MESSAGES.unsupported, repository: null });
  });
});
