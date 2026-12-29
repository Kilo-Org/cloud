import { describe, expect, it } from 'vitest';

import { NEW_SESSION_PATH } from '@/components/agents/session-list-routes';
import {
  buildStackedNewSessionHref,
  readStackedWorkspaceTarget,
  resolveSessionStackedWorkspaceTarget,
  resolveStackedWorkspaceState,
  type StackedWorkspaceSource,
  type StackedWorkspaceTarget,
} from './stacked-workspace-state';

const WORKTREE_ID = 'worktree_00000000-0000-4000-8000-000000000001';

const TARGET: StackedWorkspaceTarget = {
  worktreeId: WORKTREE_ID,
  branch: 'feature/stacked',
  repository: 'acme/widgets',
  prNumber: 42,
};

const SOURCE: StackedWorkspaceSource = {
  worktreeId: WORKTREE_ID,
  repository: 'acme/widgets',
  gitUrl: 'https://github.com/acme/widgets',
  platform: 'github',
  branch: 'feature/stacked',
  prNumber: 42,
  basePushed: false,
  githubIntegrationId: null,
  providerInput: { githubRepo: 'acme/widgets', githubIntegrationId: null },
};

describe('stacked workspace route params', () => {
  it('round-trips the stacked target through the new-session link', () => {
    const href = buildStackedNewSessionHref(TARGET);
    expect(href.startsWith(`${NEW_SESSION_PATH}?`)).toBe(true);
    const query = href.slice(href.indexOf('?') + 1);
    const params = Object.fromEntries(new URLSearchParams(query));
    expect(readStackedWorkspaceTarget(params)).toEqual(TARGET);
  });

  it('rejects a missing or malformed worktree id', () => {
    expect(readStackedWorkspaceTarget({ stackBranch: 'feature/stacked' })).toBeNull();
    expect(
      readStackedWorkspaceTarget({
        stackOnWorktreeId: 'not-a-worktree',
        stackBranch: 'feature/stacked',
      })
    ).toBeNull();
  });
});

describe('resolveSessionStackedWorkspaceTarget', () => {
  it('resolves a personal Cloud Agent session with a valid worktree and branch', () => {
    expect(
      resolveSessionStackedWorkspaceTarget({
        organizationId: undefined,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        worktreeId: WORKTREE_ID,
        branch: 'feature/stacked',
        repository: 'acme/widgets',
      })
    ).toEqual({ ...TARGET, prNumber: null });
  });

  it.each([
    [
      'organization session',
      {
        organizationId: 'org_123',
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        worktreeId: WORKTREE_ID,
        branch: 'feature/stacked',
        repository: 'acme/widgets',
      },
    ],
    [
      'no runtime session',
      {
        organizationId: undefined,
        cloudAgentSessionId: null,
        worktreeId: WORKTREE_ID,
        branch: 'feature/stacked',
        repository: 'acme/widgets',
      },
    ],
    [
      'missing branch',
      {
        organizationId: undefined,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        worktreeId: WORKTREE_ID,
        branch: null,
        repository: 'acme/widgets',
      },
    ],
    [
      'invalid worktree id',
      {
        organizationId: undefined,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        worktreeId: 'worktree_bad',
        branch: 'feature/stacked',
        repository: 'acme/widgets',
      },
    ],
  ])('returns null for %s', (_label, input) => {
    expect(resolveSessionStackedWorkspaceTarget(input)).toBeNull();
  });
});

describe('resolveStackedWorkspaceState', () => {
  it('owns loading, ready, refusal, IP allow-list, and error states', () => {
    expect(
      resolveStackedWorkspaceState({
        target: TARGET,
        data: undefined,
        error: null,
        isPending: true,
      })
    ).toEqual({ kind: 'loading', target: TARGET });
    expect(
      resolveStackedWorkspaceState({
        target: TARGET,
        data: SOURCE,
        error: null,
        isPending: false,
      })
    ).toEqual({ kind: 'ready', target: TARGET, source: SOURCE });
    expect(
      resolveStackedWorkspaceState({
        target: TARGET,
        data: undefined,
        error: { data: { code: 'FORBIDDEN', message: 'Denied' } },
        isPending: false,
      })
    ).toEqual({ kind: 'refused', target: TARGET, message: 'Denied' });
    expect(
      resolveStackedWorkspaceState({
        target: TARGET,
        data: undefined,
        error: {
          data: {
            code: 'PRECONDITION_FAILED',
            upstreamCode: 'github_ip_allow_list',
            message: 'GitHub IP allow list refused the request',
          },
        },
        isPending: false,
      })
    ).toEqual({
      kind: 'ip-allow-list',
      target: TARGET,
      message: 'GitHub IP allow list refused the request',
    });
    expect(
      resolveStackedWorkspaceState({
        target: TARGET,
        data: undefined,
        error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'boom' } },
        isPending: false,
      })
    ).toEqual({ kind: 'error', target: TARGET });
    expect(
      resolveStackedWorkspaceState({
        target: TARGET,
        data: undefined,
        error: new Error('network down'),
        isPending: false,
      })
    ).toEqual({ kind: 'error', target: TARGET });
  });

  it.each(['BAD_REQUEST', 'FORBIDDEN', 'NOT_FOUND', 'PRECONDITION_FAILED'])(
    'surfaces a %s refusal with the server sentence',
    code => {
      expect(
        resolveStackedWorkspaceState({
          target: TARGET,
          data: undefined,
          error: { data: { code, message: 'That workspace is no longer available.' } },
          isPending: false,
        })
      ).toEqual({
        kind: 'refused',
        target: TARGET,
        message: 'That workspace is no longer available.',
      });
    }
  );
});
