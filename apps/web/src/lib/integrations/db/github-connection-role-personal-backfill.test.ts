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
const CLEANUP_MIGRATION = '0565_demote_invalid_personal_github_workflow_roles.sql';

async function applyMigration(filename: string) {
  const migration = readFileSync(
    resolve(process.cwd(), `../../packages/db/src/migrations/${filename}`),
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

  test('classifies only one association per installation identity', async () => {
    // Two users associated with one installation: the per-owner uniqueness rule
    // cannot hold both rows for one user, and the workflow identity index cannot
    // hold both as workflow, so the oldest association takes the role.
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

    expect(await readRole(first.id)).toBe('workflow');
    // The second association would collide with the workflow identity index, so
    // it stays out of the listing rather than breaking the migration.
    expect(await readRole(second.id)).toBeNull();
  });

  test('does not promote personal installations that fail the ownership, metadata, claim, organization, or canonical guards', async () => {
    const blockedAtUserId = 'oauth/github-personal-role-backfill-blocked-at';
    const blockedReasonUserId = 'oauth/github-personal-role-backfill-blocked-reason';
    await insertTestUser({ id: blockedAtUserId, google_user_email: 'blocked-at@example.com' });
    await insertTestUser({
      id: blockedReasonUserId,
      google_user_email: 'blocked-reason@example.com',
    });
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, blockedAtUserId));
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'blocked for test' })
      .where(eq(kilocode_users.id, blockedReasonUserId));

    const [blockedAt] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890010', {
          owned_by_user_id: blockedAtUserId,
          created_by_user_id: blockedAtUserId,
        })
      )
      .returning();
    const [blockedReason] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890011', {
          owned_by_user_id: blockedReasonUserId,
          created_by_user_id: blockedReasonUserId,
        })
      )
      .returning();
    const [pendingApproval] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890012', { metadata: { pending_approval: true } }))
      .returning();
    const [dedup] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890018', { metadata: { github_dedup: true } }))
      .returning();
    const [malformedInstallationId] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('not-a-number', {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
        })
      )
      .returning();
    const [completedWithCompeting] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890013', {
          metadata: { completed_installation: true },
          created_at: '2026-01-01T00:00:00.000Z',
        })
      )
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890013', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        created_at: '2026-02-01T00:00:00.000Z',
      })
    );
    const [agentOnlyCanonical] = await db
      .insert(github_app_installations)
      .values(installation('890014'))
      .returning();
    const [agentOnlyClaimed] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890014', { github_installation_id: agentOnlyCanonical.id }))
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890014', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        github_installation_id: agentOnlyCanonical.id,
        github_connection_role: 'agent_only',
      })
    );

    const organization = await createTestOrganization('Competing org', otherUserId, 0);
    const [competingOrg] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890015'))
      .returning();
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

    const [sharedCanonicalInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890016'), sharing_mode: 'web_cloud_agent' as const })
      .returning();
    const [sharedCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890016', { github_installation_id: sharedCanonicalInstall.id }))
      .returning();

    const [authInvalidCanonicalInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890017'), auth_invalid_at: new Date().toISOString() })
      .returning();
    const [authInvalidCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890017', {
          github_installation_id: authInvalidCanonicalInstall.id,
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(blockedAt.id)).toBeNull();
    expect(await readRole(blockedReason.id)).toBeNull();
    expect(await readRole(pendingApproval.id)).toBeNull();
    expect(await readRole(dedup.id)).toBeNull();
    expect(await readRole(malformedInstallationId.id)).toBeNull();
    expect(await readRole(completedWithCompeting.id)).toBeNull();
    expect(await readRole(agentOnlyClaimed.id)).toBeNull();
    expect(await readRole(competingOrg.id)).toBeNull();
    expect(await readRole(sharedCanonical.id)).toBeNull();
    expect(await readRole(authInvalidCanonical.id)).toBeNull();
  });

  test('does not promote a personal installation whose canonical record an active organization owns', async () => {
    const organization = await createTestOrganization('Canonical owner org', otherUserId, 0);
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890040'))
      .returning();
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890041',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_installation_id: canonical.id,
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890040', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('does not promote a personal installation whose canonical record is suspended, deleted, mismatched, unlinked, or claimed', async () => {
    const [suspendedInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890050'), suspended_at: new Date().toISOString() })
      .returning();
    const [suspendedCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890050', { github_installation_id: suspendedInstall.id }))
      .returning();

    const [softDeletedInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890051'), deleted_at: new Date().toISOString() })
      .returning();
    const [softDeletedCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890051', { github_installation_id: softDeletedInstall.id }))
      .returning();

    const [mismatchedInstall] = await db
      .insert(github_app_installations)
      .values(installation('890053'))
      .returning();
    const [mismatchedCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890052', { github_installation_id: mismatchedInstall.id }))
      .returning();

    await db.insert(github_app_installations).values(installation('890054'));
    const [unlinkedCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890054'))
      .returning();

    const [claimedInstall] = await db
      .insert(github_app_installations)
      .values(installation('890056'))
      .returning();
    const [claimedCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890056', { github_installation_id: claimedInstall.id }))
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890057', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        github_installation_id: claimedInstall.id,
        github_connection_role: 'agent_only',
      })
    );

    const [platformClaimInstall] = await db
      .insert(github_app_installations)
      .values(installation('890070'))
      .returning();
    const [platformClaimOtherInstall] = await db
      .insert(github_app_installations)
      .values(installation('890071'))
      .returning();
    const [platformClaimedCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890070', { github_installation_id: platformClaimInstall.id }))
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890070', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        github_installation_id: platformClaimOtherInstall.id,
        github_connection_role: 'agent_only',
      })
    );

    const [appTypeCanonicalInstall] = await db
      .insert(github_app_installations)
      .values(installation('890072'))
      .returning();
    const [appTypeMismatchCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890072', {
          github_app_type: 'lite',
          github_installation_id: appTypeCanonicalInstall.id,
        })
      )
      .returning();

    const [suspendedLifecycleInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890073'), lifecycle_state: 'suspended' as const })
      .returning();
    const [suspendedLifecycleCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890073', {
          github_installation_id: suspendedLifecycleInstall.id,
        })
      )
      .returning();

    const [otherIdentityInstall] = await db
      .insert(github_app_installations)
      .values(installation('890075'))
      .returning();
    await db.insert(github_app_installations).values(installation('890074'));
    const [wronglyLinkedCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890074', {
          github_installation_id: otherIdentityInstall.id,
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(suspendedCanonical.id)).toBeNull();
    expect(await readRole(softDeletedCanonical.id)).toBeNull();
    expect(await readRole(mismatchedCanonical.id)).toBeNull();
    expect(await readRole(unlinkedCanonical.id)).toBeNull();
    expect(await readRole(claimedCanonical.id)).toBeNull();
    expect(await readRole(platformClaimedCanonical.id)).toBeNull();
    expect(await readRole(appTypeMismatchCanonical.id)).toBeNull();
    expect(await readRole(suspendedLifecycleCanonical.id)).toBeNull();
    expect(await readRole(wronglyLinkedCanonical.id)).toBeNull();
  });

  test('promotes a completed personal installation without a competing association', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890076', { metadata: { completed_installation: true } }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test('treats a missing github app type as standard for backfill guards', async () => {
    const [plain] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890100', { github_app_type: null }))
      .returning();

    const [standardInstall] = await db
      .insert(github_app_installations)
      .values(installation('890101'))
      .returning();
    const [linkedStandard] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890101', {
          github_app_type: null,
          github_installation_id: standardInstall.id,
        })
      )
      .returning();

    await db.insert(github_app_installations).values(installation('890102'));
    const [legacyWithCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890102', { github_app_type: null }))
      .returning();

    const organization = await createTestOrganization('Null app type org', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890103',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      repositories: REPOSITORIES,
      repositories_synced_at: '2026-01-01T00:00:00.000Z',
    });
    const [orgBlocked] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890103', { github_app_type: null }))
      .returning();

    const [completedWithCompeting] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890106', {
          github_app_type: null,
          metadata: { completed_installation: true },
          created_at: '2026-01-01T00:00:00.000Z',
        })
      )
      .returning();
    const [competing] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890106', {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
          created_at: '2026-02-01T00:00:00.000Z',
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(plain.id)).toBe('workflow');
    expect(await readRole(linkedStandard.id)).toBe('workflow');
    expect(await readRole(legacyWithCanonical.id)).toBeNull();
    expect(await readRole(orgBlocked.id)).toBeNull();
    expect(await readRole(completedWithCompeting.id)).toBeNull();
    expect(await readRole(competing.id)).toBe('workflow');
  });

  test('ignores organization rows for other platforms or integration types', async () => {
    const otherPlatformOrg = await createTestOrganization('Other platform org', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: otherPlatformOrg.id,
      created_by_user_id: otherUserId,
      platform: 'bitbucket',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890080',
      platform_account_login: 'acme',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });

    const oauthOrg = await createTestOrganization('OAuth org', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: oauthOrg.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'oauth',
      integration_status: 'active',
      platform_installation_id: '890081',
      platform_account_login: 'acme',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });

    const rows = await db
      .insert(platform_integrations)
      .values([personalIntegration('890080'), personalIntegration('890081')])
      .returning();

    await applyConnectionRoleBackfill();

    for (const row of rows) {
      expect(await readRole(row.id)).toBe('workflow');
    }
  });

  test('skips a roleless dual-owner row', async () => {
    const organization = await createTestOrganization('Dual owner backfill org', otherUserId, 0);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));
    const rollback = new Error('rollback dual-owner backfill fixture');
    let dualId: string | undefined;

    await expect(
      db.transaction(async tx => {
        await tx.execute(
          sql`ALTER TABLE platform_integrations DROP CONSTRAINT platform_integrations_owner_check`
        );
        const [dual] = await tx
          .insert(platform_integrations)
          .values(personalIntegration('890077', { owned_by_organization_id: organization.id }))
          .returning();
        dualId = dual.id;

        const migration = readFileSync(
          resolve(process.cwd(), `../../packages/db/src/migrations/${BACKFILL_MIGRATION}`),
          'utf8'
        );
        await tx.execute(sql.raw(migration));

        const [row] = await tx
          .select({ role: platform_integrations.github_connection_role })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, dual.id));
        expect(row?.role ?? null).toBeNull();
        throw rollback;
      })
    ).rejects.toBe(rollback);

    await expect(
      db.select().from(platform_integrations).where(eq(platform_integrations.id, dualId!))
    ).resolves.toHaveLength(0);
  });

  test('promotes a personal installation when a competing organization row is inactive or ignored', async () => {
    const deletedOrganization = await createTestOrganization('Deleted org', otherUserId, 0);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deletedOrganization.id));
    const organization = await createTestOrganization('Inactive org', otherUserId, 0);

    const insertOrganizationIntegration = (
      installationId: string,
      overrides: Partial<typeof platform_integrations.$inferInsert> = {}
    ) =>
      db.insert(platform_integrations).values({
        owned_by_organization_id: organization.id,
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

    await insertOrganizationIntegration('890060', {
      owned_by_organization_id: deletedOrganization.id,
    });
    await insertOrganizationIntegration('890061', { suspended_at: new Date().toISOString() });
    await insertOrganizationIntegration('890062', { auth_invalid_at: new Date().toISOString() });
    await insertOrganizationIntegration('890063', {
      github_disconnected_at: new Date().toISOString(),
    });
    await insertOrganizationIntegration('890064', { metadata: { github_dedup: true } });
    await insertOrganizationIntegration('890065', { integration_status: 'suspended' });
    await insertOrganizationIntegration('890066', { github_app_type: 'lite' });

    const rows = await db
      .insert(platform_integrations)
      .values(
        ['890060', '890061', '890062', '890063', '890064', '890065', '890066'].map(id =>
          personalIntegration(id)
        )
      )
      .returning();

    await applyConnectionRoleBackfill();

    for (const row of rows) {
      expect(await readRole(row.id)).toBe('workflow');
    }
  });

  test('demotes invalid personal workflow roles while preserving healthy personal rows', async () => {
    const blockedUserId = 'oauth/github-personal-role-cleanup-blocked';
    await insertTestUser({ id: blockedUserId, google_user_email: 'cleanup-blocked@example.com' });
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, blockedUserId));

    const blockedReasonUserId = 'oauth/github-personal-role-cleanup-blocked-reason';
    await insertTestUser({
      id: blockedReasonUserId,
      google_user_email: 'cleanup-blocked-reason@example.com',
    });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'blocked for cleanup' })
      .where(eq(kilocode_users.id, blockedReasonUserId));

    const [blockedOwner] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890020', {
          owned_by_user_id: blockedUserId,
          created_by_user_id: blockedUserId,
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [blockedReasonOwner] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890031', {
          owned_by_user_id: blockedReasonUserId,
          created_by_user_id: blockedReasonUserId,
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [dedup] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890022', {
          metadata: { github_dedup: true },
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [pending] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890023', {
          metadata: { pending_approval: true },
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [deletedCanonicalInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890024'), lifecycle_state: 'deleted' as const })
      .returning();
    const [deletedCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890024', {
          github_installation_id: deletedCanonicalInstall.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    const [softDeletedCanonicalInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890028'), deleted_at: new Date().toISOString() })
      .returning();
    const [softDeletedCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890028', {
          github_installation_id: softDeletedCanonicalInstall.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await db
      .insert(github_app_installations)
      .values({ ...installation('890032'), lifecycle_state: 'deleted' as const });
    const [legacyDeletedCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890032', {
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await db.insert(github_app_installations).values(installation('890033'));
    const [validLegacy] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890033', {
          github_connection_role: 'workflow',
        })
      )
      .returning();

    const [suspendedCanonicalInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890034'), lifecycle_state: 'suspended' as const })
      .returning();
    const [validSuspendedCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890034', {
          github_installation_id: suspendedCanonicalInstall.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await db.insert(github_app_installations).values({
      ...installation('890035'),
      github_app_type: 'lite' as const,
      lifecycle_state: 'deleted' as const,
    });
    const [validOtherAppType] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890035', {
          github_connection_role: 'workflow',
        })
      )
      .returning();

    const [validCompleted] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890025', {
          metadata: { completed_installation: true },
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [validAuthInvalid] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890026', {
          auth_invalid_at: new Date().toISOString(),
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [validCanonical] = await db
      .insert(github_app_installations)
      .values(installation('890027'))
      .returning();
    const [validWorkflow] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890027', {
          github_installation_id: validCanonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [validAgentOnly] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890027', {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
          github_installation_id: validCanonical.id,
          github_connection_role: 'agent_only',
        })
      )
      .returning();

    await applyMigration(CLEANUP_MIGRATION);

    expect(await readRole(blockedOwner.id)).toBeNull();
    expect(await readRole(blockedReasonOwner.id)).toBeNull();
    expect(await readRole(dedup.id)).toBeNull();
    expect(await readRole(pending.id)).toBeNull();
    expect(await readRole(deletedCanonical.id)).toBeNull();
    expect(await readRole(softDeletedCanonical.id)).toBeNull();
    expect(await readRole(legacyDeletedCanonical.id)).toBeNull();
    expect(await readRole(validLegacy.id)).toBe('workflow');
    expect(await readRole(validSuspendedCanonical.id)).toBe('workflow');
    expect(await readRole(validOtherAppType.id)).toBe('workflow');
    expect(await readRole(validCompleted.id)).toBe('workflow');
    expect(await readRole(validAuthInvalid.id)).toBe('workflow');
    expect(await readRole(validWorkflow.id)).toBe('workflow');
    expect(await readRole(validAgentOnly.id)).toBe('agent_only');
  });

  test('demotes personal workflow rows linked to a canonical record for another identity', async () => {
    const [otherIdentityInstall] = await db
      .insert(github_app_installations)
      .values(installation('890091'))
      .returning();
    const [mismatchedIdentity] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890090', {
          github_installation_id: otherIdentityInstall.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    const [appTypeInstall] = await db
      .insert(github_app_installations)
      .values(installation('890092'))
      .returning();
    const [mismatchedAppType] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890092', {
          github_app_type: 'lite',
          github_installation_id: appTypeInstall.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    const [matchingInstall] = await db
      .insert(github_app_installations)
      .values(installation('890093'))
      .returning();
    const [matching] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890093', {
          github_installation_id: matchingInstall.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await applyMigration(CLEANUP_MIGRATION);

    expect(await readRole(mismatchedIdentity.id)).toBeNull();
    expect(await readRole(mismatchedAppType.id)).toBeNull();
    expect(await readRole(matching.id)).toBe('workflow');
  });

  test('demotes personal workflow rows against mismatched or soft-deleted canonical identities', async () => {
    const [liteInstall] = await db
      .insert(github_app_installations)
      .values({ ...installation('890120'), github_app_type: 'lite' as const })
      .returning();
    const [nullAppTypeMismatch] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890120', {
          github_app_type: null,
          github_installation_id: liteInstall.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    const [standardInstall] = await db
      .insert(github_app_installations)
      .values(installation('890121'))
      .returning();
    const [nullAppTypeMatch] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890121', {
          github_app_type: null,
          github_installation_id: standardInstall.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await db.insert(github_app_installations).values({
      ...installation('890122'),
      deleted_at: new Date().toISOString(),
    });
    const [legacySoftDeleted] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890122', {
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await db.insert(github_app_installations).values({
      ...installation('890123'),
      deleted_at: new Date().toISOString(),
    });
    const [legacySoftDeletedDefaultType] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890123', {
          github_app_type: null,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await db.insert(github_app_installations).values(installation('890124'));
    const [legacyActiveDefaultType] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890124', {
          github_app_type: null,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await applyMigration(CLEANUP_MIGRATION);

    expect(await readRole(nullAppTypeMismatch.id)).toBeNull();
    expect(await readRole(nullAppTypeMatch.id)).toBe('workflow');
    expect(await readRole(legacySoftDeleted.id)).toBeNull();
    expect(await readRole(legacySoftDeletedDefaultType.id)).toBeNull();
    expect(await readRole(legacyActiveDefaultType.id)).toBe('workflow');
  });

  test('preserves organization-owned workflow rows during cleanup', async () => {
    const organization = await createTestOrganization('Workflow cleanup org', otherUserId, 0);
    const [orgWorkflow] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        created_by_user_id: otherUserId,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        platform_installation_id: '890078',
        platform_account_login: 'acme',
        github_app_type: 'standard',
        github_connection_role: 'workflow',
        repositories: REPOSITORIES,
        repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      })
      .returning();

    await applyMigration(CLEANUP_MIGRATION);

    expect(await readRole(orgWorkflow.id)).toBe('workflow');
  });

  test('demotes a dual-owner personal workflow row that bypassed the owner check', async () => {
    // The owner check normally prevents both owners from being set, but a
    // legacy/corrupt row can still hold both. Drop and restore the constraint
    // inside a rolled-back transaction so the case is exercised in isolation.
    const organization = await createTestOrganization('Dual owner cleanup org', otherUserId, 0);
    const rollback = new Error('rollback dual-owner fixture');
    let dualId: string | undefined;

    await expect(
      db.transaction(async tx => {
        await tx.execute(
          sql`ALTER TABLE platform_integrations DROP CONSTRAINT platform_integrations_owner_check`
        );
        const [dual] = await tx
          .insert(platform_integrations)
          .values(
            personalIntegration('890030', {
              owned_by_organization_id: organization.id,
              github_connection_role: 'workflow',
            })
          )
          .returning();
        dualId = dual.id;

        const migration = readFileSync(
          resolve(process.cwd(), `../../packages/db/src/migrations/${CLEANUP_MIGRATION}`),
          'utf8'
        );
        await tx.execute(sql.raw(migration));

        const [row] = await tx
          .select({ role: platform_integrations.github_connection_role })
          .from(platform_integrations)
          .where(eq(platform_integrations.id, dual.id));
        expect(row?.role ?? null).toBeNull();
        throw rollback;
      })
    ).rejects.toBe(rollback);

    // The transaction rollback restored the owner check and removed the fixture.
    expect(dualId).toBeDefined();
    await expect(
      db.select().from(platform_integrations).where(eq(platform_integrations.id, dualId!))
    ).resolves.toHaveLength(0);
  });
});
