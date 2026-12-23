import { afterEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  github_app_installations,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { disconnectLeavingFamilyReviewLinks } from './review-family-cleanup';

let nextInstallationId = 710000;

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
      integration_status: 'active',
      repository_access: 'selected',
      repositories: [],
    })
    .returning();
  return integration;
}

async function readDisconnectedAt(integrationId: string) {
  const [row] = await db
    .select({ disconnectedAt: platform_integrations.github_disconnected_at })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, integrationId));
  return row?.disconnectedAt ?? null;
}

describe('disconnectLeavingFamilyReviewLinks', () => {
  afterEach(async () => {
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
    await cleanupDbForTest();
  });

  test('disconnects previous family links when the workflow holder leaves', async () => {
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
    const root = await seedOrganization('Cleanup family root');
    const holder = await seedOrganization('Cleanup family holder', root.id);
    const sibling = await seedOrganization('Cleanup family sibling', root.id);
    const admitted = await seedOrganization('Cleanup family admitted', root.id);
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = admitted.id;
    const installation = await seedInstallation();
    await seedLink({ organizationId: holder.id, installation, role: 'workflow' });
    const rootLink = await seedLink({
      organizationId: root.id,
      installation,
      role: 'agent_only',
    });
    const siblingLink = await seedLink({
      organizationId: sibling.id,
      installation,
      role: 'agent_only',
    });
    const admittedLink = await seedLink({
      organizationId: admitted.id,
      installation,
      role: 'agent_only',
    });
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(eq(organizations.id, holder.id));

    await disconnectLeavingFamilyReviewLinks({
      organizationId: holder.id,
      previousRootOrganizationId: root.id,
    });

    expect(await readDisconnectedAt(rootLink.id)).not.toBeNull();
    expect(await readDisconnectedAt(siblingLink.id)).not.toBeNull();
    expect(await readDisconnectedAt(admittedLink.id)).toBeNull();
  });

  test('disconnects previous family links when an allowlisted workflow holder leaves', async () => {
    const root = await seedOrganization('Allowlisted holder root');
    const holder = await seedOrganization('Allowlisted holder', root.id);
    const sibling = await seedOrganization('Allowlisted holder sibling', root.id);
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = holder.id;
    const installation = await seedInstallation();
    await seedLink({ organizationId: holder.id, installation, role: 'workflow' });
    const siblingLink = await seedLink({
      organizationId: sibling.id,
      installation,
      role: 'agent_only',
    });
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(eq(organizations.id, holder.id));

    await disconnectLeavingFamilyReviewLinks({
      organizationId: holder.id,
      previousRootOrganizationId: root.id,
    });

    expect(await readDisconnectedAt(siblingLink.id)).not.toBeNull();
  });

  test('disconnects sibling links when the root departs and a child holds the workflow', async () => {
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
    const root = await seedOrganization('Departing root');
    const holder = await seedOrganization('Departing root holder', root.id);
    const sibling = await seedOrganization('Departing root sibling', root.id);
    const installation = await seedInstallation();
    await seedLink({ organizationId: holder.id, installation, role: 'workflow' });
    const rootLink = await seedLink({
      organizationId: root.id,
      installation,
      role: 'agent_only',
    });
    const siblingLink = await seedLink({
      organizationId: sibling.id,
      installation,
      role: 'agent_only',
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, root.id));

    await disconnectLeavingFamilyReviewLinks({
      organizationId: root.id,
      previousRootOrganizationId: root.id,
    });

    expect(await readDisconnectedAt(rootLink.id)).not.toBeNull();
    expect(await readDisconnectedAt(siblingLink.id)).not.toBeNull();
  });

  test('disconnects previous family links when the workflow holder is deleted', async () => {
    process.env.GITHUB_SHARED_INSTALLATION_ORGANIZATION_IDS = '';
    const root = await seedOrganization('Deleted holder root');
    const holder = await seedOrganization('Deleted holder', root.id);
    const sibling = await seedOrganization('Deleted holder sibling', root.id);
    const installation = await seedInstallation();
    await seedLink({ organizationId: holder.id, installation, role: 'workflow' });
    const siblingLink = await seedLink({
      organizationId: sibling.id,
      installation,
      role: 'agent_only',
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, holder.id));

    await disconnectLeavingFamilyReviewLinks({
      organizationId: holder.id,
      previousRootOrganizationId: root.id,
    });

    expect(await readDisconnectedAt(siblingLink.id)).not.toBeNull();
  });
});
