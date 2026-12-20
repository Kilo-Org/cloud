import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  workspacePullRequestCandidateConditionSql,
  workspacePullRequestIsOpenSql,
  workspacePullRequestRankOrder,
  workspacePullRequestTenantConditionSql,
} from './workspace-pull-request.js';

function compile(query: SQL): string {
  return new PgDialect().sqlToQuery(query).sql;
}

describe('workspace pull request selection SQL', () => {
  it('ranks open/draft PRs before closed ones, then the highest PR number', () => {
    const [stateRank, numberRank] = workspacePullRequestRankOrder({
      prState: sql.raw('g.pr_state'),
      prNumber: sql.raw('g.pr_number'),
    });
    const compiled = compile(
      sql`SELECT g.pr_number FROM github_branch_pull_requests AS g ORDER BY ${stateRank}, ${numberRank} LIMIT 1`
    );

    expect(compiled).toContain(
      "ORDER BY coalesce(g.pr_state IN ('open', 'draft'), false) DESC, g.pr_number DESC"
    );
    expect(compiled.indexOf('coalesce(g.pr_state')).toBeLessThan(
      compiled.indexOf('g.pr_number DESC')
    );
  });

  it('treats only open and draft as open, never a null state', () => {
    expect(compile(workspacePullRequestIsOpenSql(sql.raw('g.pr_state')))).toBe(
      "coalesce(g.pr_state IN ('open', 'draft'), false)"
    );
  });

  it('requires both tenant columns to prove ownership without cross-tenant leakage', () => {
    const condition = workspacePullRequestTenantConditionSql({
      ownedByOrganizationId: sql.raw('g.owned_by_organization_id'),
      ownedByUserId: sql.raw('g.owned_by_user_id'),
      organizationId: sql.raw('eligible.organization_id'),
      userId: sql.raw('eligible.kilo_user_id'),
    });
    const compiled = compile(
      sql`SELECT 1 FROM eligible JOIN cached AS g ON true WHERE ${condition}`
    );

    expect(compiled).toContain(
      'g.owned_by_organization_id IS NOT DISTINCT FROM eligible.organization_id'
    );
    expect(compiled).toContain(
      'g.owned_by_user_id IS NOT DISTINCT FROM (CASE WHEN eligible.organization_id IS NULL THEN eligible.kilo_user_id ELSE NULL END)'
    );
  });

  it('requires a real PR number, URL and sync timestamp', () => {
    const condition = workspacePullRequestCandidateConditionSql({
      prNumber: sql.raw('g.pr_number'),
      prUrl: sql.raw('g.pr_url'),
      prLastSyncedAt: sql.raw('g.pr_last_synced_at'),
    });

    expect(compile(sql`SELECT 1 WHERE ${condition}`)).toContain(
      'g.pr_number IS NOT NULL AND g.pr_url IS NOT NULL AND g.pr_last_synced_at IS NOT NULL'
    );
  });
});
