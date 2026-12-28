import { describe, expect, it } from '@jest/globals';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  displayablePullRequestCacheRowSql,
  isOpenOrDraftPullRequestSql,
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
});
