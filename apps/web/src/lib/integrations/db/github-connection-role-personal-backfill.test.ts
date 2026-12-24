import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  github_app_installations,
  kilocode_users,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

import { fetchGitHubRepositoriesForUser } from '@/lib/cloud-agent/github-integration-helpers';
import { assertGitHubInstallationRuntimeAuthorized } from '@/lib/integrations/github/runtime-authorization';

const userId = 'oauth/github-personal-role-backfill';
const otherUserId = 'oauth/github-personal-role-backfill-other';

const BACKFILL_MIGRATION = '0363_github_connection_role_personal_backfill.sql';
const CLEANUP_MIGRATION = '0564_demote_invalid_personal_github_workflow_roles.sql';

async function applyMigration(name: string) {
  const migration = readFileSync(
    resolve(process.cwd(), `../../packages/db/src/migrations/${name}`),
    'utf8'
  );
  await db.execute(sql.raw(migration));
}

async function applyConnectionRoleBackfill() {
  await applyMigration(BACKFILL_MIGRATION);
}

const installation = (installationId: string) => ({
  installation_id: installationId,
  github_app_type: 'standard' as const,
  lifecycle_state: 'active' as const,
});

const REPOSITORIES = [
  { id: 4101, name: 'alpha', full_name: 'acme/alpha', private: true },
  { id: 4102, name: 'beta', full_name: 'acme/beta', private: false },
  { id: 4103, name: 'gamma', full_name: 'acme/gamma', private: true },
];

const personalIntegration = (
  installationId: string,
  overrides: Partial<typeof platform_integrations.$inferInsert> = {}
): typeof platform_integrations.$inferInsert => ({
  owned_by_user_id: userId,
  created_by_user_id: userId,
  platform: 'github',
  integration_type: 'app',
  integration_status: 'active',
  platform_installation_id: installationId,
  platform_account_login: 'acme',
  permissions: { vulnerability_alerts: 'read' },
  repository_access: 'all',
  github_app_type: 'standard',
  repositories: REPOSITORIES,
  repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
  ...overrides,
});

async function readRole(id: string) {
  const [row] = await db
    .select({ role: platform_integrations.github_connection_role })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, id));
  return row?.role ?? null;
}

describe('personal GitHub installation role backfill', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    await insertTestUser({ id: userId, google_user_email: 'personal-role@example.com' });
    await insertTestUser({ id: otherUserId, google_user_email: 'personal-role-2@example.com' });
  });

  afterEach(cleanupDbForTest);

  test('repairs a healthy personal installation so the composer read and the runtime agree', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890001'))
      .returning();

    // The reported state: a stored, healthy integration whose cached
    // repositories cannot be read because the association has no role.
    await expect(fetchGitHubRepositoriesForUser(userId)).resolves.toMatchObject({
      integrationInstalled: false,
      repositories: [],
    });
    await expect(
      assertGitHubInstallationRuntimeAuthorized('890001', 'standard', row.id, 'agent')
    ).rejects.toThrow();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
    const result = await fetchGitHubRepositoriesForUser(userId);
    expect(result.integrationInstalled).toBe(true);
    expect(result.repositories.map(repository => repository.fullName)).toEqual([
      'acme/alpha',
      'acme/beta',
      'acme/gamma',
    ]);
    await expect(
      assertGitHubInstallationRuntimeAuthorized('890001', 'standard', row.id, 'agent')
    ).resolves.toBeUndefined();
  });

  test('repairs a personal installation already bound to its canonical record', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890002'))
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890002', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test('keeps a personal installation whose canonical record is not live', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('890003'),
        lifecycle_state: 'deleted' as const,
      })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890003', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('keeps a personal installation another owner already claims for the workflow role', async () => {
    const organization = await createTestOrganization('Role backfill claim', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890004',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_connection_role: 'workflow',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890004'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['a locally disconnected installation', { github_disconnected_at: new Date().toISOString() }],
    ['a suspended installation', { suspended_at: new Date().toISOString() }],
    ['an auth-invalid installation', { auth_invalid_at: new Date().toISOString() }],
    ['an inactive installation', { integration_status: 'suspended' as const }],
  ])('leaves %s on the connect-GitHub gate', async (_label, overrides) => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890005', overrides))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a roleless organization installation to the organization backfill', async () => {
    const organization = await createTestOrganization('Role backfill org', otherUserId, 0);
    const [row] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        created_by_user_id: otherUserId,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        platform_installation_id: '890006',
        platform_account_login: 'acme',
        github_app_type: 'standard',
        repositories: REPOSITORIES,
        repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      })
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves ambiguous multi-owner personal installations roleless', async () => {
    // Two users associated with one installation: awarding the exclusive
    // workflow role to either row would be arbitrary, so both stay roleless.
    const [first] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890007', { created_at: '2026-01-01T00:00:00.000Z' }))
      .returning();
    const [second] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890007', {
          created_at: '2026-02-01T00:00:00.000Z',
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(first.id)).toBeNull();
    expect(await readRole(second.id)).toBeNull();
  });

  test('leaves a personal installation whose owner is blocked', async () => {
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, userId));
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890008'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation with a pending approval marker', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890009', { metadata: { pending_approval: { source: 'org' } } }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('promotes a sole completed_installation association', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890010', {
          metadata: { completed_installation: { source: 'org' } },
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test('leaves a completed_installation association with a competing association', async () => {
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, otherUserId));
    await db.insert(platform_integrations).values(
      personalIntegration('890011', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
      })
    );
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890011', {
          metadata: { completed_installation: { source: 'org' } },
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation claimed as agent_only', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890012'))
      .returning();
    const organization = await createTestOrganization('Agent-only claim', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890012',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_connection_role: 'agent_only',
      github_installation_id: canonical.id,
      github_disconnected_at: new Date().toISOString(),
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890012', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['a shared canonical installation', { sharing_mode: 'web_cloud_agent' as const }],
    ['an auth-invalid canonical installation', { auth_invalid_at: new Date().toISOString() }],
  ])('leaves a personal installation bound to %s', async (_label, overrides) => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values({ ...installation('890013'), ...overrides })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890013', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation when a live organization competes for it', async () => {
    const organization = await createTestOrganization('Competing org', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890014',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890014'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('promotes a personal installation when the competing organization is soft-deleted', async () => {
    const organization = await createTestOrganization('Deleted org', otherUserId, 0);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890015',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890015'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test('promotes a personal installation when the competing organization is disconnected', async () => {
    const organization = await createTestOrganization('Disconnected org', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890016',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_disconnected_at: new Date().toISOString(),
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890016'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });
});

describe('personal GitHub workflow role forward cleanup', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    await insertTestUser({ id: userId, google_user_email: 'personal-role@example.com' });
    await insertTestUser({ id: otherUserId, google_user_email: 'personal-role-2@example.com' });
  });

  afterEach(cleanupDbForTest);

  const personalWorkflow = (
    installationId: string,
    overrides: Partial<typeof platform_integrations.$inferInsert> = {}
  ) => personalIntegration(installationId, { github_connection_role: 'workflow', ...overrides });

  test('demotes invalid personal workflow rows and preserves legitimate ones', async () => {
    const [dedup] = await db
      .insert(platform_integrations)
      .values(personalWorkflow('890022', { metadata: { github_dedup: true } }))
      .returning();
    const [pending] = await db
      .insert(platform_integrations)
      .values(personalWorkflow('890023', { metadata: { pending_approval: {} } }))
      .returning();

    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, otherUserId));
    const [blockedOwner] = await db
      .insert(platform_integrations)
      .values(
        personalWorkflow('890024', {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
        })
      )
      .returning();

    const [deletedCanonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('890025'),
        lifecycle_state: 'deleted' as const,
        deleted_at: new Date().toISOString(),
      })
      .returning();
    const [boundDeleted] = await db
      .insert(platform_integrations)
      .values(personalWorkflow('890025', { github_installation_id: deletedCanonical.id }))
      .returning();

    await db
      .insert(github_app_installations)
      .values({
        ...installation('890026'),
        lifecycle_state: 'deleted' as const,
        deleted_at: new Date().toISOString(),
      })
      .returning();
    const [unboundDeleted] = await db
      .insert(platform_integrations)
      .values(personalWorkflow('890026'))
      .returning();

    const [legitimate] = await db
      .insert(platform_integrations)
      .values(personalWorkflow('890027'))
      .returning();

    await applyMigration(CLEANUP_MIGRATION);

    for (const row of [dedup, pending, blockedOwner, boundDeleted, unboundDeleted]) {
      expect(await readRole(row!.id)).toBeNull();
    }
    expect(await readRole(legitimate!.id)).toBe('workflow');
  });
});
