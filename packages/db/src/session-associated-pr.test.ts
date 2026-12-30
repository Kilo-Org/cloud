import { describe, expect, it } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  compactPrObservationsSql,
  createSessionAssociatedPr,
  displayablePullRequestCacheRowSql,
  isOpenOrDraftPullRequestSql,
  sessionAssociatedPr,
  sessionAssociatedPrRefresh,
  workspacePullRequestPriorityOrderSql,
  workspacePullRequestScopeSql,
  workspacePullRequestTenantSql,
} from './session-associated-pr';

const dialect = new PgDialect();

describe('workspace pull request selection SQL', () => {
  it('ranks open and draft pull requests ahead of closed and merged states', () => {
    const query = dialect.sqlToQuery(workspacePullRequestPriorityOrderSql());
    expect(query.sql).toContain(
      `coalesce("github_branch_pull_requests"."pr_state" IN ('open', 'draft'), false) DESC`
    );
    expect(query.sql).toContain('"github_branch_pull_requests"."pr_number" DESC');

    const predicate = dialect.sqlToQuery(isOpenOrDraftPullRequestSql());
    expect(predicate.sql).toBe(
      `coalesce("github_branch_pull_requests"."pr_state" IN ('open', 'draft'), false)`
    );
  });

  it('requires displayable cache rows to carry identity, URL and sync timestamp', () => {
    const query = dialect.sqlToQuery(displayablePullRequestCacheRowSql());
    expect(query.sql).toContain('"github_branch_pull_requests"."pr_number" IS NOT NULL');
    expect(query.sql).toContain('"github_branch_pull_requests"."pr_url" IS NOT NULL');
    expect(query.sql).toContain('"github_branch_pull_requests"."pr_last_synced_at" IS NOT NULL');
  });

  it('scopes personal reads to the user and organization reads to the organization', () => {
    const personal = dialect.sqlToQuery(
      workspacePullRequestScopeSql({ userId: 'user-1', organizationId: null })
    );
    expect(personal.sql).toBe(
      '"github_branch_pull_requests"."owned_by_organization_id" IS NULL AND "github_branch_pull_requests"."owned_by_user_id" = $1'
    );
    expect(personal.params).toEqual(['user-1']);

    const organization = dialect.sqlToQuery(
      workspacePullRequestScopeSql({ userId: 'user-1', organizationId: 'org-1' })
    );
    expect(organization.sql).toBe(
      '"github_branch_pull_requests"."owned_by_organization_id" = $1 AND "github_branch_pull_requests"."owned_by_user_id" IS NULL'
    );
    expect(organization.params).toEqual(['org-1']);
  });

  it('renders joined tenant ownership with exclusive user and organization columns', () => {
    const query = dialect.sqlToQuery(
      workspacePullRequestTenantSql({
        ownedByOrganizationId: sql`g.owned_by_organization_id`,
        ownedByUserId: sql`g.owned_by_user_id`,
        organizationId: sql`eligible.organization_id`,
        userId: sql`eligible.kilo_user_id`,
      })
    );
    expect(query.sql).toBe(
      '((g.owned_by_organization_id = eligible.organization_id AND g.owned_by_user_id IS NULL) OR (eligible.organization_id IS NULL AND g.owned_by_organization_id IS NULL AND g.owned_by_user_id = eligible.kilo_user_id))'
    );
  });

  it('joined tenant-specialized session PR queries avoid a worktree subquery and bind one parameter', () => {
    const queries = [
      createSessionAssociatedPr({ workspaceMatch: 'joined', tenant: 'user' }),
      createSessionAssociatedPr({ workspaceMatch: 'joined', tenant: 'organization' }),
      createSessionAssociatedPr({ workspaceMatch: 'joined', tenant: 'mixed' }),
    ];
    for (const query of queries) {
      const compiled = dialect.sqlToQuery((query as unknown as { _: { sql: SQL } })._.sql);
      expect(compiled.params).toEqual([1]);
      expect(compiled.sql).not.toMatch(/from\s+"?cloud_agent_worktrees"?/i);
      expect(compiled.sql.match(/"cloud_agent_worktrees"\./g)).toHaveLength(4);
      expect(compiled.sql).toContain('"cloud_agent_worktrees"."git_url"');
      expect(compiled.sql).toContain('"cloud_agent_worktrees"."git_branch"');
    }
  });

  it('keeps the correlated mixed-tenant exports and raw refresh observations backward compatible', () => {
    const correlated = dialect.sqlToQuery(
      (sessionAssociatedPr as unknown as { _: { sql: SQL } })._.sql
    );
    expect(correlated.params).toEqual([1]);
    expect(correlated.sql).toMatch(
      /select\s+"cloud_agent_worktrees"\."git_url",\s+"cloud_agent_worktrees"\."git_branch"\s+from\s+"cloud_agent_worktrees"/i
    );
    expect(correlated.sql).toContain(
      '"github_branch_pull_requests"."owned_by_organization_id" = "cli_sessions_v2"."organization_id"'
    );
    expect(correlated.sql).toContain(
      '"github_branch_pull_requests"."owned_by_user_id" = "cli_sessions_v2"."kilo_user_id"'
    );

    const refresh = dialect.sqlToQuery(
      (sessionAssociatedPrRefresh as unknown as { _: { sql: SQL } })._.sql
    );
    expect(refresh.params).toEqual([1]);
    expect(refresh.sql).toContain('"pr_head_sha", "pr_observations", "pr_last_synced_at"');
    expect(refresh.sql).not.toContain("? 'summary'");
    expect(refresh.sql).not.toContain("- ARRAY['checks', 'threads']");
    expect(refresh.sql).not.toContain("- 'checks' - 'threads'");
  });

  it('compacts PR observations with a single-pass array subtraction and no bound parameters', () => {
    const query = dialect.sqlToQuery(compactPrObservationsSql());
    expect(query.sql).toBe(
      `CASE WHEN "github_branch_pull_requests"."pr_observations" ? 'summary' THEN "github_branch_pull_requests"."pr_observations" - ARRAY['checks', 'threads'] ELSE "github_branch_pull_requests"."pr_observations" END`
    );
    expect(query.params).toEqual([]);

    // One jsonb subtraction operator evaluates a single object rebuild pass.
    expect(query.sql.match(/ - /g)).toHaveLength(1);
    expect(query.sql).not.toContain("- 'checks' - 'threads'");

    const customColumn = sql`observations`;
    const custom = dialect.sqlToQuery(compactPrObservationsSql(customColumn));
    expect(custom.sql).toBe(
      `CASE WHEN observations ? 'summary' THEN observations - ARRAY['checks', 'threads'] ELSE observations END`
    );
    expect(custom.params).toEqual([]);
  });
});
