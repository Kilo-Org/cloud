import { getWorkerDb } from '@kilocode/db/client';
import {
  github_app_installations,
  github_review_repository_assignments,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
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
const organizationIds = [crypto.randomUUID(), crypto.randomUUID()];
const assignmentIds: string[] = [];
const integrationIds: string[] = [];
const installationIds: string[] = [];
let db: ReturnType<typeof getWorkerDb>;
let sharedIntegrationId: string;
let otherOrganizationIntegrationId: string;
let workflowIntegrationId: string;
let sharedInstallationId: string;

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
    await db
      .insert(organizations)
      .values(organizationIds.map((id, index) => ({ id, name: `review-assignment-${index}` })));
    sharedInstallationId = await insertInstallation();
    const workflowInstallationId = await insertInstallation();
    const [sharedInstallation] = await db
      .select({ installationId: github_app_installations.installation_id })
      .from(github_app_installations)
      .where(eq(github_app_installations.id, sharedInstallationId));
    const [workflowInstallation] = await db
      .select({ installationId: github_app_installations.installation_id })
      .from(github_app_installations)
      .where(eq(github_app_installations.id, workflowInstallationId));
    sharedIntegrationId = await insertIntegration({
      organizationId: organizationIds[0],
      installationId: sharedInstallationId,
      role: 'agent_only',
      installationIdText: sharedInstallation.installationId,
    });
    workflowIntegrationId = await insertIntegration({
      organizationId: organizationIds[0],
      installationId: workflowInstallationId,
      role: 'workflow',
      installationIdText: workflowInstallation.installationId,
    });
    otherOrganizationIntegrationId = await insertIntegration({
      organizationId: organizationIds[1],
      installationId: sharedInstallationId,
      role: 'agent_only',
      installationIdText: sharedInstallation.installationId,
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
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
  });

  it('authorizes the organization the repository is assigned to', async () => {
    await assign({
      installationId: sharedInstallationId,
      organizationId: organizationIds[0],
      repositoryId,
    });
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: organizationIds[0],
        expectedIntegrationId: sharedIntegrationId,
        repositoryId,
      })
    ).resolves.toBeUndefined();
  });

  it('refuses a repository that is not assigned', async () => {
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: organizationIds[0],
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
      organizationId: organizationIds[1],
      repositoryId,
    });
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: organizationIds[0],
        expectedIntegrationId: sharedIntegrationId,
        repositoryId,
      })
    ).rejects.toMatchObject({ reason: 'assignment_missing' });
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: organizationIds[1],
        expectedIntegrationId: otherOrganizationIntegrationId,
        repositoryId,
      })
    ).resolves.toBeUndefined();
  });

  it('keeps the workflow role independent of an assignment', async () => {
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: organizationIds[0],
        expectedIntegrationId: workflowIntegrationId,
        repositoryId: otherRepositoryId,
      })
    ).resolves.toBeUndefined();
  });

  it('refuses a missing repository ID', async () => {
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: organizationIds[0],
        expectedIntegrationId: sharedIntegrationId,
        repositoryId: undefined,
      })
    ).rejects.toMatchObject({ reason: 'repository_missing' });
  });

  it('refuses an association that another organization owns', async () => {
    await expect(
      assertDelegatedReviewRepositoryAssigned(db, {
        organizationId: organizationIds[1],
        expectedIntegrationId: sharedIntegrationId,
        repositoryId,
      })
    ).rejects.toMatchObject({ reason: 'association_unavailable' });
  });
});
