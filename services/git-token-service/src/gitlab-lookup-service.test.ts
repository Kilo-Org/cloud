import { getWorkerDb } from '@kilocode/db/client';
import { describe, expect, it } from 'vitest';
import { isValidGitLabRepositoryUrl } from '@kilocode/worker-utils/gitlab-url';
import {
  buildAuthorizedGitLabIntegrationQuery,
  matchGitLabRepositoryToIntegration,
  type AuthorizedGitLabIntegration,
} from './gitlab-lookup-service.js';

const params = { userId: 'user_123' };

function integration(
  instanceUrl = 'https://gitlab.com',
  integrationId = '123e4567-e89b-12d3-a456-426614174011'
): AuthorizedGitLabIntegration {
  return {
    integrationId,
    integrationType: 'oauth',
    accountId: '42',
    accountLogin: 'octocat',
    metadata: { gitlab_instance_url: instanceUrl },
  };
}

describe('buildAuthorizedGitLabIntegrationQuery', () => {
  const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');

  it('requires an active personal integration owned by the requesting user', () => {
    const query = buildAuthorizedGitLabIntegrationQuery(db, params).toSQL();

    expect(query.sql).toMatch(/"platform_integrations"."owned_by_user_id" = \$\d+/);
    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" is null');
    expect(query.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(query.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(query.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(query.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(query.sql).not.toContain('"organizations"."id" is not null');
    expect(query.sql).not.toMatch(/"platform_integrations"."id" = \$\d+/);
    expect(query.sql.toLowerCase()).not.toContain('limit');
    expect(query.params).toContain(params.userId);
  });

  it('resolves credentials only for an active integration', () => {
    const query = buildAuthorizedGitLabIntegrationQuery(
      db,
      params,
      '123e4567-e89b-12d3-a456-426614174011'
    ).toSQL();

    expect(query.sql).toMatch(/"platform_integrations"."integration_status" = \$\d+/);
    expect(query.params).toContain('active');
  });

  it('requires organization ownership and membership for organization integrations', () => {
    const orgId = '123e4567-e89b-12d3-a456-426614174022';
    const query = buildAuthorizedGitLabIntegrationQuery(db, { ...params, orgId }).toSQL();

    expect(query.sql).toMatch(/"platform_integrations"\."owned_by_organization_id" = \$\d+::uuid/);
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(query.sql).toContain('left join "organizations"');
    expect(query.sql).toContain('"organizations"."id" is not null');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"platform_integrations"."suspended_at" is null');
    expect(query.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    expect(query.sql).toMatch(/"organization_memberships"\."id" is not null/);
    expect(query.params).toContain(orgId);
    expect(query.params).toContain(params.userId);
  });

  it('rejects soft-deleted organizations, suspended integrations, and auth-invalid integrations', () => {
    const orgId = '123e4567-e89b-12d3-a456-426614174022';
    const orgQuery = buildAuthorizedGitLabIntegrationQuery(db, { ...params, orgId }).toSQL();
    const personalQuery = buildAuthorizedGitLabIntegrationQuery(db, params).toSQL();

    expect(orgQuery.sql).toContain('"organizations"."id" is not null');
    expect(orgQuery.sql).toContain('"organizations"."deleted_at" is null');
    for (const query of [orgQuery, personalQuery]) {
      expect(query.sql).toContain('"platform_integrations"."suspended_at" is null');
      expect(query.sql).toContain('"platform_integrations"."auth_invalid_at" is null');
    }
  });

  it('filters a pinned integration while retaining requester ownership', () => {
    const integrationId = '123e4567-e89b-12d3-a456-426614174011';
    const query = buildAuthorizedGitLabIntegrationQuery(db, params, integrationId).toSQL();

    expect(query.sql).toMatch(/"platform_integrations"\."id" = \$\d+/);
    expect(query.sql).toMatch(/"platform_integrations"\."owned_by_user_id" = \$\d+/);
    expect(query.params).toContain(integrationId);
    expect(query.params).toContain(params.userId);
  });
});

describe('matchGitLabRepositoryToIntegration', () => {
  it('extracts a GitLab.com project path', () => {
    expect(
      matchGitLabRepositoryToIntegration('https://gitlab.com/acme/repo.git', integration())
    ).toMatchObject({ instanceUrl: 'https://gitlab.com', projectPath: 'acme/repo' });
  });

  it('extracts a project path below a self-hosted instance base path', () => {
    expect(
      matchGitLabRepositoryToIntegration(
        'https://gitlab.example.com:8443/gitlab/platform/backend.git',
        integration('https://gitlab.example.com:8443/gitlab/')
      )
    ).toMatchObject({
      instanceUrl: 'https://gitlab.example.com:8443/gitlab',
      projectPath: 'platform/backend',
    });
    expect(
      matchGitLabRepositoryToIntegration(
        'https://gitlab.example.com:8443/gitlab//platform/backend.git',
        integration('https://gitlab.example.com:8443/gitlab/')
      )
    ).toMatchObject({
      instanceUrl: 'https://gitlab.example.com:8443/gitlab',
      projectPath: 'platform/backend',
    });
    expect(
      matchGitLabRepositoryToIntegration(
        'https://gitlab.example.com:8443/gitlab/platform//backend.git',
        integration('https://gitlab.example.com:8443/gitlab/')
      )
    ).toBeNull();
  });

  it('does not match another instance or a base-path prefix collision', () => {
    expect(
      matchGitLabRepositoryToIntegration(
        'https://gitlab-b.example.com/acme/repo.git',
        integration('https://gitlab-a.example.com')
      )
    ).toBeNull();
    expect(
      matchGitLabRepositoryToIntegration(
        'https://gitlab.example.com/gitlab-other/acme/repo.git',
        integration('https://gitlab.example.com/gitlab')
      )
    ).toBeNull();
  });

  it('rejects malformed, credential-bearing, and UI repository URLs', () => {
    expect(isValidGitLabRepositoryUrl('not a url')).toBe(false);
    expect(
      matchGitLabRepositoryToIntegration('https://token@gitlab.com/acme/repo.git', integration())
    ).toBeNull();
    expect(
      matchGitLabRepositoryToIntegration(
        'https://gitlab.com/acme/repo/-/merge_requests/1',
        integration()
      )
    ).toBeNull();
  });
});
