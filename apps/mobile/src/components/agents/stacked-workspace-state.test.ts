import { type CloudAgentWorktreeId } from '@kilocode/session-ingest-contracts';
import { describe, expect, it } from 'vitest';

import {
  buildStackedWorkspaceCandidates,
  parseStackedWorktreeId,
  type StackedWorkspaceCandidate,
  stackedWorkspaceDisplayLabel,
  stackedWorkspaceRepositoryFromSource,
  type StackedWorkspaceSource,
} from './stacked-workspace-state';

const WORKTREE_ONE: CloudAgentWorktreeId = 'worktree_00000000-0000-4000-8000-000000000001';
const WORKTREE_TWO: CloudAgentWorktreeId = 'worktree_00000000-0000-4000-8000-000000000002';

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

describe('parseStackedWorktreeId', () => {
  it('accepts a worktree id and rejects other prefixes or malformed ids', () => {
    expect(parseStackedWorktreeId(WORKTREE_ONE)).toBe(WORKTREE_ONE);
    expect(parseStackedWorktreeId('workspace_00000000-0000-4000-8000-000000000001')).toBeNull();
    expect(parseStackedWorktreeId('worktree_not-a-uuid')).toBeNull();
    expect(parseStackedWorktreeId(null)).toBeNull();
    expect(parseStackedWorktreeId('')).toBeNull();
  });
});

describe('buildStackedWorkspaceCandidates', () => {
  it('dedupes recent session rows by worktree id and skips invalid rows', () => {
    const rows = [
      {
        cloud_agent_worktree_id: WORKTREE_ONE,
        git_url: 'https://github.com/acme/kilo-mobile.git',
        git_branch: 'feat/stack-base',
        title: 'Improve mobile session setup',
        associatedPr: { number: 42 },
      },
      {
        cloud_agent_worktree_id: WORKTREE_ONE,
        git_url: 'https://github.com/acme/kilo-mobile.git',
        git_branch: 'feat/older',
        title: 'Older chat on the same workspace',
        associatedPr: null,
      },
      {
        cloud_agent_worktree_id: 'workspace_00000000-0000-4000-8000-000000000001',
        git_url: 'https://github.com/acme/kilo-mobile.git',
        git_branch: 'feat/other',
        title: 'Standalone session',
        associatedPr: null,
      },
      {
        cloud_agent_worktree_id: WORKTREE_TWO,
        git_url: null,
        git_branch: null,
        title: '  Untitled workspace  ',
        associatedPr: null,
      },
    ];

    expect(buildStackedWorkspaceCandidates(rows)).toEqual([
      {
        worktreeId: WORKTREE_ONE,
        repository: 'acme/kilo-mobile',
        branch: 'feat/stack-base',
        title: 'Improve mobile session setup',
        prNumber: 42,
      },
      {
        worktreeId: WORKTREE_TWO,
        repository: '',
        branch: '',
        title: 'Untitled workspace',
        prNumber: null,
      },
    ]);
  });

  it('decodes percent-encoded branch names from the session rows', () => {
    expect(
      buildStackedWorkspaceCandidates([
        {
          cloud_agent_worktree_id: WORKTREE_TWO,
          git_url: 'https://github.com/acme/kilo-mobile.git',
          git_branch: 'fix/%E8%AB%8B%E6%B1%82%E6%9B%B8',
          title: 'Encoded branch',
          associatedPr: null,
        },
      ])
    ).toEqual([
      {
        worktreeId: WORKTREE_TWO,
        repository: 'acme/kilo-mobile',
        branch: 'fix/請求書',
        title: 'Encoded branch',
        prNumber: null,
      },
    ]);
  });
});

describe('stackedWorkspaceDisplayLabel', () => {
  it('joins the repository and branch, falling back to the title or id', () => {
    expect(stackedWorkspaceDisplayLabel(candidate())).toBe('acme/kilo-mobile · feat/stack-base');
    expect(
      stackedWorkspaceDisplayLabel(candidate({ repository: '', branch: '', title: 'Named chat' }))
    ).toBe('Named chat');
    expect(stackedWorkspaceDisplayLabel(candidate({ repository: '', branch: '', title: '' }))).toBe(
      WORKTREE_ONE
    );
  });
});

describe('stackedWorkspaceRepositoryFromSource', () => {
  it('maps each supported provider onto the repository row shape', () => {
    expect(stackedWorkspaceRepositoryFromSource(source())).toEqual({
      platform: 'github',
      fullName: 'acme/kilo-mobile',
      isPrivate: false,
    });
    expect(
      stackedWorkspaceRepositoryFromSource(
        source({
          platform: 'gitlab',
          repository: 'group/project',
          providerInput: { gitlabProject: 'group/project' },
        })
      )
    ).toEqual({ platform: 'gitlab', fullName: 'group/project', isPrivate: false });
    expect(
      stackedWorkspaceRepositoryFromSource(
        source({
          platform: 'bitbucket',
          repository: 'team/repo',
          providerInput: {
            bitbucketRepo: {
              fullName: 'team/repo',
              workspaceUuid: '11111111-1111-4111-8111-111111111111',
              repositoryUuid: '22222222-2222-4222-8222-222222222222',
            },
          },
        })
      )
    ).toEqual({
      platform: 'bitbucket',
      fullName: 'team/repo',
      isPrivate: false,
      workspaceUuid: '11111111-1111-4111-8111-111111111111',
      repositoryUuid: '22222222-2222-4222-8222-222222222222',
    });
  });

  it('returns null for public git and incomplete Bitbucket sources', () => {
    expect(
      stackedWorkspaceRepositoryFromSource(
        source({ platform: 'git', providerInput: { publicRepoUrl: 'https://example.com/r.git' } })
      )
    ).toBeNull();
    expect(
      stackedWorkspaceRepositoryFromSource(source({ platform: 'bitbucket', providerInput: {} }))
    ).toBeNull();
  });
});
