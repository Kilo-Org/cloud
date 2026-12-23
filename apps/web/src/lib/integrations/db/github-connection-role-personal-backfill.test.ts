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
const CLEANUP_MIGRATION = '0560_demote_invalid_personal_github_workflow_roles.sql';

async function applyMigration(filename: string) {
  const migration = readFileSync(
    resolve(process.cwd(), `../../packages/db/src/migrations/${filename}`),
    'utf8'
  );
  await db.execute(sql.raw(migration));
}

const applyConnectionRoleBackfill = () => applyMigration(BACKFILL_MIGRATION);
const applyPersonalWorkflowCleanup = () => applyMigration(CLEANUP_MIGRATION);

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

const organizationIntegration = (
  organizationId: string,
  installationId: string,
  overrides: Partial<typeof platform_integrations.$inferInsert> = {}
): typeof platform_integrations.$inferInsert => ({
  owned_by_organization_id: organizationId,
  created_by_user_id: otherUserId,
  platform: 'github',
  integration_type: 'app',
  integration_status: 'active',
  platform_installation_id: installationId,
  platform_account_login: 'acme',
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

  test.each([
    ['a shared canonical installation', { sharing_mode: 'web_cloud_agent' as const }],
    ['an auth-invalid canonical installation', { auth_invalid_at: new Date().toISOString() }],
  ])('keeps a personal installation bound to %s', async (label, canonicalOverrides) => {
    const installationId = label.includes('shared') ? '8900031' : '8900032';
    const [canonical] = await db
      .insert(github_app_installations)
      .values({ ...installation(installationId), ...canonicalOverrides })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration(installationId, { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('keeps a personal installation another owner already claims for the workflow role', async () => {
    const organization = await createTestOrganization('Role backfill claim', otherUserId, 0);
    await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organization.id, '890004', { github_connection_role: 'workflow' })
      );
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890004'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('keeps a personal installation already claimed as agent_only', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('8900041'))
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('8900041', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        github_installation_id: canonical.id,
        github_connection_role: 'agent_only',
      })
    );
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('8900041', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['a locally disconnected installation', { github_disconnected_at: new Date().toISOString() }],
    ['a suspended installation', { suspended_at: new Date().toISOString() }],
    ['an auth-invalid installation', { auth_invalid_at: new Date().toISOString() }],
    ['an inactive installation', { integration_status: 'suspended' as const }],
    ['a pending-approval installation', { metadata: { pending_approval: true } }],
    ['a deduplicated installation', { metadata: { github_dedup: true } }],
  ])('leaves %s on the connect-GitHub gate', async (_label, overrides) => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890005', overrides))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['blocked_at', { blocked_at: new Date().toISOString() }],
    ['blocked_reason', { blocked_reason: 'abuse' }],
  ])('leaves a personal installation whose owner is blocked via %s', async (label, overrides) => {
    const installationId = label === 'blocked_at' ? '8900051' : '8900052';
    await db.update(kilocode_users).set(overrides).where(eq(kilocode_users.id, userId));
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration(installationId))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a completed_installation association shadowed by a competing non-dedup row', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('8900053', {
          metadata: { completed_installation: true },
        })
      )
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('8900053', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        integration_status: 'suspended',
      })
    );

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation when a live organization holds the identity', async () => {
    const organization = await createTestOrganization('Role backfill competing', otherUserId, 0);
    await db
      .insert(platform_integrations)
      .values(organizationIntegration(organization.id, '8900054'));
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('8900054'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('repairs a personal installation whose competing organization is deleted', async () => {
    const organization = await createTestOrganization('Role backfill deleted', otherUserId, 0);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));
    await db
      .insert(platform_integrations)
      .values(organizationIntegration(organization.id, '8900055'));
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('8900055'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test('leaves a roleless organization installation to the organization backfill', async () => {
    const organization = await createTestOrganization('Role backfill org', otherUserId, 0);
    const [row] = await db
      .insert(platform_integrations)
      .values(organizationIntegration(organization.id, '890006'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('does not arbitrarily promote one of multiple personal owners for one installation', async () => {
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
});

describe('invalid personal GitHub workflow role cleanup', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    await insertTestUser({ id: userId, google_user_email: 'personal-role@example.com' });
    await insertTestUser({ id: otherUserId, google_user_email: 'personal-role-2@example.com' });
  });

  afterEach(cleanupDbForTest);

  test.each([
    ['blocked owner', { block: true, metadata: undefined }],
    ['pending-approval metadata', { block: false, metadata: { pending_approval: true } }],
    ['deduplicated metadata', { block: false, metadata: { github_dedup: true } }],
  ])('demotes a personal workflow row with a %s', async (label, fixture) => {
    const installationId = label.includes('owner')
      ? '8900101'
      : label.includes('pending')
        ? '8900102'
        : '8900103';
    if (fixture.block) {
      await db
        .update(kilocode_users)
        .set({ blocked_at: new Date().toISOString() })
        .where(eq(kilocode_users.id, userId));
    }
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration(installationId, {
          github_connection_role: 'workflow',
          ...(fixture.metadata ? { metadata: fixture.metadata } : {}),
        })
      )
      .returning();

    await applyPersonalWorkflowCleanup();

    expect(await readRole(row.id)).toBeNull();
  });

  test('demotes a personal workflow row whose canonical installation is deleted', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values({ ...installation('8900104'), lifecycle_state: 'deleted' as const })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('8900104', {
          github_installation_id: canonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await applyPersonalWorkflowCleanup();

    expect(await readRole(row.id)).toBeNull();
  });

  test('preserves healthy personal workflow rows including completed installations', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('8900105'))
      .returning();
    const [healthy] = await db
      .insert(platform_integrations)
      .values(personalIntegration('8900106', { github_connection_role: 'workflow' }))
      .returning();
    const [completed] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('8900105', {
          github_installation_id: canonical.id,
          github_connection_role: 'workflow',
          metadata: { completed_installation: true },
        })
      )
      .returning();

    await applyPersonalWorkflowCleanup();

    expect(await readRole(healthy.id)).toBe('workflow');
    expect(await readRole(completed.id)).toBe('workflow');
  });
});
