import { getWorkerDb } from '@kilocode/db/client';
import {
  github_app_installations,
  github_review_repository_assignments,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertDelegatedReviewRepositoryAssigned } from '../../src/session/review-repository-assignment.js';

function connectionString(): string {
  const value = process.env.POSTGRES_URL;
  if (!value || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(value).hostname)) {
    throw new Error('Set POSTGRES_URL to a migrated local database');
  }
  return value;
}

const repositoryId = 5150;
const otherRepositoryId = 5151;
const familyRepositoryId = 5152;
const siblingRepositoryId = 5153;
const organizationIds: string[] = [];
const assignmentIds: string[] = [];
const integrationIds: string[] = [];
const installationIds: string[] = [];
let db: ReturnType<typeof getWorkerDb>;
let holderOrganizationId: string;
let reviewOrganizationId: string;
let otherOrganizationId: string;
let sharedIntegrationId: string;
let otherOrganizationIntegrationId: string;
let workflowIntegrationId: string;
let sharedInstallationId: string;

async function insertOrganization(input: {
  name: string;
  parentOrganizationId?: string;
}): Promise<string> {
  const [organization] = await db
    .insert(organizations)
    .values({
      name: input.name,
      parent_organization_id: input.parentOrganizationId ?? null,
    })
    .returning({ id: organizations.id });
  organizationIds.push(organization.id);
  return organization.id;
}

async function insertInstallation(): Promise<string> {
  const [installation] = await db
    .insert(github_app_installations)
    .values({
      github_app_type: 'standard',
      installation_id: `${Date.now()}${Math.floor(Math.random() * 1_000_000)}${installationIds.length}`,
      account_login: 'acme',
      account_type: 'Organization',
      lifecycle_state: 'active',
      sharing_mode: 'web_cloud_agent',
    })
    .returning({ id: github_app_installations.id });
  installationIds.push(installation.id);
  return installation.id;
}

async function installationIdText(installationId: string): Promise<string> {
  const [installation] = await db
    .select({ installationId: github_app_installations.installation_id })
    .from(github_app_installations)
    .where(eq(github_app_installations.id, installationId));
  return installation.installationId;
}

async function insertIntegration(input: {
  organizationId: string;
  installationId?: string;
  role: 'workflow' | 'agent_only';
  installationIdText: string;
}): Promise<string> {
  const [integration] = await db
    .insert(platform_integrations)
    .values({
      platform: 'github',
      integration_type: 'app',
      owned_by_organization_id: input.organizationId,
      platform_installation_id: input.installationIdText,
      ...(input.installationId === undefined
        ? {}
        : { github_installation_id: input.installationId }),
      github_connection_role: input.role,
      integration_status: 'active',
      repository_access: 'all',
    })
    .returning({ id: platform_integrations.id });
  integrationIds.push(integration.id);
  return integration.id;
}

async function assign(input: {
  installationId: string;
  organizationId: string;
  repositoryId: number;
}): Promise<void> {
  const [assignment] = await db
    .insert(github_review_repository_assignments)
    .values({
      github_installation_id: input.installationId,
      organization_id: input.organizationId,
      repository_id: input.repositoryId,
      created_by: 'fixture',
    })
    .returning({ id: github_review_repository_assignments.id });
  assignmentIds.push(assignment.id);
}

describe('delegated review repository assignment', () => {
  beforeAll(async () => {
    db = getWorkerDb(connectionString());
    // The shared installation's workflow holder owns the review organizations' family:
    // both review organizations are live children of the holder.
    holderOrganizationId = await insertOrganization({ name: 'review-assignment-holder' });
    reviewOrganizationId = await insertOrganization({
      name: 'review-assignment-0',
      parentOrganizationId: holderOrganizationId,
    });
    otherOrganizationId = await insertOrganization({
      name: 'review-assignment-1',
      parentOrganizationId: holderOrganizationId,
    });
    sharedInstallationId = await insertInstallation();
    const workflowInstallationId = await insertInstallation();
    const sharedInstallationText = await installationIdText(sharedInstallationId);
    const workflowInstallationText = await installationIdText(workflowInstallationId);
    await insertIntegration({
      organizationId: holderOrganizationId,
      installationId: sharedInstallationId,
      role: 'workflow',
      installationIdText: sharedInstallationText,
    });
    sharedIntegrationId = await insertIntegration({
      organizationId: reviewOrganizationId,
      installationId: sharedInstallationId,
      role: 'agent_only',
      installationIdText: sharedInstallationText,
    });
    workflowIntegrationId = await insertIntegration({
      organizationId: reviewOrganizationId,
      installationId: workflowInstallationId,
      role: 'workflow',
      installationIdText: workflowInstallationText,
    });
    otherOrganizationIntegrationId = await insertIntegration({
      organizationId: otherOrganizationId,
      installationId: sharedInstallationId,
      role: 'agent_only',
      installationIdText: sharedInstallationText,
    });
  });

  afterAll(async () => {
    // `db` exists only when beforeAll reached the connection; a setup failure must not be
    // masked by a TypeError from cleanup.
    if (!db) return;
    if (assignmentIds.length > 0) {
      await db
        .delete(github_review_repository_assignments)
        .where(inArray(github_review_repository_assignments.id, assignmentIds));
    }
    if (integrationIds.length > 0) {
      await db
        .delete(platform_integrations)
        .where(inArray(platform_integrations.id, integrationIds));
    }
    if (installationIds.length > 0) {
      await db
        .delete(github_app_installations)
        .where(inArray(github_app_installations.id, installationIds));
    }
    if (organizationIds.length > 0) {
      // The parent link is restricted, so detach the family before deleting the rows.
      await db
        .update(organizations)
        .set({ parent_organization_id: null })
        .where(inArray(organizations.id, organizationIds));
      await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    }
  });

  it('authorizes the organization the repository is assigned to', async () => {
    await assign({
      installationId: sharedInstallationId,
      organizationId: reviewOrganizationId,
      repositoryId,
    });
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: reviewOrganizationId,
        expectedIntegrationId: sharedIntegrationId,
        repositoryId,
      })
    ).resolves.toBeUndefined();
  });

  it('refuses a repository that is not assigned', async () => {
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: reviewOrganizationId,
        expectedIntegrationId: sharedIntegrationId,
        repositoryId: otherRepositoryId,
      })
    ).rejects.toMatchObject({ reason: 'assignment_missing' });
  });

  it('refuses the former organization after the assignment moves to another organization', async () => {
    const moved = assignmentIds.splice(0);
    if (moved.length > 0) {
      await db
        .delete(github_review_repository_assignments)
        .where(inArray(github_review_repository_assignments.id, moved));
    }
    await assign({
      installationId: sharedInstallationId,
      organizationId: otherOrganizationId,
      repositoryId,
    });
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: reviewOrganizationId,
        expectedIntegrationId: sharedIntegrationId,
        repositoryId,
      })
    ).rejects.toMatchObject({ reason: 'assignment_missing' });
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: otherOrganizationId,
        expectedIntegrationId: otherOrganizationIntegrationId,
        repositoryId,
      })
    ).resolves.toBeUndefined();
  });

  it('refuses a sibling while its workflow holder organization is soft-deleted', async () => {
    const installationId = await insertInstallation();
    const installationText = await installationIdText(installationId);
    const deletedHolderOrganizationId = await insertOrganization({ name: 'deleted-holder' });
    const siblingOrganizationId = await insertOrganization({
      name: 'deleted-holder-sibling',
      parentOrganizationId: deletedHolderOrganizationId,
    });
    await insertIntegration({
      organizationId: deletedHolderOrganizationId,
      installationId,
      role: 'workflow',
      installationIdText: installationText,
    });
    const siblingIntegrationId = await insertIntegration({
      organizationId: siblingOrganizationId,
      installationId,
      role: 'agent_only',
      installationIdText: installationText,
    });
    await assign({
      installationId,
      organizationId: siblingOrganizationId,
      repositoryId: familyRepositoryId,
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deletedHolderOrganizationId));

    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: siblingOrganizationId,
        expectedIntegrationId: siblingIntegrationId,
        repositoryId: familyRepositoryId,
      })
    ).rejects.toMatchObject({ reason: 'holder_unavailable' });
  });

  it('refuses an organization outside the workflow holder family', async () => {
    const installationId = await insertInstallation();
    const installationText = await installationIdText(installationId);
    const familyHolderOrganizationId = await insertOrganization({ name: 'family-holder' });
    const outsideOrganizationId = await insertOrganization({ name: 'outside-family' });
    await insertIntegration({
      organizationId: familyHolderOrganizationId,
      installationId,
      role: 'workflow',
      installationIdText: installationText,
    });
    const outsideIntegrationId = await insertIntegration({
      organizationId: outsideOrganizationId,
      installationId,
      role: 'agent_only',
      installationIdText: installationText,
    });
    await assign({
      installationId,
      organizationId: outsideOrganizationId,
      repositoryId: familyRepositoryId,
    });

    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: outsideOrganizationId,
        expectedIntegrationId: outsideIntegrationId,
        repositoryId: familyRepositoryId,
      })
    ).rejects.toMatchObject({ reason: 'not_in_review_family' });
  });

  it('authorizes a sibling of the workflow holder and refuses it after the holder is soft-deleted', async () => {
    const installationId = await insertInstallation();
    const installationText = await installationIdText(installationId);
    const parentOrganizationId = await insertOrganization({ name: 'sibling-parent' });
    const siblingHolderOrganizationId = await insertOrganization({
      name: 'sibling-holder',
      parentOrganizationId,
    });
    const siblingDelegateOrganizationId = await insertOrganization({
      name: 'sibling-delegate',
      parentOrganizationId,
    });
    await insertIntegration({
      organizationId: siblingHolderOrganizationId,
      installationId,
      role: 'workflow',
      installationIdText: installationText,
    });
    const delegateIntegrationId = await insertIntegration({
      organizationId: siblingDelegateOrganizationId,
      installationId,
      role: 'agent_only',
      installationIdText: installationText,
    });
    await assign({
      installationId,
      organizationId: siblingDelegateOrganizationId,
      repositoryId: siblingRepositoryId,
    });

    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: siblingDelegateOrganizationId,
        expectedIntegrationId: delegateIntegrationId,
        repositoryId: siblingRepositoryId,
      })
    ).resolves.toBeUndefined();

    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, siblingHolderOrganizationId));

    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: siblingDelegateOrganizationId,
        expectedIntegrationId: delegateIntegrationId,
        repositoryId: siblingRepositoryId,
      })
    ).rejects.toMatchObject({ reason: 'holder_unavailable' });

    // The delegate's assignment and association remain: only the holder rule refused it.
    const [assignment] = await db
      .select({ id: github_review_repository_assignments.id })
      .from(github_review_repository_assignments)
      .where(
        and(
          eq(github_review_repository_assignments.github_installation_id, installationId),
          eq(github_review_repository_assignments.organization_id, siblingDelegateOrganizationId),
          eq(github_review_repository_assignments.repository_id, siblingRepositoryId)
        )
      );
    expect(assignment).toBeDefined();
    const [association] = await db
      .select({ role: platform_integrations.github_connection_role })
      .from(platform_integrations)
      .where(eq(platform_integrations.id, delegateIntegrationId));
    expect(association).toMatchObject({ role: 'agent_only' });
  });

  it('keeps the workflow role independent of an assignment', async () => {
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: reviewOrganizationId,
        expectedIntegrationId: workflowIntegrationId,
        repositoryId: otherRepositoryId,
      })
    ).resolves.toBeUndefined();
  });

  it('refuses a missing repository ID', async () => {
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: reviewOrganizationId,
        expectedIntegrationId: sharedIntegrationId,
        repositoryId: undefined,
      })
    ).rejects.toMatchObject({ reason: 'repository_missing' });
  });

  it('refuses an association that another organization owns', async () => {
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: otherOrganizationId,
        expectedIntegrationId: sharedIntegrationId,
        repositoryId,
      })
    ).rejects.toMatchObject({ reason: 'association_unavailable' });
  });
});
