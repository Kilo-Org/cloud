import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  github_app_installations,
  github_review_repository_assignments,
  kilocode_users,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import {
  assertGitHubInstallationRuntimeAuthorized,
  filterAuthorizedGitHubInstallationIntegrationIds,
  GitHubRuntimeAuthorizationError,
} from './runtime-authorization';

const installationId = '880321';

describe('GitHub installation runtime authorization', () => {
  afterEach(async () => {
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
    await cleanupDbForTest();
  });

  async function seedPersonalWorkflowAssociation(ownerUserId: string) {
    const [installation] = await db
      .insert(github_app_installations)
      .values({
        github_app_type: 'standard',
        installation_id: installationId,
        account_login: 'acme',
        lifecycle_state: 'active',
        sharing_mode: 'exclusive',
        repository_access: 'selected',
        repositories: [{ id: 1, name: 'repo', full_name: 'acme/repo', private: true }],
        permissions: { contents: 'write', pull_requests: 'write' },
      })
      .returning();
    await db.insert(platform_integrations).values({
      owned_by_user_id: ownerUserId,
      platform: 'github',
      integration_type: 'app',
      platform_installation_id: installationId,
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_installation_id: installation.id,
      github_connection_role: 'workflow',
      integration_status: 'active',
    });
  }

  it('admits an association whose personal owner account is available', async () => {
    const owner = await insertTestUser();
    await seedPersonalWorkflowAssociation(owner.id);

    await expect(
      assertGitHubInstallationRuntimeAuthorized(installationId, 'standard')
    ).resolves.toBeUndefined();
  });

  it('refuses an association whose personal owner account is unavailable', async () => {
    const owner = await insertTestUser();
    await seedPersonalWorkflowAssociation(owner.id);
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, owner.id));

    await expect(
      assertGitHubInstallationRuntimeAuthorized(installationId, 'standard')
    ).rejects.toMatchObject({ reason: 'blocked_personal_owner' });
    await expect(
      assertGitHubInstallationRuntimeAuthorized(installationId, 'standard')
    ).rejects.toBeInstanceOf(GitHubRuntimeAuthorizationError);
  });

  it('admits an agent-only association while its owner remains in the holder family', async () => {
    const owner = await insertTestUser();
    const root = await createTestOrganization('Runtime shared root', owner.id, 0);
    const holder = await createTestOrganization('Runtime shared holder', owner.id, 0);
    const member = await createTestOrganization('Runtime shared member', owner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: root.id })
      .where(inArray(organizations.id, [holder.id, member.id]));
    const { workflowLink, memberLink } = await seedSharedAssociation({
      installationId: '880322',
      holderOrganizationId: holder.id,
      memberOrganizationId: member.id,
    });

    await expect(
      assertGitHubInstallationRuntimeAuthorized('880322', 'standard', memberLink.id, 'agent')
    ).resolves.toBeUndefined();
    await expect(
      assertGitHubInstallationRuntimeAuthorized('880322', 'standard', memberLink.id, 'management')
    ).resolves.toBeUndefined();
    await expect(
      assertGitHubInstallationRuntimeAuthorized('880322', 'standard', workflowLink.id)
    ).resolves.toBeUndefined();
    await expect(
      filterAuthorizedGitHubInstallationIntegrationIds('880322', 'standard', [
        memberLink.id,
        workflowLink.id,
      ])
    ).resolves.toEqual([memberLink.id, workflowLink.id]);
  });

  it('rejects agent-only access once the workflow holder leaves the family except for allowlisted owners', async () => {
    const owner = await insertTestUser();
    const root = await createTestOrganization('Runtime departed root', owner.id, 0);
    const holder = await createTestOrganization('Runtime departed holder', owner.id, 0);
    const member = await createTestOrganization('Runtime departed member', owner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: root.id })
      .where(inArray(organizations.id, [holder.id, member.id]));
    const { workflowLink, memberLink } = await seedSharedAssociation({
      installationId: '880323',
      holderOrganizationId: holder.id,
      memberOrganizationId: member.id,
    });

    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(eq(organizations.id, holder.id));

    for (const purpose of ['agent', 'management'] as const) {
      await expect(
        assertGitHubInstallationRuntimeAuthorized('880323', 'standard', memberLink.id, purpose)
      ).rejects.toMatchObject({ reason: 'sharing_not_allowed' });
    }
    await expect(
      filterAuthorizedGitHubInstallationIntegrationIds('880323', 'standard', [memberLink.id])
    ).resolves.toEqual([]);
    await expect(
      assertGitHubInstallationRuntimeAuthorized('880323', 'standard', workflowLink.id)
    ).resolves.toBeUndefined();

    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = member.id;
    await expect(
      assertGitHubInstallationRuntimeAuthorized('880323', 'standard', memberLink.id, 'agent')
    ).resolves.toBeUndefined();
    await expect(
      assertGitHubInstallationRuntimeAuthorized('880323', 'standard', memberLink.id, 'management')
    ).resolves.toBeUndefined();
    await expect(
      filterAuthorizedGitHubInstallationIntegrationIds('880323', 'standard', [memberLink.id])
    ).resolves.toEqual([memberLink.id]);
  });

  it('keeps delegated Code Review access inside the holder family', async () => {
    const owner = await insertTestUser();
    const root = await createTestOrganization('Runtime review root', owner.id, 0);
    const holder = await createTestOrganization('Runtime review holder', owner.id, 0);
    const member = await createTestOrganization('Runtime review member', owner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: root.id })
      .where(inArray(organizations.id, [holder.id, member.id]));
    const { canonical, memberLink } = await seedSharedAssociation({
      installationId: '880324',
      holderOrganizationId: holder.id,
      memberOrganizationId: member.id,
    });
    await db.insert(github_review_repository_assignments).values({
      github_installation_id: canonical.id,
      repository_id: 91,
      organization_id: member.id,
      created_by: owner.id,
    });

    await expect(
      assertGitHubInstallationRuntimeAuthorized(
        '880324',
        'standard',
        memberLink.id,
        'code_review',
        91
      )
    ).resolves.toBeUndefined();
  });
});

async function seedSharedAssociation(input: {
  installationId: string;
  holderOrganizationId: string;
  memberOrganizationId: string;
}) {
  const [canonical] = await db
    .insert(github_app_installations)
    .values({
      github_app_type: 'standard',
      installation_id: input.installationId,
      account_login: 'acme',
      lifecycle_state: 'active',
      sharing_mode: 'exclusive',
      repository_access: 'selected',
      repositories: [{ id: 91, name: 'repo', full_name: 'acme/repo', private: true }],
      permissions: { contents: 'write', pull_requests: 'write' },
    })
    .returning();
  const [workflowLink] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: input.holderOrganizationId,
      platform: 'github',
      integration_type: 'app',
      platform_installation_id: input.installationId,
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_installation_id: canonical.id,
      github_connection_role: 'workflow',
      integration_status: 'active',
      repositories: [{ id: 91, name: 'repo', full_name: 'acme/repo', private: true }],
    })
    .returning();
  const [memberLink] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: input.memberOrganizationId,
      platform: 'github',
      integration_type: 'app',
      platform_installation_id: input.installationId,
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_installation_id: canonical.id,
      github_connection_role: 'agent_only',
      integration_status: 'active',
      repositories: [{ id: 91, name: 'repo', full_name: 'acme/repo', private: true }],
    })
    .returning();
  return { canonical, workflowLink, memberLink };
}
