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

const EARLIER_BACKFILL_MIGRATION = '0363_github_connection_role_personal_backfill.sql';
const FOLLOWUP_BACKFILL_MIGRATION = '0551_github_connection_role_personal_backfill_followup.sql';

async function applyMigration(fileName: string) {
  const migration = readFileSync(
    resolve(process.cwd(), `../../packages/db/src/migrations/${fileName}`),
    'utf8'
  );
  for (const statement of migration.split(/-->\s+statement-breakpoint/)) {
    const trimmed = statement.trim();
    if (trimmed) await db.execute(sql.raw(trimmed));
  }
}

async function applyConnectionRoleBackfill() {
  await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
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

  test('leaves every association roleless when multiple personal rows share an installation identity', async () => {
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

  test('leaves a personal row roleless when a competing organization row shares the installation', async () => {
    const organization = await createTestOrganization(
      'Role backfill competing org',
      otherUserId,
      0
    );
    const [orgRow] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        created_by_user_id: otherUserId,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        platform_installation_id: '890008',
        platform_account_login: 'acme',
        github_app_type: 'standard',
        repositories: REPOSITORIES,
        repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890008'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
    expect(await readRole(orgRow.id)).toBeNull();
  });

  test.each([
    ['pending approval history', { metadata: { pending_approval: {} } }],
    ['completed installation history', { metadata: { completed_installation: {} } }],
    ['migration 0205 dedup suspension', { suspended_by: 'migration-0205-github-dedup' }],
  ])('leaves a personal row with %s roleless', async (_label, overrides) => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890009', overrides))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['shared canonical installation', { sharing_mode: 'web_cloud_agent' as const }],
    ['canonical admission check', { sharing_admission_checked_at: new Date().toISOString() }],
    ['canonical auth-invalid state', { auth_invalid_at: new Date().toISOString() }],
  ])('leaves a personal row on %s roleless', async (_label, overrides) => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values({ ...installation('890010'), ...overrides })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890010', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal row roleless when an agent_only peer shares the installation', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890011'))
      .returning();
    const [peer] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890011', {
          owned_by_user_id: otherUserId,
          created_by_user_id: otherUserId,
          github_installation_id: canonical.id,
          github_connection_role: 'agent_only',
        })
      )
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890011', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
    expect(await readRole(peer.id)).toBe('agent_only');
  });

  test.each([
    ['blocked at', { blocked_at: new Date().toISOString() }],
    ['blocked reason', { blocked_reason: 'abuse' }],
  ])('leaves a personal row roleless when its owner is %s', async (_label, overrides) => {
    const blockedUserId = `oauth/github-personal-role-blocked-${_label.replace(/\s+/g, '-')}`;
    await insertTestUser({
      id: blockedUserId,
      google_user_email: `${blockedUserId}@example.com`,
      ...overrides,
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890012', {
          owned_by_user_id: blockedUserId,
          created_by_user_id: blockedUserId,
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('puts back a role the applied earlier backfill assigned to a pending row without authorization provenance', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890013', { metadata: { pending_approval: {} } }))
      .returning();

    await applyMigration(EARLIER_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');

    await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBeNull();
  });

  test('promotes a healthy roleless row with the follow-up migration alone', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890015'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test.each([
    ['github_authorized_at', { github_authorized_at: new Date().toISOString() }],
    ['github_authorized_by_user_id', { github_authorized_by_user_id: userId }],
    ['github_authorized_user_id', { github_authorized_user_id: '12345' }],
    [
      'complete authorization provenance',
      {
        github_authorized_by_user_id: userId,
        github_authorized_user_id: '12345',
        github_authorized_at: new Date().toISOString(),
      },
    ],
  ])('keeps a pending row role that records %s', async (_label, provenance) => {
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890016', {
          metadata: { pending_approval: {} },
          ...provenance,
        })
      )
      .returning();

    await applyMigration(EARLIER_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');

    await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');
  });

  test.each([
    ['shared canonical installation', { sharing_mode: 'web_cloud_agent' as const }],
    ['canonical admission check', { sharing_admission_checked_at: new Date().toISOString() }],
  ])('keeps an explicitly authorized workflow role on a %s', async (_label, overrides) => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values({ ...installation('890021'), ...overrides })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890021', {
          github_installation_id: canonical.id,
          github_authorized_by_user_id: userId,
          github_authorized_user_id: '12345',
          github_authorized_at: new Date().toISOString(),
        })
      )
      .returning();

    await applyMigration(EARLIER_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');

    await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');
  });

  test('keeps an established completed-installation role', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890017', {
          metadata: { completed_installation: {} },
          github_authorized_by_user_id: userId,
          github_authorized_user_id: '12345',
          github_authorized_at: new Date().toISOString(),
        })
      )
      .returning();

    await applyMigration(EARLIER_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');

    await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');
  });

  test('keeps a workflow role when the association becomes suspended after assignment', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890014'))
      .returning();

    await applyMigration(EARLIER_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');

    await db
      .update(platform_integrations)
      .set({ suspended_at: new Date().toISOString() })
      .where(eq(platform_integrations.id, row.id));

    await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');
  });

  test('keeps a workflow role when the owner becomes blocked after assignment', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890018'))
      .returning();

    await applyMigration(EARLIER_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');

    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, userId));

    await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');
  });

  test.each([
    ['auth-invalid', { auth_invalid_at: new Date().toISOString() }],
    ['shared', { sharing_mode: 'web_cloud_agent' as const }],
    ['admitted', { sharing_admission_checked_at: new Date().toISOString() }],
  ])(
    'keeps a workflow role when the canonical record becomes %s after assignment',
    async (_label, overrides) => {
      const [canonical] = await db
        .insert(github_app_installations)
        .values(installation('890019'))
        .returning();
      const [row] = await db
        .insert(platform_integrations)
        .values(personalIntegration('890019', { github_installation_id: canonical.id }))
        .returning();

      await applyMigration(EARLIER_BACKFILL_MIGRATION);
      expect(await readRole(row.id)).toBe('workflow');

      await db
        .update(github_app_installations)
        .set(overrides)
        .where(eq(github_app_installations.id, canonical.id));

      await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
      expect(await readRole(row.id)).toBe('workflow');
    }
  );

  test.each([
    [
      'inactive historical peer',
      {
        integration_status: 'suspended' as const,
        suspended_at: new Date().toISOString(),
      },
    ],
    [
      'locally disconnected peer',
      {
        integration_status: 'suspended' as const,
        github_disconnected_at: new Date().toISOString(),
      },
    ],
    [
      'migration-0205 deduplicated peer',
      {
        integration_status: 'suspended' as const,
        suspended_by: 'migration-0205-github-dedup',
        metadata: { github_dedup: {} },
      },
    ],
    ['agent_only peer', { github_connection_role: 'agent_only' as const }],
  ])('keeps a workflow role when an %s shares the installation', async (_label, overrides) => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890020'))
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890020', { github_installation_id: canonical.id }))
      .returning();

    await applyMigration(EARLIER_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');

    await db.insert(platform_integrations).values(
      personalIntegration('890020', {
        owned_by_user_id: otherUserId,
        created_by_user_id: otherUserId,
        github_installation_id: canonical.id,
        ...overrides,
      })
    );

    await applyMigration(FOLLOWUP_BACKFILL_MIGRATION);
    expect(await readRole(row.id)).toBe('workflow');
  });
});
