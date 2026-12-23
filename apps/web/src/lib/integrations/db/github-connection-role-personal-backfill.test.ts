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

const BACKFILL_MIGRATION = '0559_reconcile_github_connection_role_personal_backfill.sql';

async function applyConnectionRoleBackfill() {
  const migration = readFileSync(
    resolve(process.cwd(), `../../packages/db/src/migrations/${BACKFILL_MIGRATION}`),
    'utf8'
  );
  await db.execute(sql.raw(migration));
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

  test('leaves an ambiguous multi-user installation roleless', async () => {
    // Two users associated with one installation: neither association is
    // unambiguously the personal owner, so neither takes the workflow role.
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

  test.each([
    [
      'pending_approval metadata',
      { metadata: { pending_approval: { status: 'awaiting_installation' } } },
    ],
    ['completed_installation metadata', { metadata: { completed_installation: {} } }],
    ['the 0205 dedup suspension marker', { suspended_by: 'migration-0205-github-dedup' }],
  ])('leaves a personal installation with %s roleless', async (_label, overrides) => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890008', overrides))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation alongside an agent_only peer roleless', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890009'))
      .returning();
    const organization = await createTestOrganization('Role backfill shared peer', otherUserId, 0);
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890009',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_installation_id: canonical.id,
      github_connection_role: 'agent_only',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890009', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['roleless active', { integration_status: 'active' as const }],
    ['inactive', { integration_status: 'suspended' as const }],
  ])(
    'leaves a personal installation with a competing %s organization association roleless',
    async (_label, peerOverrides) => {
      const [canonical] = await db
        .insert(github_app_installations)
        .values(installation('890010'))
        .returning();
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
        platform_installation_id: '890010',
        platform_account_login: 'acme',
        github_app_type: 'standard',
        github_installation_id: canonical.id,
        repositories: REPOSITORIES,
        repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
        ...peerOverrides,
      });
      const [row] = await db
        .insert(platform_integrations)
        .values(personalIntegration('890010', { github_installation_id: canonical.id }))
        .returning();

      await applyConnectionRoleBackfill();

      expect(await readRole(row.id)).toBeNull();
    }
  );

  test.each([
    ['sharing_mode = web_cloud_agent', { sharing_mode: 'web_cloud_agent' as const }],
    [
      'a pending sharing admission check',
      { sharing_admission_checked_at: new Date('2026-01-01T00:00:00.000Z').toISOString() },
    ],
    [
      'an auth-invalid canonical record',
      { auth_invalid_at: new Date('2026-01-01T00:00:00.000Z').toISOString() },
    ],
  ])('leaves a personal installation bound to %s roleless', async (_label, canonicalOverrides) => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values({ ...installation('890011'), ...canonicalOverrides })
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890011', { github_installation_id: canonical.id }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['blocked_at', { blocked_at: new Date('2026-01-01T00:00:00.000Z').toISOString() }],
    ['blocked_reason', { blocked_reason: 'abuse' }],
  ])('leaves a personal installation owned by a user with %s roleless', async (_label, blocked) => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890012'))
      .returning();
    await db.update(kilocode_users).set(blocked).where(eq(kilocode_users.id, userId));

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('keeps an already assigned healthy personal installation on the workflow role', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890013', { github_connection_role: 'workflow' }))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test('clears the workflow role from an ambiguous installation assigned by the earlier backfill', async () => {
    const [first] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890014', {
          created_at: '2026-01-01T00:00:00.000Z',
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [second] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890014', {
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

  test('clears the workflow role from a previously assigned blocked owner', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(personalIntegration('890015', { github_connection_role: 'workflow' }))
      .returning();
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date('2026-01-01T00:00:00.000Z').toISOString() })
      .where(eq(kilocode_users.id, userId));

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test.each([
    ['sharing_mode = web_cloud_agent', { sharing_mode: 'web_cloud_agent' as const }],
    [
      'an auth-invalid canonical record',
      { auth_invalid_at: new Date('2026-01-01T00:00:00.000Z').toISOString() },
    ],
  ])(
    'clears the workflow role from a previously assigned installation bound to %s',
    async (_label, canonicalOverrides) => {
      const [canonical] = await db
        .insert(github_app_installations)
        .values({ ...installation('890016'), ...canonicalOverrides })
        .returning();
      const [row] = await db
        .insert(platform_integrations)
        .values(
          personalIntegration('890016', {
            github_installation_id: canonical.id,
            github_connection_role: 'workflow',
          })
        )
        .returning();

      await applyConnectionRoleBackfill();

      expect(await readRole(row.id)).toBeNull();
    }
  );

  test.each([
    ['completed_installation metadata', { metadata: { completed_installation: {} } }],
    [
      'pending_approval metadata',
      { metadata: { pending_approval: { status: 'awaiting_installation' } } },
    ],
  ])(
    'keeps an already assigned workflow role on a personal installation with %s',
    async (_label, overrides) => {
      const [row] = await db
        .insert(platform_integrations)
        .values(
          personalIntegration('890017', {
            github_connection_role: 'workflow',
            ...overrides,
          })
        )
        .returning();

      await applyConnectionRoleBackfill();

      expect(await readRole(row.id)).toBe('workflow');
    }
  );

  test('keeps an already assigned workflow role alongside a healthy agent_only organization peer', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890018'))
      .returning();
    const organization = await createTestOrganization(
      'Role backfill agent-only peer',
      otherUserId,
      0
    );
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890018',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_installation_id: canonical.id,
      github_connection_role: 'agent_only',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890018', {
          github_installation_id: canonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test.each([
    ['a suspended peer', { integration_status: 'suspended' as const }],
    [
      'an auth-invalid peer',
      { auth_invalid_at: new Date('2026-01-01T00:00:00.000Z').toISOString() },
    ],
    [
      'a locally disconnected peer',
      { github_disconnected_at: new Date('2026-01-01T00:00:00.000Z').toISOString() },
    ],
  ])('keeps an already assigned workflow role alongside %s', async (_label, peerOverrides) => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890019'))
      .returning();
    const organization = await createTestOrganization(
      'Role backfill unhealthy agent-only peer',
      otherUserId,
      0
    );
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890019',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_installation_id: canonical.id,
      github_connection_role: 'agent_only',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
      ...peerOverrides,
    });
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890019', {
          github_installation_id: canonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test('keeps an already assigned workflow role alongside a peer owned by a soft-deleted organization', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('890020'))
      .returning();
    const organization = await createTestOrganization(
      'Role backfill deleted organization peer',
      otherUserId,
      0
    );
    await db.insert(platform_integrations).values({
      owned_by_organization_id: organization.id,
      created_by_user_id: otherUserId,
      platform: 'github',
      integration_type: 'app',
      integration_status: 'active',
      platform_installation_id: '890020',
      platform_account_login: 'acme',
      github_app_type: 'standard',
      github_installation_id: canonical.id,
      github_connection_role: 'agent_only',
      repositories: REPOSITORIES,
      repositories_synced_at: new Date('2026-01-01T00:00:00.000Z').toISOString(),
    });
    await db
      .update(organizations)
      .set({ deleted_at: new Date('2026-01-01T00:00:00.000Z').toISOString() })
      .where(eq(organizations.id, organization.id));
    const [row] = await db
      .insert(platform_integrations)
      .values(
        personalIntegration('890020', {
          github_installation_id: canonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });
});
