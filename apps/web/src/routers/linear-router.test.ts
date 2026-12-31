import { describe, test, expect, beforeAll, afterEach } from '@jest/globals';
import type { User, Organization } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, platform_integrations } from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';

describe('linearRouter authorization', () => {
  let owner: User;
  let admin: User;
  let billingManager: User;
  let member: User;
  let trialExpiredOrg: Organization;

  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: 'linear-owner@example.com',
      google_user_name: 'Linear Owner',
    });

    admin = await insertTestUser({
      google_user_email: 'linear-admin@example.com',
      google_user_name: 'Linear Admin',
    });
    billingManager = await insertTestUser({
      google_user_email: 'linear-billing@example.com',
      google_user_name: 'Linear Billing',
    });
    member = await insertTestUser({
      google_user_email: 'linear-member@example.com',
      google_user_name: 'Linear Member',
    });

    trialExpiredOrg = await createTestOrganization(
      'Linear Trial Expired Org',
      owner.id,
      100_000,
      undefined,
      true // require_seats: true
    );
    await addUserToOrganization(trialExpiredOrg.id, admin.id, 'admin');
    await addUserToOrganization(trialExpiredOrg.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(trialExpiredOrg.id, member.id, 'member');
    // Force the trial into the hard-expired window (>3 days past end).
    await db
      .update(organizations)
      .set({
        free_trial_end_at: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(),
      })
      .where(eq(organizations.id, trialExpiredOrg.id));
  });

  afterEach(async () => {
    await db
      .delete(platform_integrations)
      .where(
        and(
          eq(platform_integrations.platform, PLATFORM.LINEAR),
          eq(platform_integrations.owned_by_user_id, owner.id)
        )
      );
  });

  describe('getInstallation', () => {
    test('reports an active row with a suspension timestamp as not installed', async () => {
      await db.insert(platform_integrations).values({
        owned_by_user_id: owner.id,
        owned_by_organization_id: null,
        platform: PLATFORM.LINEAR,
        integration_type: 'oauth',
        integration_status: INTEGRATION_STATUS.ACTIVE,
        suspended_at: '2026-09-04T00:00:00.000Z',
        platform_installation_id: 'synthetic-linear-workspace',
        platform_account_login: 'Synthetic Workspace',
        installed_at: new Date().toISOString(),
      });

      const caller = await createCallerForUser(owner.id);
      const result = await caller.linear.getInstallation();

      expect(result).toMatchObject({
        installed: false,
        installation: {
          status: 'active',
          suspendedAt: expect.any(String),
        },
      });
    });
  });

  describe('uninstallApp', () => {
    test.each(['billing_manager', 'member'] as const)('rejects an organization %s', async role => {
      const user = role === 'billing_manager' ? billingManager : member;
      const caller = await createCallerForUser(user.id);
      await expect(
        caller.linear.uninstallApp({ organizationId: trialExpiredOrg.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });

    test.each(['owner', 'admin'] as const)('authorizes an organization %s', async role => {
      const user = role === 'owner' ? owner : admin;
      const caller = await createCallerForUser(user.id);
      await expect(
        caller.linear.uninstallApp({ organizationId: trialExpiredOrg.id })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    test('org without active subscription / trial can still uninstall', async () => {
      // The trial-expired org has no Linear installation, so uninstall should
      // surface NOT_FOUND from the service layer rather than FORBIDDEN from
      // the subscription middleware. This proves the subscription gate is
      // not in the way of uninstall.
      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.linear.uninstallApp({ organizationId: trialExpiredOrg.id })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('updateModel', () => {
    test.each(['billing_manager', 'member'] as const)('rejects an organization %s', async role => {
      const user = role === 'billing_manager' ? billingManager : member;
      const caller = await createCallerForUser(user.id);
      await expect(
        caller.linear.updateModel({
          organizationId: trialExpiredOrg.id,
          modelSlug: 'test/model',
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });
  });
});
