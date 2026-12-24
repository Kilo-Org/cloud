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
const CLEANUP_MIGRATION = '0562_demote_invalid_personal_github_workflow_roles.sql';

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

async function applyInvalidPersonalWorkflowRoleCleanup() {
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

  test('leaves ambiguous multi-owner associations roleless', async () => {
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
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'test block' })
      .where(eq(kilocode_users.id, userId));
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890008'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation with pending approval metadata roleless', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890009', {
          metadata: { pending_approval: { requestedAt: '2026-01-01T00:00:00.000Z' } },
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a completed installation with a competing association roleless', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890010', { metadata: { completed_installation: true } }))
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890010', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        github_disconnected_at: new Date().toISOString(),
      })
    );

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation when another row already holds agent_only', async () => {
    const [linkedCanonical] = await db
      .insert(github_app_installations)
      .values(installation('890099'))
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890011', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        github_disconnected_at: new Date().toISOString(),
        github_installation_id: linkedCanonical.id,
        github_connection_role: 'agent_only',
      })
    );
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890011'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation when another row claims agent_only for the canonical record', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890018'))
      .returning();
    await db.insert(platform_integrations).values(
      personalIntegration('890098', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        github_disconnected_at: new Date().toISOString(),
        github_installation_id: canonical.id,
        github_connection_role: 'agent_only',
      })
    );
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890018', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['an auth-invalid personal sibling', { auth_invalid_at: new Date().toISOString() }],
    ['a suspended personal sibling', { suspended_at: new Date().toISOString() }],
    ['an inactive personal sibling', { integration_status: 'suspended' as const }],
  ])('leaves a personal installation when %s shares its identity', async (_label, overrides) => {
    await db.insert(platform_integrations).values(
      personalIntegration('890019', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        ...overrides,
      })
    );
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890019'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('promotes a sole unblocked owner when a sibling owner is blocked', async () => {
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'test block' })
      .where(eq(kilocode_users.id, otherUserId));
    const [sibling] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890020', {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
        })
      )
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890020'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
    expect(await readRole(sibling.id)).toBeNull();
  });

  test('leaves a personal installation with a competing live organization', async () => {
    const organization = await createTestOrganization('Role backfill competing', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890012',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890012'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['an auth-invalid', { auth_invalid_at: new Date().toISOString() }],
    ['a suspended', { suspended_at: new Date().toISOString() }],
    ['an inactive', { integration_status: 'suspended' as const }],
  ])(
    'leaves a personal installation with %s competing live organization association',
    async (_label, overrides) => {
      const organization = await createTestOrganization(
        'Role backfill competing unhealthy',
        otherUserId,
        0
      );
      await db.insert(platform_integrations).values({
        owned_by_organization_id: organization.id,
        created_by_user_id: otherUserId,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        platform_installation_id: '890021',
        platform_account_login: 'acme',
        github_app_type: 'standard',
        repositories: REPOSITORIES,
        repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        ...overrides,
      });
      const [row] = await db
        .insert(platform_integrations)
        .values(personalIntegration('890021'))
        .returning();

      await applyConnectionRoleBackfill();

      expect(await readRole(row.id)).toBeNull();
    }
  );

  test.each([
    ['a shared canonical record', { sharing_mode: 'web_cloud_agent' as const }],
    ['an auth-invalid canonical record', { auth_invalid_at: new Date().toISOString() }],
  ])('leaves a personal installation bound to %s roleless', async (_label, overrides) => {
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

  test('repairs a sole healthy completed installation', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890014', { metadata: { completed_installation: true } }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });
});

describe('forward cleanup migration 0562 (demote invalid personal workflow roles)', () => {
  const workflowIntegration = (
    installationId: string,
    overrides: Partial<typeof platform_integrations.$inferInsert> = {}
  ) =>
    personalIntegration(installationId, {
      github_connection_role: 'workflow',
      ...overrides,
    });

  beforeEach(async () => {
    await cleanupDbForTest();
    await insertTestUser({ id: userId, google_user_email: 'personal-role@example.com' });
    await insertTestUser({ id: otherUserId, google_user_email: 'personal-role-2@example.com' });
  });

  afterEach(cleanupDbForTest);

  test('demotes a workflow role held by a blocked owner', async () => {
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'test block' })
      .where(eq(kilocode_users.id, userId));
    const [row] = await db
      .insert(platform_integrations)
      .values(workflowIntegration('890101'))
      .returning();

    await applyInvalidPersonalWorkflowRoleCleanup();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['github_dedup', { github_dedup: true }],
    ['pending_approval', { pending_approval: { requestedAt: '2026-01-01T00:00:00.000Z' } }],
  ])('demotes a workflow role carrying %s metadata', async (_label, metadata) => {
    const [row] = await db
      .insert(platform_integrations)
      .values(workflowIntegration('890102', { metadata }))
      .returning();

    await applyInvalidPersonalWorkflowRoleCleanup();

    expect(await readRole(row.id)).toBeNull();
  });

  test('demotes a workflow role held by a malformed dual-ownership row', async () => {
    const organization = await createTestOrganization(
      'Invalid personal role cleanup',
      otherUserId,
      0
    );

    // The current schema rejects dual ownership, so temporarily lift the
    // invariant inside a transaction to model a legacy row and restore it.
    await db.transaction(async tx => {
      await tx.execute(
        sql`ALTER TABLE platform_integrations DROP CONSTRAINT platform_integrations_owner_check`
      );
      const [row] = await tx
        .insert(platform_integrations)
        .values(workflowIntegration('890106', { owned_by_organization_id: organization.id }))
        .returning();
      await tx.execute(
        sql.raw(
          readFileSync(
            resolve(process.cwd(), `../../packages/db/src/migrations/${CLEANUP_MIGRATION}`),
            'utf8'
          )
        )
      );
      if (!row) throw new Error('malformed integration row was not inserted');
      const [after] = await tx
        .select({ role: platform_integrations.github_connection_role })
        .from(platform_integrations)
        .where(eq(platform_integrations.id, row.id));
      expect(after?.role ?? null).toBeNull();
      await tx.execute(sql`DELETE FROM platform_integrations WHERE id = ${row.id}`);
      await tx.execute(sql`
        ALTER TABLE platform_integrations
        ADD CONSTRAINT platform_integrations_owner_check CHECK (
          (owned_by_user_id IS NOT NULL AND owned_by_organization_id IS NULL)
          OR (owned_by_user_id IS NULL AND owned_by_organization_id IS NOT NULL)
        )
      `);
    });
  });

  test('demotes a workflow role bound to a deleted canonical installation', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('890103'),
        lifecycle_state: 'deleted' as const,
        deleted_at: new Date().toISOString(),
      })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(workflowIntegration('890103', { github_installation_id: canonical.id }))
      .returning();

    await applyInvalidPersonalWorkflowRoleCleanup();

    expect(await readRole(row.id)).toBeNull();
  });

  test('preserves a healthy completed installation and an auth-invalid live owner', async () => {
    const [completed] = await db
      .insert(platform_integrations)
      .values(workflowIntegration('890104', { metadata: { completed_installation: true } }))
      .returning();
    const [authInvalid] = await db
      .insert(platform_integrations)
      .values(workflowIntegration('890105', { auth_invalid_at: new Date().toISOString() }))
      .returning();

    await applyInvalidPersonalWorkflowRoleCleanup();

    expect(await readRole(completed.id)).toBe('workflow');
    expect(await readRole(authInvalid.id)).toBe('workflow');
  });
});
