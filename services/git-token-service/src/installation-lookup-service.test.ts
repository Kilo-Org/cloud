import { describe, expect, it } from 'vitest';
import { getWorkerDb } from '@kilocode/db/client';
import {
  buildActiveAssociationByIdQuery,
  buildInstallationLookupQuery,
  buildInstallationRefreshCandidatesQuery,
  buildManagedInstallationLookupQuery,
} from './installation-lookup-service.js';

const params = {
  githubRepo: 'renamed-owner/repository',
  userId: 'user-1',
  orgId: '00000000-0000-4000-8000-000000000001',
};

function buildQuery() {
  const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
  return buildInstallationLookupQuery(db, params).toSQL();
}

describe('buildInstallationLookupQuery', () => {
  it('requires the current repository owner to match installation account metadata', () => {
    const query = buildQuery();

    expect(query.sql).toContain(
      'lower(COALESCE("github_app_installations"."account_login", "platform_integrations"."platform_account_login")) ='
    );
    expect(query.params).toContain('renamed-owner');
  });

  it('retains tenant authorization and fail-closed query guards', () => {
    const query = buildQuery();

    expect(query.sql).toContain('"platform_integrations"."platform_installation_id" is not null');
    expect(query.sql).toContain('"platform_integrations"."github_disconnected_at" is null');
    expect(query.sql).toContain('"github_app_installations"."lifecycle_state" =');
    expect(query.sql).toContain('"github_app_installations"."deleted_at" is null');
    expect(query.sql).toContain('"github_app_installations"."auth_invalid_at" is null');
    expect(query.sql).toContain('left join "github_app_installations"');
    expect(query.sql).toContain('COALESCE("github_app_installations"."installation_id"');
    expect(query.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(query.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.sql).toContain('"organization_memberships"."kilo_user_id" =');
    expect(query.sql).toContain('"organization_memberships"."id" is not null');
    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" =');
    expect(query.params.filter(param => param === 'user-1')).toHaveLength(4);
    expect(query.params).toContain('00000000-0000-4000-8000-000000000001');
    expect(query.params).toContain(2);
    expect(query.params).toContain('workflow');
    expect(query.params).not.toContain('agent_only');
  });

  it('requires current membership for every organization-scoped credential candidate', () => {
    const query = buildQuery();

    expect(query.sql).toContain('exists (select');
    expect(query.sql).toContain('inner join "organizations"');
    expect(query.params.filter(param => param === params.orgId)).toHaveLength(2);
    expect(query.params.filter(param => param === params.userId)).toHaveLength(4);
  });

  it('loads up to ten authorized repair candidates without relying on stale account login metadata', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    const query = buildInstallationRefreshCandidatesQuery(db, params).toSQL();

    expect(query.params).not.toContain('renamed-owner');
    expect(query.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(query.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(query.sql).toContain('"organization_memberships"."id" is not null');
    expect(query.params).toContain(10);
  });

  it('keeps the workflow integration pin and organization membership when repairing a login', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    const expectedIntegrationId = '00000000-0000-4000-8000-000000000002';
    const query = buildInstallationRefreshCandidatesQuery(
      db,
      { ...params, expectedIntegrationId, accessPurpose: 'workflow' },
      'managed'
    ).toSQL();

    expect(query.sql).toContain('"platform_integrations"."id" =');
    expect(query.sql).toContain('"organization_memberships"."id" is not null');
    expect(query.params).toContain(expectedIntegrationId);
    expect(query.params).toContain(params.orgId);
    expect(query.params).not.toContain('renamed-owner');
    expect(query.params).not.toContain('agent_only');
  });

  it('uses a supplied integration ID as an exact organization authorization fence', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    const expectedIntegrationId = '00000000-0000-4000-8000-000000000002';
    const query = buildManagedInstallationLookupQuery(db, {
      ...params,
      expectedIntegrationId,
    }).toSQL();

    expect(query.sql).toContain('"platform_integrations"."id" =');
    expect(query.params).not.toContain('exclusive');
    expect(query.sql).toContain('"platform_integrations"."integration_status" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(query.sql).toContain('"organization_memberships"."id" is not null');
    expect(query.sql).not.toContain('"platform_integrations"."owned_by_user_id" =');
    expect(query.params).toContain(expectedIntegrationId);
    expect(query.params).toContain(params.orgId);
    expect(query.params).toContain('renamed-owner');
    expect(query.params).toContain(1);
  });

  it('requires workflow authority for managed lookups without an exact association ID', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    const query = buildManagedInstallationLookupQuery(db, params).toSQL();

    expect(query.params).toContain('workflow');
    expect(query.params).not.toContain('agent_only');
  });

  it('excludes personal installations from unpinned managed org lookups and login repairs', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    for (const query of [
      buildManagedInstallationLookupQuery(db, params),
      buildInstallationRefreshCandidatesQuery(db, params, 'managed'),
    ]) {
      const { sql, params: values } = query.toSQL();
      expect(sql).toContain('"platform_integrations"."owned_by_organization_id" =');
      expect(sql).toContain('"platform_integrations"."owned_by_user_id" is null');
      expect(sql).not.toContain('"platform_integrations"."owned_by_user_id" =');
      expect(values).toContain(params.orgId);
    }
  });

  it('only admits agent-only associations for an exact, trusted managed purpose', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    const agent = {
      ...params,
      accessPurpose: 'agent' as const,
      expectedIntegrationId: '00000000-0000-4000-8000-000000000002',
    };
    expect(buildManagedInstallationLookupQuery(db, agent).toSQL().params).toContain('agent_only');
    expect(buildInstallationLookupQuery(db, agent).toSQL().params).not.toContain('agent_only');
    expect(
      buildManagedInstallationLookupQuery(db, {
        ...agent,
        expectedIntegrationId: undefined,
      }).toSQL().params
    ).not.toContain('agent_only');
    expect(
      buildManagedInstallationLookupQuery(db, { ...agent, accessPurpose: 'workflow' }).toSQL()
        .params
    ).not.toContain('agent_only');
  });

  it('uses a supplied integration ID as an exact personal authorization fence', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    const expectedIntegrationId = '00000000-0000-4000-8000-000000000002';
    const query = buildManagedInstallationLookupQuery(db, {
      githubRepo: params.githubRepo,
      userId: params.userId,
      expectedIntegrationId,
    }).toSQL();

    expect(query.sql).toContain('"platform_integrations"."id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_user_id" =');
    expect(query.sql).toContain('"platform_integrations"."owned_by_organization_id" is null');
    expect(query.params).toContain(expectedIntegrationId);
    expect(query.params).toContain(params.userId);
    expect(query.params).toContain(1);
  });

  it('enforces live requester account and non-deleted org in findActiveAssociationById for both personal and org owners', () => {
    const db = getWorkerDb('postgres://unused:unused@localhost:0/unused');
    const integrationId = '00000000-0000-4000-8000-000000000002';

    const orgQuery = buildActiveAssociationByIdQuery(db, integrationId, {
      userId: params.userId,
      orgId: params.orgId,
    }).toSQL();
    expect(orgQuery.sql).toContain('inner join "kilocode_users"');
    expect(orgQuery.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(orgQuery.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(orgQuery.sql).toContain('inner join "organizations"');
    expect(orgQuery.sql).toContain('"organizations"."deleted_at" is null');
    expect(orgQuery.sql).toContain('"platform_integrations"."owned_by_user_id" is null');
    expect(orgQuery.params).toContain(params.userId);
    expect(orgQuery.params).toContain(params.orgId);

    const personalQuery = buildActiveAssociationByIdQuery(db, integrationId, {
      userId: params.userId,
    }).toSQL();
    expect(personalQuery.sql).toContain('inner join "kilocode_users"');
    expect(personalQuery.sql).toContain('"kilocode_users"."blocked_at" is null');
    expect(personalQuery.sql).toContain('"kilocode_users"."blocked_reason" is null');
    expect(personalQuery.sql).toContain(
      '"platform_integrations"."owned_by_organization_id" is null'
    );
    expect(personalQuery.params).toContain(params.userId);
  });
});
