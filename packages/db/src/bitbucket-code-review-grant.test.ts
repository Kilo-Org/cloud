import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';

import { bitbucketCodeReviewIntegrationAdmissionSql } from './bitbucket-code-review-grant';

const dialect = new PgDialect();
const organizationId = '00000000-0000-4000-8000-000000000001';
const workspaceUuid = '00000000-0000-4000-8000-000000000002';

describe('bitbucketCodeReviewIntegrationAdmissionSql', () => {
  it('enforces org-owned, active, healthy workspace integration admission', () => {
    const query = dialect.sqlToQuery(
      bitbucketCodeReviewIntegrationAdmissionSql({
        organizationId,
        workspaceUuid,
        workspaceSlug: 'acme',
      })
    );

    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(query.sql).toContain('"platform_integrations"."platform" =');
    expect(query.sql).toContain('"platform_integrations"."integration_type" =');
    expect(query.sql).toContain('"platform_integrations"."integration_status" =');
    expect(query.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(query.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(query.sql).toContain('"platform_integrations"."github_disconnected_at" is null');
    expect(query.sql).toContain('"platform_integrations"."platform_account_id" =');
    expect(query.sql).toContain('"platform_integrations"."platform_account_login" =');
    expect(query.sql).not.toContain('"platform_integrations"."repositories" @>');
    expect(query.sql).not.toContain('agent_configs');
    expect(query.params).toContain(organizationId);
    expect(query.params).toContain(workspaceUuid);
    expect(query.params).toContain('workspace_access_token');
    expect(query.params).toContain('active');
  });

  it('adds repository cache containment and enabled reviewer selection for repository reads', () => {
    const query = dialect.sqlToQuery(
      bitbucketCodeReviewIntegrationAdmissionSql({
        organizationId,
        workspaceUuid,
        workspaceSlug: 'acme',
        repository: {
          repositoryUuid: '00000000-0000-4000-8000-000000000003',
          repositoryFullName: 'acme/repo',
        },
      })
    );

    expect(query.sql).toContain('"platform_integrations"."repositories" @>');
    expect(query.sql).toContain('exists (select 1 from "agent_configs"');
    expect(query.sql).toContain('"agent_configs"."owned_by_organization_id" =');
    expect(query.sql).toContain('"agent_configs"."agent_type" =');
    expect(query.sql).toContain('"agent_configs"."platform" =');
    expect(query.sql).toContain('"agent_configs"."is_enabled" =');
    expect(query.sql).toContain('"agent_configs"."config"->\'selected_repository_ids\' @>');
  });
});
