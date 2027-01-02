import { afterEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import {
  organization_audit_logs,
  organization_memberships,
  support_access_grants,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createBearerCallerForRouter,
  createCallerForRouter,
  createSessionCallerForRouter,
} from '@/routers/router-test-caller';
import { organizationAuditLogRouter } from './organization-audit-log-router';
import {
  OFF_NETWORK_ADDRESS,
  withAdminStepUpEnabled,
  withEnforcedAdminNetwork,
} from '@/tests/helpers/admin-network.helper';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ auditLogs: organizationAuditLogRouter }),
});

const STAFF_ACTOR = {
  actor_id: 'staff-actor',
  actor_email: 'engineer@kilocode.ai',
  actor_name: 'Staff Engineer',
};

const SECOND_DOMAIN_STAFF_ACTOR = {
  actor_id: 'second-domain-staff-actor',
  actor_email: 'engineer@anaconda.com',
  actor_name: 'Second Domain Engineer',
};

const CUSTOMER_ACTOR = {
  actor_id: 'customer-actor',
  actor_email: 'owner@example.test',
  actor_name: 'Customer Owner',
};

const MASKED_ACTOR = {
  actor_id: '00000000-0000-0000-0000-000000000000',
  actor_email: 'admin@kilocode.ai',
  actor_name: 'Kilo Admin',
};

async function seedOrganizationWithAuditEntries() {
  const founder = await insertTestUser();
  const organization = await createTestOrganization(
    `Audit visibility ${crypto.randomUUID()}`,
    founder.id,
    0
  );

  await db.insert(organization_audit_logs).values([
    {
      organization_id: organization.id,
      action: 'organization.settings.change',
      message: 'staff change',
      ...STAFF_ACTOR,
    },
    {
      organization_id: organization.id,
      action: 'organization.settings.change',
      message: 'second domain staff change',
      ...SECOND_DOMAIN_STAFF_ACTOR,
    },
    {
      organization_id: organization.id,
      action: 'organization.settings.change',
      message: 'customer change',
      ...CUSTOMER_ACTOR,
    },
  ]);

  return organization;
}

async function addMemberWithRole(
  organizationId: string,
  kiloUserId: string,
  role: 'owner' | 'admin' | 'billing_manager' | 'member'
) {
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: kiloUserId,
    role,
  });
}

type ListedLog = {
  message: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_name: string | null;
};

function actorsByMessage(logs: ListedLog[]) {
  return Object.fromEntries(
    logs.map(log => [
      log.message,
      { actor_id: log.actor_id, actor_email: log.actor_email, actor_name: log.actor_name },
    ])
  );
}

describe('organizations.auditLog.list actor details', () => {
  afterEach(cleanupDbForTest);

  it('shows generic actor fields to an enterprise owner', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const ownerMember = await insertTestUser({
      google_user_email: 'owner-member@kilocode.ai',
    });
    await addMemberWithRole(organization.id, ownerMember.id, 'owner');

    const caller = await createSessionCallerForRouter(testRouter, ownerMember.id);
    const { logs } = await caller.organizations.auditLogs.list({
      organizationId: organization.id,
    });
    const actors = actorsByMessage(logs);

    expect(actors['staff change']).toEqual(MASKED_ACTOR);
    expect(actors['second domain staff change']).toEqual(MASKED_ACTOR);
    expect(actors['customer change']).toEqual(CUSTOMER_ACTOR);
  });

  it('never confirms a masked staff address through the actor filter', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const owner = await insertTestUser();
    await addMemberWithRole(organization.id, owner.id, 'owner');
    const caller = await createSessionCallerForRouter(testRouter, owner.id);
    const messages = async (actorEmail: string) =>
      (
        await caller.organizations.auditLogs.list({ organizationId: organization.id, actorEmail })
      ).logs
        .map(log => log.message)
        .sort();

    expect(await messages(STAFF_ACTOR.actor_email)).toEqual([]);
    expect(await messages(SECOND_DOMAIN_STAFF_ACTOR.actor_email)).toEqual([]);
    expect(await messages(MASKED_ACTOR.actor_email)).toEqual([
      'second domain staff change',
      'staff change',
    ]);
    expect(await messages(CUSTOMER_ACTOR.actor_email)).toEqual(['customer change']);
  });

  it('shows generic actor fields to a staff bearer owner without running the guard', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const admin = await insertTestUser({
      google_user_email: 'administrator-bearer@example.test',
      is_admin: true,
    });
    await addMemberWithRole(organization.id, admin.id, 'owner');

    await withEnforcedAdminNetwork(async () => {
      const caller = await createCallerForRouter(testRouter, admin.id, {
        headers: OFF_NETWORK_ADDRESS,
      });
      const { logs } = await caller.organizations.auditLogs.list({
        organizationId: organization.id,
      });
      expect(actorsByMessage(logs)['staff change']).toEqual(MASKED_ACTOR);
    });
  });

  it('shows generic actor fields to a staff browser owner off-network and without a proof', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const admin = await insertTestUser({
      google_user_email: 'administrator-member@example.test',
      is_admin: true,
    });
    await addMemberWithRole(organization.id, admin.id, 'owner');

    await withEnforcedAdminNetwork(() =>
      withAdminStepUpEnabled(async () => {
        const caller = await createSessionCallerForRouter(testRouter, admin.id, {
          headers: OFF_NETWORK_ADDRESS,
        });
        const { logs } = await caller.organizations.auditLogs.list({
          organizationId: organization.id,
        });
        const actors = actorsByMessage(logs);

        expect(actors['staff change']).toEqual(MASKED_ACTOR);
        expect(actors['customer change']).toEqual(CUSTOMER_ACTOR);
      })
    );
  });

  it('shows generic actor fields to a blocked admin owner', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const blockedAdmin = await insertTestUser({
      google_user_email: 'blocked-administrator@example.test',
      is_admin: true,
      blocked_reason: 'blocked for test',
    });
    await addMemberWithRole(organization.id, blockedAdmin.id, 'owner');

    const caller = await createCallerForRouter(testRouter, blockedAdmin.id);
    const { logs } = await caller.organizations.auditLogs.list({
      organizationId: organization.id,
    });
    expect(actorsByMessage(logs)['staff change']).toEqual(MASKED_ACTOR);
  });

  it('refuses a non-member staff browser session off the admin network', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const admin = await insertTestUser({
      google_user_email: 'administrator-off-network@example.test',
      is_admin: true,
    });

    await withEnforcedAdminNetwork(async () => {
      const caller = await createSessionCallerForRouter(testRouter, admin.id, {
        headers: OFF_NETWORK_ADDRESS,
      });
      await expect(
        caller.organizations.auditLogs.list({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('Cloudflare WARP'),
      });
    });
  });

  it('refuses a non-member staff bearer caller', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const admin = await insertTestUser({
      google_user_email: 'administrator-non-member-bearer@example.test',
      is_admin: true,
    });

    const caller = await createBearerCallerForRouter(testRouter, admin.id);
    await expect(
      caller.organizations.auditLogs.list({ organizationId: organization.id })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
    });
  });

  it('shows generic actor fields under a support grant', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const admin = await insertTestUser({
      google_user_email: 'administrator-support@example.test',
      is_admin: true,
    });
    const now = new Date();
    await db.insert(support_access_grants).values({
      actor_kilo_user_id: admin.id,
      organization_id: organization.id,
      action_class: 'support_read',
      status: 'active',
      reason: 'investigating a customer report',
      requested_duration_seconds: 1800,
      issued_at: now.toISOString(),
      expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
    });

    try {
      const caller = await createSessionCallerForRouter(testRouter, admin.id);
      const { logs } = await caller.organizations.auditLogs.list({
        organizationId: organization.id,
      });
      const actors = actorsByMessage(logs);

      expect(actors['staff change']).toEqual(MASKED_ACTOR);
      expect(actors['customer change']).toEqual(CUSTOMER_ACTOR);
    } finally {
      await db
        .delete(support_access_grants)
        .where(eq(support_access_grants.actor_kilo_user_id, admin.id));
    }
  });
});

describe('organizations.auditLogs owner and enterprise plan gating', () => {
  afterEach(cleanupDbForTest);

  it.each([
    ['billing_manager' as const, 'FORBIDDEN' as const],
    ['admin' as const, 'FORBIDDEN' as const],
    ['member' as const, 'UNAUTHORIZED' as const],
  ])(
    'rejects %s role across list, getActionTypes, and getSummary on an enterprise organization',
    async (role, expectedCode) => {
      const organization = await seedOrganizationWithAuditEntries();
      const user = await insertTestUser({
        google_user_email: `${role}-${crypto.randomUUID()}@example.test`,
      });
      await addMemberWithRole(organization.id, user.id, role);

      const caller = await createSessionCallerForRouter(testRouter, user.id);

      await expect(
        caller.organizations.auditLogs.list({ organizationId: organization.id })
      ).rejects.toMatchObject({ code: expectedCode });
      await expect(
        caller.organizations.auditLogs.getActionTypes({ organizationId: organization.id })
      ).rejects.toMatchObject({ code: expectedCode });
      await expect(
        caller.organizations.auditLogs.getSummary({ organizationId: organization.id })
      ).rejects.toMatchObject({ code: expectedCode });
    }
  );

  it('rejects owners of non-enterprise (teams) organizations across all audit log procedures', async () => {
    const owner = await insertTestUser({
      google_user_email: `teams-owner-${crypto.randomUUID()}@example.test`,
    });
    // requireSeats = true creates a teams-plan organization in createTestOrganization.
    const teamsOrg = await createTestOrganization(
      `Teams Audit Gate ${crypto.randomUUID()}`,
      owner.id,
      0,
      undefined,
      true
    );

    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    await expect(
      caller.organizations.auditLogs.list({ organizationId: teamsOrg.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.organizations.auditLogs.getActionTypes({ organizationId: teamsOrg.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller.organizations.auditLogs.getSummary({ organizationId: teamsOrg.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('allows enterprise owners to call list, getActionTypes, and getSummary', async () => {
    const organization = await seedOrganizationWithAuditEntries();
    const owner = await insertTestUser({
      google_user_email: `enterprise-owner-${crypto.randomUUID()}@example.test`,
    });
    await addMemberWithRole(organization.id, owner.id, 'owner');

    const caller = await createSessionCallerForRouter(testRouter, owner.id);

    const listed = await caller.organizations.auditLogs.list({
      organizationId: organization.id,
    });
    expect(listed.logs).toHaveLength(3);

    const actionTypes = await caller.organizations.auditLogs.getActionTypes({
      organizationId: organization.id,
    });
    expect(actionTypes.length).toBeGreaterThan(0);

    const summary = await caller.organizations.auditLogs.getSummary({
      organizationId: organization.id,
    });
    expect(summary.totalEvents).toBe(3);
  });
});
