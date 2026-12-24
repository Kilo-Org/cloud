import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  github_app_installations,
  kilocode_users,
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
    expect(await readRole(completedWithCompeting.id)).toBeNull();
    expect(await readRole(agentOnlyClaimed.id)).toBeNull();
    expect(await readRole(competingOrg.id)).toBeNull();
    expect(await readRole(sharedCanonical.id)).toBeNull();
    expect(await readRole(authInvalidCanonical.id)).toBeNull();
  });

  test('demotes invalid personal workflow roles while preserving healthy personal rows', async () => {
    const blockedUserId = 'oauth/github-personal-role-cleanup-blocked';
    await insertTestUser({ id: blockedUserId, google_user_email: 'cleanup-blocked@example.com' });
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, blockedUserId));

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
    expect(await readRole(dedup.id)).toBeNull();
    expect(await readRole(pending.id)).toBeNull();
    expect(await readRole(deletedCanonical.id)).toBeNull();
    expect(await readRole(validCompleted.id)).toBe('workflow');
    expect(await readRole(validAuthInvalid.id)).toBe('workflow');
    expect(await readRole(validWorkflow.id)).toBe('workflow');
    expect(await readRole(validAgentOnly.id)).toBe('agent_only');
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
