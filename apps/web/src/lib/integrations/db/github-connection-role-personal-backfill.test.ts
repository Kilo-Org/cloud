import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { github_app_installations, platform_integrations } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

import { fetchGitHubRepositoriesForUser } from '@/lib/cloud-agent/github-integration-helpers';
import { assertGitHubInstallationRuntimeAuthorized } from '@/lib/integrations/github/runtime-authorization';

const userId = 'oauth/github-personal-role-backfill';
const otherUserId = 'oauth/github-personal-role-backfill-other';

const BACKFILL_MIGRATION = '0363_github_connection_role_personal_backfill.sql';
const CLEANUP_MIGRATION = '0567_demote_invalid_personal_github_workflow_roles.sql';

async function applyMigration(fileName: string) {
  const migration = readFileSync(
    resolve(process.cwd(), `../../packages/db/src/migrations/${fileName}`),
    'utf8'
  );
  await db.execute(sql.raw(migration));
}

async function applyConnectionRoleBackfill() {
  await applyMigration(BACKFILL_MIGRATION);
}

async function applyPersonalWorkflowCleanup() {
  await applyMigration(CLEANUP_MIGRATION);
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

  test('refuses to promote when multiple eligible users share an installation', async () => {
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

    // Neither row is an unambiguous owner, so neither takes the exclusive role.
    expect(await readRole(first.id)).toBeNull();
    expect(await readRole(second.id)).toBeNull();
  });

  test('leaves a blocked owner on the connect-GitHub gate', async () => {
    const blockedUserId = 'oauth/github-personal-role-backfill-blocked';
    await insertTestUser({
      id: blockedUserId,
      google_user_email: 'personal-role-blocked@example.com',
      blocked_at: new Date().toISOString(),
      blocked_reason: 'blocked',
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890008', {
          owned_by_user_id: blockedUserId,
          created_by_user_id: blockedUserId,
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a pending approval association on the connect-GitHub gate', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890009', { metadata: { pending_approval: true } }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a completed installation with a competing association roleless', async () => {
    const [completed] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890010', {
          metadata: { completed_installation: true },
          created_at: '2026-01-01T00:00:00.000Z',
        })
      )
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890010', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        suspended_at: new Date().toISOString(),
        created_at: '2026-02-01T00:00:00.000Z',
      })
    );

    await applyConnectionRoleBackfill();

    expect(await readRole(completed.id)).toBeNull();
  });

  test.each(['workflow', 'agent_only'] as const)(
    'leaves a personal installation already claimed as %s',
    async role => {
      const installationId = role === 'workflow' ? '890011' : '890012';
      const canonical =
        role === 'agent_only'
          ? (
              await db
                .insert(github_app_installations)
                .values(installation(installationId))
                .returning()
            )[0]
          : undefined;
      await db.insert(platform_integrations).values(
        personalIntegration(installationId, {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
          github_connection_role: role,
          github_installation_id: canonical?.id,
        })
      );
      const [row] = await db
        .insert(platform_integrations)
        .values(personalIntegration(installationId))
        .returning();

      await applyConnectionRoleBackfill();

      expect(await readRole(row.id)).toBeNull();
    }
  );

  test.each([
    ['a shared canonical installation', { sharing_mode: 'web_cloud_agent' as const }],
    ['an auth-invalid canonical installation', { auth_invalid_at: new Date().toISOString() }],
  ])('leaves a personal installation with %s roleless', async (_label, overrides) => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('890013'),
        ...overrides,
      })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890013', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation with a competing live organization association roleless', async () => {
    const organization = await createTestOrganization(
      'Role backfill competing org',
      otherUserId,
      0
    );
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

  test('demotes invalid personal workflow rows while preserving valid rows', async () => {
    const blockedUserId = 'oauth/github-personal-role-cleanup-blocked';
    await insertTestUser({
      id: blockedUserId,
      google_user_email: 'personal-role-cleanup-blocked@example.com',
      blocked_at: new Date().toISOString(),
      blocked_reason: 'blocked',
    });
    const organization = await createTestOrganization('Role cleanup org', otherUserId, 0);

    const [validCompleted] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890020', {
          github_connection_role: 'workflow',
          metadata: { completed_installation: true },
        })
      )
      .returning();
    const [validAuthInvalid] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890021', {
          github_connection_role: 'workflow',
          auth_invalid_at: new Date().toISOString(),
        })
      )
      .returning();
    const [workflowCanonical] = await db
      .insert(github_app_installations)
      .values(installation('890022'))
      .returning();
    const [validWorkflow] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890022', {
          github_connection_role: 'workflow',
          github_installation_id: workflowCanonical.id,
        })
      )
      .returning();
    const [agentOnlySibling] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890022', {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
          github_connection_role: 'agent_only',
          github_installation_id: workflowCanonical.id,
        })
      )
      .returning();

    const [dedup] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890024', {
          github_connection_role: 'workflow',
          metadata: { github_dedup: true },
        })
      )
      .returning();
    const [pending] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890025', {
          github_connection_role: 'workflow',
          metadata: { pending_approval: true },
        })
      )
      .returning();
    const [blocked] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890026', {
          github_connection_role: 'workflow',
          owned_by_user_id: blockedUserId,
          created_by_user_id: blockedUserId,
        })
      )
      .returning();
    const [deletedCanonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('890027'),
        lifecycle_state: 'deleted' as const,
        deleted_at: new Date().toISOString(),
      })
      .returning();
    const [withDeletedCanonical] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890027', {
          github_connection_role: 'workflow',
          github_installation_id: deletedCanonical.id,
        })
      )
      .returning();
    await db.insert(github_app_installations).values({
      ...installation('890028'),
      lifecycle_state: 'deleted' as const,
      deleted_at: new Date().toISOString(),
    });
    const [withUnlinkedDeletedCanonical] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890028', { github_connection_role: 'workflow' }))
      .returning();

    // The check constraint forbids inserting dual-owned rows, so drop it
    // briefly to model legacy malformed data and restore it afterwards.
    await db.execute(
      sql.raw(
        'ALTER TABLE "platform_integrations" DROP CONSTRAINT "platform_integrations_owner_check"'
      )
    );
    let dualOwned: typeof platform_integrations.$inferSelect | undefined;
    try {
      [dualOwned] = await db
        .insert(platform_integrations)
        .values(
          personalIntegration('890023', {
            github_connection_role: 'workflow',
            owned_by_organization_id: organization.id,
          })
        )
        .returning();

      await applyPersonalWorkflowCleanup();

      expect(await readRole(validCompleted.id)).toBe('workflow');
      expect(await readRole(validAuthInvalid.id)).toBe('workflow');
      expect(await readRole(validWorkflow.id)).toBe('workflow');
      expect(await readRole(agentOnlySibling.id)).toBe('agent_only');
      expect(await readRole(dualOwned.id)).toBeNull();
      expect(await readRole(dedup.id)).toBeNull();
      expect(await readRole(pending.id)).toBeNull();
      expect(await readRole(blocked.id)).toBeNull();
      expect(await readRole(withDeletedCanonical.id)).toBeNull();
      expect(await readRole(withUnlinkedDeletedCanonical.id)).toBeNull();
    } finally {
      if (dualOwned) {
        await db.delete(platform_integrations).where(eq(platform_integrations.id, dualOwned.id));
      }
      await db.execute(
        sql.raw(`
          ALTER TABLE "platform_integrations"
          ADD CONSTRAINT "platform_integrations_owner_check" CHECK (
            ("platform_integrations"."owned_by_user_id" IS NOT NULL AND "platform_integrations"."owned_by_organization_id" IS NULL) OR
            ("platform_integrations"."owned_by_user_id" IS NULL AND "platform_integrations"."owned_by_organization_id" IS NOT NULL)
          )
        `)
      );
    }
  });

  test('demotes promoted personal workflow rows that violate the hardened guards', async () => {
    const organization = await createTestOrganization('Role cleanup hardened org', otherUserId, 0);

    const [sharedCanonical] = await db
      .insert(github_app_installations)
      .values({ ...installation('890040'), sharing_mode: 'web_cloud_agent' as const })
      .returning();
    const [sharedWorkflow] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890040', {
          github_connection_role: 'workflow',
          github_installation_id: sharedCanonical.id,
        })
      )
      .returning();

    const [mismatchedCanonical] = await db
      .insert(github_app_installations)
      .values(installation('890041'))
      .returning();
    const [mismatchedWorkflow] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890042', {
          github_connection_role: 'workflow',
          github_installation_id: mismatchedCanonical.id,
        })
      )
      .returning();

    await db.insert(github_app_installations).values(installation('890043'));
    const [unboundLiveCanonicalWorkflow] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890043', { github_connection_role: 'workflow' }))
      .returning();

    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890044',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [competingOrgWorkflow] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890044', { github_connection_role: 'workflow' }))
      .returning();

    const [competingCompletedWorkflow] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890045', {
          github_connection_role: 'workflow',
          metadata: { completed_installation: true },
          created_at: '2026-01-01T00:00:00.000Z',
        })
      )
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890045', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        suspended_at: new Date().toISOString(),
        created_at: '2026-02-01T00:00:00.000Z',
      })
    );

    const [sharedCandidateWorkflow] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890046', { github_connection_role: 'workflow' }))
      .returning();
    const [sharedCandidateSibling] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890046', {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
        })
      )
      .returning();

    await applyPersonalWorkflowCleanup();

    expect(await readRole(sharedWorkflow.id)).toBeNull();
    expect(await readRole(mismatchedWorkflow.id)).toBeNull();
    expect(await readRole(unboundLiveCanonicalWorkflow.id)).toBeNull();
    expect(await readRole(competingOrgWorkflow.id)).toBeNull();
    expect(await readRole(competingCompletedWorkflow.id)).toBeNull();
    expect(await readRole(sharedCandidateWorkflow.id)).toBeNull();
    expect(await readRole(sharedCandidateSibling.id)).toBeNull();
  });
});
