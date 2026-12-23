import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import {
  github_app_installations,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

import {
  getIntegrationForOrganization,
  getPrimaryGitHubIntegrationForOrganization,
} from './platform-integrations';

const ownerId = 'oauth/github-role-backfill-owner';

const BACKFILL_MIGRATION = '0322_github_connection_role_org_backfill.sql';
const CLEANUP_MIGRATION = '0558_demote_invalid_github_workflow_roles.sql';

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

async function applyInvalidWorkflowRoleCleanup() {
  await applyMigration(CLEANUP_MIGRATION);
}

const installation = (installationId: string) => ({
  installation_id: installationId,
  github_app_type: 'standard' as const,
  lifecycle_state: 'active' as const,
});

const organizationIntegration = (
  organizationId: string,
  installationId: string,
  overrides: Partial<typeof platform_integrations.$inferInsert> = {}
): typeof platform_integrations.$inferInsert => ({
  owned_by_organization_id: organizationId,
  created_by_user_id: ownerId,
  platform: 'github',
  integration_type: 'app',
  integration_status: 'active',
  platform_installation_id: installationId,
  platform_account_login: 'acme',
  permissions: { vulnerability_alerts: 'read' },
  repository_access: 'all',
  repositories: [{ id: 1, name: 'repo', full_name: 'acme/repo', private: true }],
  ...overrides,
});

async function readRole(id: string) {
  const [row] = await db
    .select({ role: platform_integrations.github_connection_role })
    .from(platform_integrations)
    .where(eq(platform_integrations.id, id));
  return row?.role ?? null;
}

describe('organization GitHub installation role backfill', () => {
  let organizationA: string;
  let organizationB: string;

  beforeEach(async () => {
    await cleanupDbForTest();
    await insertTestUser({ id: ownerId, google_user_email: 'role-backfill@example.com' });
    organizationA = (await createTestOrganization('Role backfill A', ownerId, 0)).id;
    organizationB = (await createTestOrganization('Role backfill B', ownerId, 0)).id;
  });

  afterEach(cleanupDbForTest);

  test('gives a healthy organization installation without a role the workflow connection', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('880001'))
      .returning();
    const [row] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880001', { github_installation_id: canonical.id })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
    // The defect was a disagreement: the entry gate and every operational
    // lookup must resolve the same installation.
    const statusIntegration = await getIntegrationForOrganization(organizationA, 'github');
    const primaryIntegration = await getPrimaryGitHubIntegrationForOrganization(organizationA);
    expect(statusIntegration?.id).toBe(row.id);
    expect(primaryIntegration?.id).toBe(row.id);
  });

  test('repairs an unbound legacy installation that has no canonical record yet', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(organizationIntegration(organizationA, '880002'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBe('workflow');
  });

  test.each([
    ['a locally disconnected installation', { github_disconnected_at: new Date().toISOString() }],
    ['a suspended installation', { suspended_at: new Date().toISOString() }],
    ['an auth-invalid installation', { auth_invalid_at: new Date().toISOString() }],
    ['an inactive installation', { integration_status: 'suspended' as const }],
  ])('leaves %s on the connect-GitHub gate', async (_label, overrides) => {
    const [row] = await db
      .insert(platform_integrations)
      .values(organizationIntegration(organizationA, '880003', overrides))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
    expect(await getPrimaryGitHubIntegrationForOrganization(organizationA)).toBeNull();
  });

  test('leaves an installation id GitHub never issued untouched', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(organizationIntegration(organizationA, 'seed_github_fixture'))
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('leaves a personal installation untouched', async () => {
    const [row] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880004', {
          owned_by_organization_id: null,
          owned_by_user_id: ownerId,
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(row.id)).toBeNull();
  });

  test('does not shadow an organization that already holds the workflow connection', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('880005'))
      .returning();
    const [claimed] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880005', {
          github_installation_id: canonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [roleless] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '880005', { github_installation_id: canonical.id })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(claimed.id)).toBe('workflow');
    expect(await readRole(roleless.id)).toBeNull();
  });

  test('assigns the role to one owner only when two roleless organizations share an installation', async () => {
    const [oldest] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880006', {
          created_at: '2026-01-01T00:00:00.000Z',
        })
      )
      .returning();
    const [newest] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '880006', {
          created_at: '2026-02-01T00:00:00.000Z',
        })
      )
      .returning();

    await applyConnectionRoleBackfill();

    expect(await readRole(oldest.id)).toBe('workflow');
    expect(await readRole(newest.id)).toBeNull();
  });

  test('skips soft-deleted organizations and lets a live organization claim the role', async () => {
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationA));
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('880007'))
      .returning();
    const [deletedOrgRow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880007', {
          github_installation_id: canonical.id,
          created_at: '2026-01-01T00:00:00.000Z',
        })
      )
      .returning();
    const [liveOrgRow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '880007', {
          github_installation_id: canonical.id,
          created_at: '2026-02-01T00:00:00.000Z',
        })
      )
      .returning();

    // Runtime roleless predicate must also ignore the older soft-deleted org row.
    const matchedBeforeBackfill = await db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(organizationWorkflowGitHubConnectionSql());
    expect(matchedBeforeBackfill.map(row => row.id)).toEqual([liveOrgRow.id]);

    await applyConnectionRoleBackfill();

    expect(await readRole(deletedOrgRow.id)).toBeNull();
    expect(await readRole(liveOrgRow.id)).toBe('workflow');
  });

  test('skips pending_approval rows and competing completed_installation rows, while promoting sole completed_installation rows', async () => {
    const [pendingRow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880008', {
          metadata: { pending_approval: { status: 'awaiting_installation' } },
        })
      )
      .returning();
    const [soleCompletedRow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880009', {
          metadata: { completed_installation: { completed_at: '2026-01-01T00:00:00.000Z' } },
        })
      )
      .returning();
    const [competingCompletedRow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880010', {
          created_at: '2026-01-01T00:00:00.000Z',
          metadata: { completed_installation: { completed_at: '2026-01-01T00:00:00.000Z' } },
        })
      )
      .returning();
    const [otherOrgRow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '880010', {
          created_at: '2026-02-01T00:00:00.000Z',
        })
      )
      .returning();

    const matchedBeforeBackfill = await db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(organizationWorkflowGitHubConnectionSql());
    expect(matchedBeforeBackfill.map(row => row.id).sort()).toEqual(
      [soleCompletedRow.id, otherOrgRow.id].sort()
    );

    await applyConnectionRoleBackfill();

    expect(await readRole(pendingRow.id)).toBeNull();
    expect(await readRole(soleCompletedRow.id)).toBe('workflow');
    expect(await readRole(competingCompletedRow.id)).toBeNull();
    expect(await readRole(otherOrgRow.id)).toBe('workflow');
  });

  test('skips canonical installations that are auth-invalid or non-exclusive', async () => {
    const [authInvalidCanonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('880011'),
        auth_invalid_at: new Date().toISOString(),
      })
      .returning();
    const [sharedCanonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('880012'),
        sharing_mode: 'web_cloud_agent',
      })
      .returning();
    const [authInvalidRow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '880011', {
          github_installation_id: authInvalidCanonical.id,
        })
      )
      .returning();
    const [sharedRow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '880012', {
          github_installation_id: sharedCanonical.id,
        })
      )
      .returning();

    const matched = await db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(organizationWorkflowGitHubConnectionSql());
    expect(matched).toEqual([]);

    await applyConnectionRoleBackfill();

    expect(await readRole(authInvalidRow.id)).toBeNull();
    expect(await readRole(sharedRow.id)).toBeNull();
  });

  test('skips roleless organization rows when an agent_only or active personal row shares the installation', async () => {
    const [canonical] = await db
      .insert(github_app_installations)
      .values(installation('880013'))
      .returning();
    await db.insert(platform_integrations).values(
      organizationIntegration(organizationA, '880013', {
        github_installation_id: canonical.id,
        github_connection_role: 'agent_only',
      })
    );
    const [rolelessWithAgentSibling] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '880013', {
          github_installation_id: canonical.id,
        })
      )
      .returning();

    await db.insert(platform_integrations).values(
      organizationIntegration(organizationA, '880014', {
        owned_by_organization_id: null,
        owned_by_user_id: ownerId,
      })
    );
    const [rolelessWithPersonalSibling] = await db
      .insert(platform_integrations)
      .values(organizationIntegration(organizationB, '880014'))
      .returning();

    const matchedBeforeBackfill = await db
      .select({ id: platform_integrations.id })
      .from(platform_integrations)
      .where(organizationWorkflowGitHubConnectionSql());
    expect(matchedBeforeBackfill).toEqual([]);

    await applyConnectionRoleBackfill();

    expect(await readRole(rolelessWithAgentSibling.id)).toBeNull();
    expect(await readRole(rolelessWithPersonalSibling.id)).toBeNull();
  });
});

describe('forward cleanup migration 0558 (demote invalid GitHub workflow roles)', () => {
  let organizationA: string;
  let organizationB: string;

  beforeEach(async () => {
    await cleanupDbForTest();
    await insertTestUser({ id: ownerId, google_user_email: 'role-cleanup@example.com' });
    organizationA = (await createTestOrganization('Role cleanup A', ownerId, 0)).id;
    organizationB = (await createTestOrganization('Role cleanup B', ownerId, 0)).id;
  });

  afterEach(cleanupDbForTest);

  test('demotes soft-deleted org, pending_approval, github_dedup, and deleted-canonical workflow rows', async () => {
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organizationA));
    const [deletedCanonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('881004'),
        lifecycle_state: 'deleted',
        deleted_at: new Date().toISOString(),
      })
      .returning();

    const [deletedOrgWorkflow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '881001', {
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [pendingWorkflow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '881002', {
          github_connection_role: 'workflow',
          metadata: { pending_approval: { status: 'awaiting_installation' } },
        })
      )
      .returning();
    const [dedupWorkflow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '881003', {
          github_connection_role: 'workflow',
          metadata: { github_dedup: { reason: 'duplicate' } },
        })
      )
      .returning();
    const [deletedCanonicalWorkflow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '881004', {
          github_installation_id: deletedCanonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();
    await db.insert(github_app_installations).values({
      ...installation('881008'),
      lifecycle_state: 'deleted',
      deleted_at: null,
    });
    const [unboundDeletedCanonicalWorkflow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '881008', {
          github_installation_id: null,
          github_connection_role: 'workflow',
        })
      )
      .returning();

    await applyInvalidWorkflowRoleCleanup();

    expect(await readRole(deletedOrgWorkflow.id)).toBeNull();
    expect(await readRole(pendingWorkflow.id)).toBeNull();
    expect(await readRole(dedupWorkflow.id)).toBeNull();
    expect(await readRole(deletedCanonicalWorkflow.id)).toBeNull();
    expect(await readRole(unboundDeletedCanonicalWorkflow.id)).toBeNull();
  });

  test('preserves valid completed_installation, live auth-invalid, and multi-org workflow+agent_only rows', async () => {
    const [authInvalidCanonical] = await db
      .insert(github_app_installations)
      .values({
        ...installation('881006'),
        auth_invalid_at: new Date().toISOString(),
      })
      .returning();
    const [sharedCanonical] = await db
      .insert(github_app_installations)
      .values(installation('881007'))
      .returning();

    const [completedWorkflow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '881005', {
          github_connection_role: 'workflow',
          metadata: { completed_installation: { completed_at: '2026-04-14T19:17:39.655Z' } },
        })
      )
      .returning();
    const [liveAuthInvalidWorkflow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '881006', {
          github_installation_id: authInvalidCanonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [parentWorkflow] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationA, '881007', {
          github_installation_id: sharedCanonical.id,
          github_connection_role: 'workflow',
        })
      )
      .returning();
    const [subOrgAgentOnly] = await db
      .insert(platform_integrations)
      .values(
        organizationIntegration(organizationB, '881007', {
          github_installation_id: sharedCanonical.id,
          github_connection_role: 'agent_only',
        })
      )
      .returning();

    await applyInvalidWorkflowRoleCleanup();

    expect(await readRole(completedWorkflow.id)).toBe('workflow');
    expect(await readRole(liveAuthInvalidWorkflow.id)).toBe('workflow');
    expect(await readRole(parentWorkflow.id)).toBe('workflow');
    expect(await readRole(subOrgAgentOnly.id)).toBe('agent_only');
  });
});
