/* eslint-disable import/first -- the fake db must be installed before the module under test loads */
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { cloud_agent_worktrees } from '@kilocode/db/schema';

const selectChain = {
  from: jest.fn(),
  leftJoin: jest.fn(),
  leftJoinLateral: jest.fn(),
  where: jest.fn(),
  limit: jest.fn(),
};
selectChain.from.mockReturnValue(selectChain);
selectChain.leftJoin.mockReturnValue(selectChain);
selectChain.leftJoinLateral.mockReturnValue(selectChain);
selectChain.where.mockReturnValue(selectChain);

const mockSelect = jest.fn();
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return { select: mockSelect };
  },
}));

import { readWorkspacePullRequest } from './session-associated-pr';

const dialect = new PgDialect();
const SESSION = { session_id: 'ses_workspace_pr', kilo_user_id: 'user-workspace-pr' };

function compiledQuery() {
  const joinCall = selectChain.leftJoin.mock.calls[0];
  expect(joinCall?.[0]).toBe(cloud_agent_worktrees);
  const joinSql = dialect.sqlToQuery(joinCall?.[1] as SQL).sql;
  expect(joinSql).toContain(
    '"cloud_agent_worktrees"."worktree_id" = "cli_sessions_v2"."cloud_agent_worktree_id"'
  );
  expect(joinSql).toContain('"cloud_agent_worktrees"."deletion_started_at" is null');

  const lateralCall = selectChain.leftJoinLateral.mock.calls[0];
  expect(lateralCall?.[1]).toBeDefined();
  const lateral = lateralCall?.[0] as { _: { sql: SQL } };
  const lateralSql = dialect.sqlToQuery(lateral._.sql);
  expect(lateralSql.sql).not.toMatch(/from\s+"?cloud_agent_worktrees"?/i);
  expect(lateralSql.sql).toContain('"cloud_agent_worktrees"."git_url"');
  expect(lateralSql.sql).toContain('"cloud_agent_worktrees"."git_branch"');
  expect(lateralSql.params).toEqual([1]);

  const whereSql = dialect.sqlToQuery(selectChain.where.mock.calls[0]?.[0] as SQL);
  return { lateralSql, whereSql };
}

beforeEach(() => {
  jest.clearAllMocks();
  selectChain.from.mockReturnValue(selectChain);
  selectChain.leftJoin.mockReturnValue(selectChain);
  selectChain.leftJoinLateral.mockReturnValue(selectChain);
  selectChain.where.mockReturnValue(selectChain);
  mockSelect.mockReturnValue(selectChain);
  selectChain.limit.mockReset().mockResolvedValue([]);
});

describe('readWorkspacePullRequest', () => {
  it('uses the live joined worktree and personal tenant predicate for a personal session', async () => {
    await readWorkspacePullRequest({ ...SESSION, organization_id: null });

    const { lateralSql, whereSql } = compiledQuery();
    expect(lateralSql.sql).toContain(
      '"github_branch_pull_requests"."owned_by_user_id" = "cli_sessions_v2"."kilo_user_id"'
    );
    expect(lateralSql.sql).not.toContain('"owned_by_organization_id"');
    expect(whereSql.sql).toContain('"cli_sessions_v2"."organization_id" is null');
  });

  it('uses the live joined worktree and organization tenant predicate for an organization session', async () => {
    await readWorkspacePullRequest({ ...SESSION, organization_id: 'org-workspace-pr' });

    const { lateralSql, whereSql } = compiledQuery();
    expect(lateralSql.sql).toContain(
      '"github_branch_pull_requests"."owned_by_organization_id" = "cli_sessions_v2"."organization_id"'
    );
    expect(lateralSql.sql).not.toContain('"owned_by_user_id"');
    expect(whereSql.sql).toContain('"cli_sessions_v2"."organization_id" = $');
    expect(whereSql.params).toContain('org-workspace-pr');
  });

  it('uses the mixed tenant predicate only when the tenant is not specialized', async () => {
    await readWorkspacePullRequest(SESSION);

    const { lateralSql, whereSql } = compiledQuery();
    expect(lateralSql.sql).toContain(
      '"github_branch_pull_requests"."owned_by_organization_id" = "cli_sessions_v2"."organization_id"'
    );
    expect(lateralSql.sql).toContain(
      '"github_branch_pull_requests"."owned_by_user_id" = "cli_sessions_v2"."kilo_user_id"'
    );
    expect(whereSql.sql).not.toContain('"cli_sessions_v2"."organization_id"');
  });

  it('returns the workspace PR only when the selected PR belongs to the workspace', async () => {
    selectChain.limit.mockResolvedValueOnce([
      {
        pr_url: 'https://github.com/acme/widgets/pull/7',
        pr_number: 7,
        git_url: 'https://github.com/acme/widgets',
        git_branch: 'feature/workspace-pr',
        pr_from_workspace: true,
      },
    ]);

    await expect(readWorkspacePullRequest({ ...SESSION, organization_id: null })).resolves.toEqual({
      prUrl: 'https://github.com/acme/widgets/pull/7',
      prNumber: 7,
      gitUrl: 'https://github.com/acme/widgets',
      gitBranch: 'feature/workspace-pr',
    });

    selectChain.limit.mockResolvedValueOnce([
      {
        pr_url: 'https://github.com/acme/widgets/pull/7',
        pr_number: 7,
        git_url: 'https://github.com/acme/widgets',
        git_branch: 'feature/workspace-pr',
        pr_from_workspace: false,
      },
    ]);
    await expect(
      readWorkspacePullRequest({ ...SESSION, organization_id: null })
    ).resolves.toBeNull();
  });
});
