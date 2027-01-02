import { afterEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  github_app_installations,
  github_review_repository_assignments,
  organizations,
  platform_integrations,
  type PlatformIntegration,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { assertGitHubAutomationCanBeEnabled } from './sharing-compatibility';
import {
  findGitHubRepositoryIdForReview,
  getOrganizationsInGitHubReviewFamily,
  hasGitHubReviewRepositoryAssignmentForOrganization,
  hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations,
  isOrganizationInGitHubReviewFamily,
  listGitHubReviewRepositoryAssignmentsForInstallations,
  resolveReviewRoutingIntegration,
} from './review-repository-assignments';

let nextInstallationId = 700000;

async function seedOrganization(name: string, parentOrganizationId?: string) {
  const [organization] = await db
    .insert(organizations)
    .values({
      name,
      parent_organization_id: parentOrganizationId ?? null,
    })
    .returning();
  return organization;
}

async function seedInstallation() {
  const externalId = String(nextInstallationId++);
  const [installation] = await db
    .insert(github_app_installations)
    .values({
      github_app_type: 'standard',
      installation_id: externalId,
      account_login: 'acme',
      lifecycle_state: 'active',
      sharing_mode: 'exclusive',
      repository_access: 'selected',
      repositories: [],
    })
    .returning();
  return { externalId, canonicalId: installation.id };
}

async function seedLink(input: {
  organizationId: string;
  installation: { externalId: string; canonicalId: string };
  role: 'workflow' | 'agent_only';
  integrationStatus?: string;
}) {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      owned_by_organization_id: input.organizationId,
      platform: 'github',
      integration_type: 'app',
      platform_installation_id: input.installation.externalId,
      github_app_type: 'standard',
      github_installation_id: input.installation.canonicalId,
      github_connection_role: input.role,
      integration_status: input.integrationStatus ?? 'active',
      repository_access: 'selected',
      repositories: [],
    })
    .returning();
  return integration;
}

async function seedAssignment(
  githubInstallationId: string,
  organizationId: string,
  repositoryId: number
) {
  await db.insert(github_review_repository_assignments).values({
    github_installation_id: githubInstallationId,
    organization_id: organizationId,
    repository_id: repositoryId,
    created_by: 'test',
  });
}

function createCountingClient() {
  const counts = { select: 0, execute: 0 };
  const client = {
    select: (...args: unknown[]) => {
      counts.select += 1;
      return (db.select as (...selectArgs: unknown[]) => unknown).call(db, ...args);
    },
    execute: (...args: unknown[]) => {
      counts.execute += 1;
      return (db.execute as (...executeArgs: unknown[]) => unknown).call(db, ...args);
    },
  } as unknown as typeof db;
  return { client, counts };
}

async function markOrganizationDeleted(organizationId: string) {
  await db
    .update(organizations)
    .set({ deleted_at: new Date().toISOString() })
    .where(eq(organizations.id, organizationId));
}

describe('GitHub review repository assignments', () => {
  afterEach(cleanupDbForTest);

  test('matches the organization family across hierarchy and deletion boundaries', async () => {
    const root = await seedOrganization('Review family root');
    const holder = await seedOrganization('Review family holder', root.id);
    const sibling = await seedOrganization('Review family sibling', root.id);
    const grandchild = await seedOrganization('Review family grandchild', holder.id);
    const outsider = await seedOrganization('Review family outsider');
    const installation = await seedInstallation();
    await seedLink({ organizationId: holder.id, installation, role: 'workflow' });

    await expect(
      isOrganizationInGitHubReviewFamily(installation.canonicalId, holder.id)
    ).resolves.toBe(true);
    await expect(
      isOrganizationInGitHubReviewFamily(installation.canonicalId, root.id)
    ).resolves.toBe(true);
    await expect(
      isOrganizationInGitHubReviewFamily(installation.canonicalId, sibling.id)
    ).resolves.toBe(true);
    await expect(
      isOrganizationInGitHubReviewFamily(installation.canonicalId, grandchild.id)
    ).resolves.toBe(false);
    await expect(
      isOrganizationInGitHubReviewFamily(installation.canonicalId, outsider.id)
    ).resolves.toBe(false);
    await expect(
      getOrganizationsInGitHubReviewFamily(installation.canonicalId, [
        holder.id,
        sibling.id,
        grandchild.id,
        outsider.id,
      ])
    ).resolves.toEqual(expect.arrayContaining([holder.id, sibling.id]));
    await expect(
      getOrganizationsInGitHubReviewFamily(installation.canonicalId, [
        holder.id,
        sibling.id,
        grandchild.id,
        outsider.id,
      ])
    ).resolves.not.toContain(grandchild.id);
    await expect(
      getOrganizationsInGitHubReviewFamily(installation.canonicalId, [
        holder.id,
        sibling.id,
        grandchild.id,
        outsider.id,
      ])
    ).resolves.not.toContain(outsider.id);

    await markOrganizationDeleted(sibling.id);
    await expect(
      isOrganizationInGitHubReviewFamily(installation.canonicalId, sibling.id)
    ).resolves.toBe(false);
    await expect(
      isOrganizationInGitHubReviewFamily(installation.canonicalId, holder.id)
    ).resolves.toBe(true);

    const deletedParent = await seedOrganization('Review family deleted parent');
    const holderOfDeletedParent = await seedOrganization(
      'Review family holder of deleted parent',
      deletedParent.id
    );
    const siblingOfDeletedParent = await seedOrganization(
      'Review family sibling of deleted parent',
      deletedParent.id
    );
    const childOfHolder = await seedOrganization(
      'Review family child of holder',
      holderOfDeletedParent.id
    );
    const secondInstallation = await seedInstallation();
    await seedLink({
      organizationId: holderOfDeletedParent.id,
      installation: secondInstallation,
      role: 'workflow',
    });
    await markOrganizationDeleted(deletedParent.id);

    await expect(
      isOrganizationInGitHubReviewFamily(secondInstallation.canonicalId, holderOfDeletedParent.id)
    ).resolves.toBe(true);
    await expect(
      isOrganizationInGitHubReviewFamily(secondInstallation.canonicalId, deletedParent.id)
    ).resolves.toBe(false);
    await expect(
      isOrganizationInGitHubReviewFamily(secondInstallation.canonicalId, siblingOfDeletedParent.id)
    ).resolves.toBe(false);
    await expect(
      isOrganizationInGitHubReviewFamily(secondInstallation.canonicalId, childOfHolder.id)
    ).resolves.toBe(false);

    await markOrganizationDeleted(holderOfDeletedParent.id);
    await expect(
      isOrganizationInGitHubReviewFamily(secondInstallation.canonicalId, holderOfDeletedParent.id)
    ).resolves.toBe(false);
  });

  test('resolves review routing in a single query for every routing outcome', async () => {
    const root = await seedOrganization('Routing family root');
    const holder = await seedOrganization('Routing family holder', root.id);
    const delegated = await seedOrganization('Routing family delegated', root.id);
    const outsider = await seedOrganization('Routing outsider');
    const installation = await seedInstallation();
    const workflow = await seedLink({
      organizationId: holder.id,
      installation,
      role: 'workflow',
    });
    const delegatedLink = await seedLink({
      organizationId: delegated.id,
      installation,
      role: 'agent_only',
    });
    await seedAssignment(installation.canonicalId, delegated.id, 11);
    await seedAssignment(installation.canonicalId, outsider.id, 12);
    await seedAssignment(installation.canonicalId, holder.id, 13);

    const { client, counts } = createCountingClient();

    await expect(resolveReviewRoutingIntegration(workflow, 11, client)).resolves.toMatchObject({
      status: 'assigned',
      integration: { id: delegatedLink.id, owned_by_organization_id: delegated.id },
    });
    expect(counts.select).toBe(1);
    counts.select = 0;

    await expect(resolveReviewRoutingIntegration(workflow, 12, client)).resolves.toEqual({
      status: 'unavailable',
    });
    expect(counts.select).toBe(1);
    counts.select = 0;

    await expect(resolveReviewRoutingIntegration(workflow, 13, client)).resolves.toEqual({
      status: 'workflow',
    });
    expect(counts.select).toBe(1);
    counts.select = 0;

    await expect(resolveReviewRoutingIntegration(workflow, 14, client)).resolves.toEqual({
      status: 'workflow',
    });
    expect(counts.select).toBe(1);
    counts.select = 0;

    await db
      .update(platform_integrations)
      .set({ integration_status: 'suspended' })
      .where(eq(platform_integrations.id, delegatedLink.id));
    await expect(resolveReviewRoutingIntegration(workflow, 11, client)).resolves.toEqual({
      status: 'unavailable',
    });
    expect(counts.select).toBe(1);
    counts.select = 0;

    await db
      .update(platform_integrations)
      .set({ integration_status: 'active' })
      .where(eq(platform_integrations.id, delegatedLink.id));
    await markOrganizationDeleted(holder.id);
    await expect(resolveReviewRoutingIntegration(workflow, 11, client)).resolves.toEqual({
      status: 'unavailable',
    });
    expect(counts.select).toBe(1);
  });

  test('checks delegated assignments and family membership in single queries', async () => {
    const root = await seedOrganization('Assignment family root');
    const holder = await seedOrganization('Assignment family holder', root.id);
    const delegated = await seedOrganization('Assignment family delegated', root.id);
    const outsider = await seedOrganization('Assignment outsider');
    const firstInstallation = await seedInstallation();
    const secondInstallation = await seedInstallation();
    await seedLink({
      organizationId: holder.id,
      installation: firstInstallation,
      role: 'workflow',
    });
    await seedLink({
      organizationId: holder.id,
      installation: secondInstallation,
      role: 'workflow',
    });
    await seedAssignment(firstInstallation.canonicalId, delegated.id, 5);
    await seedAssignment(firstInstallation.canonicalId, outsider.id, 6);

    const { client, counts } = createCountingClient();

    await expect(
      hasGitHubReviewRepositoryAssignmentForOrganization(
        firstInstallation.canonicalId,
        delegated.id,
        5,
        client
      )
    ).resolves.toBe(true);
    expect(counts.select).toBe(1);
    counts.select = 0;

    await expect(
      hasGitHubReviewRepositoryAssignmentForOrganization(
        firstInstallation.canonicalId,
        delegated.id,
        7,
        client
      )
    ).resolves.toBe(false);
    expect(counts.select).toBe(1);
    counts.select = 0;

    await expect(
      hasGitHubReviewRepositoryAssignmentForOrganization(
        firstInstallation.canonicalId,
        outsider.id,
        6,
        client
      )
    ).resolves.toBe(false);
    expect(counts.select).toBe(1);
    counts.select = 0;

    await expect(
      isOrganizationInGitHubReviewFamily(firstInstallation.canonicalId, delegated.id, client)
    ).resolves.toBe(true);
    expect(counts.select).toBe(1);
    counts.select = 0;

    await expect(
      hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations(
        [],
        delegated.id,
        undefined,
        client
      )
    ).resolves.toBe(false);
    expect(counts.select).toBe(0);
    expect(counts.execute).toBe(0);

    await expect(
      hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations(
        [secondInstallation.canonicalId, firstInstallation.canonicalId],
        delegated.id,
        undefined,
        client
      )
    ).resolves.toBe(true);
    expect(counts.select).toBe(1);
    counts.select = 0;

    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, delegated.id));
    await expect(
      hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations(
        [firstInstallation.canonicalId],
        delegated.id,
        undefined,
        client
      )
    ).resolves.toBe(false);
    expect(counts.select).toBe(1);
  });

  test('rejects delegated assignments, family admission, and review lookup for unhealthy workflow integrations', async () => {
    const root = await seedOrganization('Health root');
    const holder = await seedOrganization('Health holder', root.id);
    const child = await seedOrganization('Health child', root.id);
    const installation = await seedInstallation();
    const workflow = await seedLink({
      organizationId: holder.id,
      installation,
      role: 'workflow',
    });
    await seedLink({ organizationId: child.id, installation, role: 'agent_only' });
    await seedAssignment(installation.canonicalId, child.id, 9);
    await db
      .update(platform_integrations)
      .set({
        repositories: [{ id: 42, name: 'health', full_name: 'acme/health', private: false }],
      })
      .where(eq(platform_integrations.id, workflow.id));

    const reviewIntegration = {
      ...workflow,
      repositories: [],
    };

    const expectHealthy = async (healthy: boolean) => {
      await expect(
        hasGitHubReviewRepositoryAssignmentForOrganizationOnInstallations(
          [installation.canonicalId],
          child.id,
          9
        )
      ).resolves.toBe(healthy);
      await expect(
        isOrganizationInGitHubReviewFamily(installation.canonicalId, child.id)
      ).resolves.toBe(healthy);
      await expect(
        isOrganizationInGitHubReviewFamily(installation.canonicalId, holder.id)
      ).resolves.toBe(healthy);
      await expect(findGitHubRepositoryIdForReview(reviewIntegration, 'acme/health')).resolves.toBe(
        healthy ? 42 : null
      );
      if (healthy) {
        await expect(
          assertGitHubAutomationCanBeEnabled({ type: 'org', id: child.id }, db, 'code_review')
        ).resolves.toBeUndefined();
      } else {
        await expect(
          assertGitHubAutomationCanBeEnabled({ type: 'org', id: child.id }, db, 'code_review')
        ).rejects.toThrow('Agent access connections support Slack and Cloud Agent only');
      }
    };

    await expectHealthy(true);

    const unhealthyStates: Record<string, string>[] = [
      { github_disconnected_at: '2026-01-01T00:00:00Z' },
      { suspended_at: '2026-01-01T00:00:00Z' },
      { auth_invalid_at: '2026-01-01T00:00:00Z' },
      { integration_status: 'inactive' },
    ];
    for (const state of unhealthyStates) {
      await db
        .update(platform_integrations)
        .set({
          integration_status: 'active',
          suspended_at: null,
          auth_invalid_at: null,
          github_disconnected_at: null,
          ...state,
        })
        .where(eq(platform_integrations.id, workflow.id));
      await expectHealthy(false);
    }

    await db
      .update(platform_integrations)
      .set({
        integration_status: 'active',
        suspended_at: null,
        auth_invalid_at: null,
        github_disconnected_at: null,
      })
      .where(eq(platform_integrations.id, workflow.id));
    await expectHealthy(true);
  });

  test('batches delegated automation enablement checks across installations', async () => {
    const root = await seedOrganization('Enablement root');
    const holder = await seedOrganization('Enablement holder', root.id);
    const child = await seedOrganization('Enablement child', root.id);
    const firstInstallation = await seedInstallation();
    const secondInstallation = await seedInstallation();
    await seedLink({
      organizationId: holder.id,
      installation: firstInstallation,
      role: 'workflow',
    });
    await seedLink({
      organizationId: holder.id,
      installation: secondInstallation,
      role: 'workflow',
    });
    await seedLink({
      organizationId: child.id,
      installation: firstInstallation,
      role: 'agent_only',
    });
    await seedLink({
      organizationId: child.id,
      installation: secondInstallation,
      role: 'agent_only',
    });
    await seedAssignment(secondInstallation.canonicalId, child.id, 1);

    const { client, counts } = createCountingClient();
    await expect(
      assertGitHubAutomationCanBeEnabled({ type: 'org', id: child.id }, client, 'code_review')
    ).resolves.toBeUndefined();
    expect(counts.execute).toBe(1);
    expect(counts.select).toBe(2);
  });

  test('matches review repository full_name case-insensitively in cached and workflow lists', async () => {
    const organization = await seedOrganization('Case review org');
    const installation = await seedInstallation();
    const workflow = await seedLink({
      organizationId: organization.id,
      installation,
      role: 'workflow',
    });
    await db
      .update(platform_integrations)
      .set({
        repositories: [
          { id: '77', name: 'String id', full_name: 'Acme/OwnerRepo', private: false },
          { id: 0, name: 'Zero id', full_name: 'Acme/OwnerRepo', private: false },
          { id: -5, name: 'Negative id', full_name: 'Acme/OwnerRepo', private: false },
          { id: 42.5, name: 'Fractional id', full_name: 'Acme/OwnerRepo', private: false },
          { id: 77, name: 'Repo', full_name: 'Acme/OwnerRepo', private: false },
        ],
      })
      .where(eq(platform_integrations.id, workflow.id));

    const cachedIntegration = {
      ...workflow,
      repositories: [{ id: 55, name: 'Cached', full_name: 'Acme/CachedRepo', private: false }],
    };
    await expect(
      findGitHubRepositoryIdForReview(cachedIntegration, 'acme/cachedrepo')
    ).resolves.toBe(55);
    const malformedIntegration = {
      ...workflow,
      repositories: [
        { id: '55', name: 'String id', full_name: 'Acme/CachedRepo', private: false },
        { id: 0, name: 'Zero id', full_name: 'Acme/CachedRepo', private: false },
        { id: -5, name: 'Negative id', full_name: 'Acme/CachedRepo', private: false },
        { id: 42.5, name: 'Fractional id', full_name: 'Acme/CachedRepo', private: false },
        { id: 56, name: 'Missing name', full_name: undefined, private: false },
        { id: 57, name: 'Numeric name', full_name: 58, private: false },
        ...cachedIntegration.repositories,
      ],
    } as unknown as PlatformIntegration;
    await expect(
      findGitHubRepositoryIdForReview(malformedIntegration, 'acme/cachedrepo')
    ).resolves.toBe(55);
    await expect(
      findGitHubRepositoryIdForReview({ ...workflow, repositories: [] }, 'acme/OWNERREPO')
    ).resolves.toBe(77);
    await expect(
      findGitHubRepositoryIdForReview({ ...workflow, repositories: null }, 'acme/ownerRepo')
    ).resolves.toBe(77);
    await db
      .update(platform_integrations)
      .set({ repositories: null })
      .where(eq(platform_integrations.id, workflow.id));
    await expect(
      findGitHubRepositoryIdForReview({ ...workflow, repositories: [] }, 'acme/OWNERREPO')
    ).resolves.toBeNull();
  });

  test('lists assignments for multiple installations in a single query', async () => {
    const organization = await seedOrganization('Batch assignment org');
    const firstInstallation = await seedInstallation();
    const secondInstallation = await seedInstallation();
    await seedAssignment(secondInstallation.canonicalId, organization.id, 21);
    await seedAssignment(firstInstallation.canonicalId, organization.id, 22);

    const { client, counts } = createCountingClient();
    await expect(
      listGitHubReviewRepositoryAssignmentsForInstallations(
        [
          firstInstallation.canonicalId,
          secondInstallation.canonicalId,
          firstInstallation.canonicalId,
        ],
        client
      )
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          github_installation_id: firstInstallation.canonicalId,
          repository_id: 22,
          organization_id: organization.id,
        }),
        expect.objectContaining({
          github_installation_id: secondInstallation.canonicalId,
          repository_id: 21,
          organization_id: organization.id,
        }),
      ])
    );
    expect(counts.select).toBe(1);
    counts.select = 0;

    await expect(
      listGitHubReviewRepositoryAssignmentsForInstallations([], client)
    ).resolves.toEqual([]);
    expect(counts.select).toBe(0);
  });
});
