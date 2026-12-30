import { getWorkerDb } from '@kilocode/db/client';
import { describe, expect, it } from 'vitest';
import {
  buildBitbucketCodeReviewGrantQuery,
  buildUnenrolledBitbucketCodeReviewQuery,
} from './bitbucket-code-review-grant.js';

describe('bitbucket-code-review-grant', () => {
  const db = getWorkerDb('postgres://query-builder');
  const organizationId = '123e4567-e89b-12d3-a456-426614174030';
  const integrationId = '123e4567-e89b-12d3-a456-426614174031';
  const grantId = '123e4567-e89b-12d3-a456-426614174032';
  const workspaceUuid = '123e4567-e89b-12d3-a456-426614174033';

  it('requires active, unsuspended, valid, org-only integration and live org for grant queries', () => {
    const query = buildBitbucketCodeReviewGrantQuery(db, {
      grantId,
      organizationId,
      kiloUserId: `bot-code-review-${organizationId}`,
      integrationId,
      workspaceUuid,
      workspaceSlug: 'acme',
    }).toSQL();

    expect(query.sql).toContain('inner join "organizations"');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(query.sql).toContain('"platform_integrations"."integration_status" =');
    expect(query.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(query.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(query.sql).toContain('"platform_integrations"."github_disconnected_at" is null');
    expect(query.sql).toContain('"kilocode_users"."blocked_reason" = \'\'');
    expect(query.params).toContain('active');
    expect(query.params).toContain(organizationId);
    expect(query.params).toContain(integrationId);
  });

  it('requires unsuspended, valid, org-only integration and live org for unenrolled fallback', () => {
    const query = buildUnenrolledBitbucketCodeReviewQuery(db, {
      organizationId,
      integrationId,
      workspaceUuid,
      workspaceSlug: 'acme',
    }).toSQL();

    expect(query.sql).toContain('inner join "organizations"');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(query.sql).toContain('"platform_integrations"."integration_status" =');
    expect(query.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(query.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(query.sql).toContain('"platform_integrations"."github_disconnected_at" is null');
    expect(query.sql).toContain('not exists');
    expect(query.sql).toContain('"bitbucket_code_review_grants"."platform_integration_id"');
    expect(query.sql).not.toContain('revoked_at');
    expect(query.params).toContain('active');
    expect(query.params).toContain(organizationId);
    expect(query.params).toContain(integrationId);
  });

  it('admits repository-scoped reads only through the cached repository and enabled selection', () => {
    const repository = {
      repositoryUuid: '00000000-0000-4000-8000-000000000003',
      repositoryFullName: 'acme/repo',
    };
    const grant = buildBitbucketCodeReviewGrantQuery(db, {
      grantId,
      organizationId,
      kiloUserId: `bot-code-review-${organizationId}`,
      integrationId,
      workspaceUuid,
      workspaceSlug: 'acme',
      repository,
    }).toSQL();
    const unenrolled = buildUnenrolledBitbucketCodeReviewQuery(db, {
      organizationId,
      integrationId,
      workspaceUuid,
      workspaceSlug: 'acme',
      repository,
    }).toSQL();

    for (const query of [grant, unenrolled]) {
      expect(query.sql).toContain('"platform_integrations"."repositories" @>');
      expect(query.sql).toContain('exists (select 1 from "agent_configs"');
      expect(query.sql).toContain('"agent_configs"."config"->\'selected_repository_ids\' @>');
      expect(query.params).toContain(repository.repositoryUuid);
      expect(query.params).toContain(repository.repositoryFullName);
    }
  });
});
