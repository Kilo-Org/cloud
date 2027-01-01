import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { organizationsRouter } from './organization-router';
import { PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES } from '@kilocode/organization-entitlement';
import type * as AppSharedCommerce from '@kilocode/app-shared/commerce';
import { Client, db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  admin_action_audit_logs,
  organization_audit_logs,
  organizations,
  credit_transactions,
  organization_seats_purchases,
  kilocode_users,
  organization_membership_removals,
  organization_memberships,
  organization_service_fee_exemptions,
  organization_sso_domains,
  user_auth_provider,
  platform_integrations,
  kilo_pass_org_agreements,
  kilo_pass_org_allocation_plans,
  kilo_pass_org_allocation_plan_rows,
  kilo_pass_org_issuance_snapshots,
  kilo_pass_org_term_versions,
  cli_sessions_v2,
  kiloclaw_instances,
  shared_cloud_agent_sessions,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { eq, and, inArray, lt, sql } from 'drizzle-orm';
import { reconcileCreditExpirationsInTransaction } from '@kilocode/db/credit-expiration';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import { disconnectLeavingFamilyReviewLinks } from '@/lib/integrations/github/review-family-cleanup';
import {
  addUserToOrganization,
  markOrganizationAsDeleted,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { invalidateOrganizationSessionAccess } from '@/lib/session-ingest-client';
import { closeCloudAgentOrgStreams } from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import {
  getCachedCreditCategoryStats,
  invalidateCreditCategoryStatsCache,
  type CreditCategoryAggregateStats,
} from '@/lib/admin/credit-category-stats';

const mockAfterResponse = jest.fn(async (_work: () => void | Promise<void>) => {});
const mockDestroy = jest.fn().mockResolvedValue({ ok: true });

jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => ({
  KiloClawInternalClient: jest.fn().mockImplementation(() => ({ destroy: mockDestroy })),
}));

jest.mock('@/lib/integrations/github/review-family-cleanup', () => ({
  disconnectLeavingFamilyReviewLinks: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/session-ingest-client', () => ({
  invalidateOrganizationSessionAccess: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-internal-api', () => ({
  closeCloudAgentOrgStreams: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/after-response', () => ({
  runAfterResponse: (work: () => void | Promise<void>) => mockAfterResponse(work),
}));

jest.mock('@/lib/workos', () => {
  const getGroup = jest.fn();
  return {
    getWorkOsClient: jest.fn(async () => ({ directorySync: { getGroup } })),
    __getGroup: getGroup,
  };
});

const { __getGroup: getWorkOsGroup } = jest.requireMock<{ __getGroup: jest.Mock }>('@/lib/workos');

import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassOrgBonusMode, OrganizationPlanSchema } from '@kilocode/db/schema-types';
import { fetchExpiringTransactionsForOrganization } from '@kilocode/web-shared/lib/creditExpiration';
import type { User, Organization } from '@kilocode/db/schema';
import { INTEGRATION_STATUS, PLATFORM } from '@/lib/integrations/core/constants';

jest.mock('@/lib/organizations/organization-billing', () => ({
  getOrCreateStripeCustomerIdForOrganization: jest.fn().mockResolvedValue('cus_test_admin_org'),
  syncOrganizationStripeRootMetadata: jest.fn().mockResolvedValue(undefined),
}));

import { syncOrganizationStripeRootMetadata } from '@/lib/organizations/organization-billing';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';

const testRouter = createTRPCRouter({ organizations: organizationsRouter });
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

async function runScheduledAfterResponse(): Promise<void> {
  const callbacks = mockAfterResponse.mock.calls.map(([callback]) => callback);
  mockAfterResponse.mockClear();
  await Promise.all(callbacks.map(callback => callback()));
}

type CreditStatsSummary = {
  credit_count: number;
  total_dollars: number;
};

function summarizeCreditStats(stats: CreditCategoryAggregateStats[]): CreditStatsSummary {
  return stats.reduce(
    (summary, entry) => ({
      credit_count: summary.credit_count + entry.credit_count,
      total_dollars: summary.total_dollars + entry.total_dollars,
    }),
    { credit_count: 0, total_dollars: 0 }
  );
}

function summarizeCategoryStats(stats: CreditCategoryAggregateStats[]): CreditStatsSummary {
  const entry = stats.find(row => row.credit_category === 'organization_custom');
  return {
    credit_count: entry?.credit_count ?? 0,
    total_dollars: entry?.total_dollars ?? 0,
  };
}

async function waitForLockWaiter(holderPid: number): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const waiting = await db.execute<{ pid: number }>(sql`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND ${holderPid} = ANY(pg_blocking_pids(pid))
    `);
    if (waiting.rows[0]) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('No writer queued behind the membership lock holder');
}

async function cleanupHierarchyFixtures(subjectIds: string[], organizationIds: string[]) {
  await clearUtsCopyFixtures(subjectIds);
  await db
    .delete(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'organization'),
        inArray(uts_web_authority_versions.subject, organizationIds)
      )
    );
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.organization_id, organizationIds));
  await db
    .update(organizations)
    .set({ parent_organization_id: null })
    .where(inArray(organizations.id, organizationIds));
  await db.delete(organizations).where(inArray(organizations.id, organizationIds));
}

let adminUser: User;
let adminWithoutCreditAccess: User;
let nonAdminUser: User;
let testOrganization: Organization;

describe('organization admin router', () => {
  beforeEach(() => {
    mockAfterResponse.mockClear();
    mockDestroy.mockReset();
    mockDestroy.mockResolvedValue({ ok: true });
    jest.mocked(invalidateOrganizationSessionAccess).mockClear();
    jest.mocked(closeCloudAgentOrgStreams).mockClear();
    jest.mocked(disconnectLeavingFamilyReviewLinks).mockReset();
    jest.mocked(disconnectLeavingFamilyReviewLinks).mockResolvedValue(undefined);
    getWorkOsGroup.mockReset();
    jest.mocked(syncOrganizationStripeRootMetadata).mockClear();
  });

  beforeAll(async () => {
    adminUser = await insertTestUser({
      google_user_email: 'admin-org-admin@admin.example.com',
      google_user_name: 'Admin Org Admin User',
      is_admin: true,
      can_manage_credits: true,
    });

    adminWithoutCreditAccess = await insertTestUser({
      google_user_email: 'admin-without-credit-access@admin.example.com',
      google_user_name: 'Admin Without Credit Access',
      is_admin: true,
    });

    nonAdminUser = await insertTestUser({
      google_user_email: 'non-admin-org-admin@example.com',
      google_user_name: 'Non Admin Org Admin User',
      is_admin: false,
    });

    testOrganization = await createTestOrganization('Test Admin Organization', adminUser.id, 0);
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, testOrganization.id));
  });

  describe('admin action audit logging', () => {
    it('records create, trial override, and delete against the organization', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const { organization } = await caller.organizations.admin.create({ name: 'Audited Org' });
      await caller.organizations.admin.updateFreeTrialEndAt({
        organizationId: organization.id,
        free_trial_end_at: '2099-01-01T00:00:00.000Z',
      });
      await caller.organizations.admin.delete({ organizationId: organization.id });

      const audits = await db
        .select()
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.target_type, 'organization'),
            eq(admin_action_audit_logs.target_id, organization.id)
          )
        );

      expect(audits.map(audit => audit.action).sort()).toEqual([
        'organization.create',
        'organization.delete',
        'organization.free_trial_end.set',
      ]);
      expect(audits.every(audit => audit.actor_id === adminUser.id)).toBe(true);
      expect(
        audits.find(audit => audit.action === 'organization.free_trial_end.set')?.metadata
      ).toMatchObject({ freeTrialEndAt: '2099-01-01T00:00:00.000Z' });
    });

    it('toggles GitHub Egress only for Kilo admins and audits both values', async () => {
      await expect(
        (
          await createSessionCallerForUser(nonAdminUser.id)
        ).organizations.admin.updateGitHubEgressEnabled({
          organizationId: testOrganization.id,
          github_egress_enabled: true,
        })
      ).rejects.toThrow();

      const adminCaller = await createSessionCallerForUser(adminUser.id);
      await adminCaller.organizations.admin.updateGitHubEgressEnabled({
        organizationId: testOrganization.id,
        github_egress_enabled: true,
      });
      const [enabled] = await db
        .select({ settings: organizations.settings })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      expect(enabled?.settings.github_egress_enabled).toBe(true);

      await adminCaller.organizations.admin.updateGitHubEgressEnabled({
        organizationId: testOrganization.id,
        github_egress_enabled: false,
      });
      const [disabled] = await db
        .select({ settings: organizations.settings })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      expect(disabled?.settings.github_egress_enabled).toBe(false);

      const audits = await db
        .select()
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.action, 'organization.github_egress.set'),
            eq(admin_action_audit_logs.target_id, testOrganization.id)
          )
        );
      expect(audits).toHaveLength(2);
      expect(audits.map(audit => audit.metadata)).toEqual(
        expect.arrayContaining([
          { previousGitHubEgressEnabled: null, githubEgressEnabled: true },
          { previousGitHubEgressEnabled: true, githubEgressEnabled: false },
        ])
      );
    });

    it('revokes organization shares and invalidates every affected member on delete', async () => {
      const member = await insertTestUser();
      const otherUser = await insertTestUser();
      const organization = await createTestOrganization(
        `Delete share ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const otherOrganization = await createTestOrganization(
        `Other share ${crypto.randomUUID()}`,
        otherUser.id,
        0
      );
      await addUserToOrganization(organization.id, member.id, 'member');

      const ownerOrgSession = `ses_delete_${crypto.randomUUID()}`;
      const memberOrgSession = `ses_delete_${crypto.randomUUID()}`;
      const personalSession = `ses_delete_${crypto.randomUUID()}`;
      const otherOrgSession = `ses_delete_${crypto.randomUUID()}`;
      const ownerOrgPublicId = crypto.randomUUID();
      const memberOrgPublicId = crypto.randomUUID();
      const personalPublicId = crypto.randomUUID();
      const otherOrgPublicId = crypto.randomUUID();

      jest.mocked(invalidateOrganizationSessionAccess).mockClear();
      jest.mocked(closeCloudAgentOrgStreams).mockClear();

      try {
        await db.insert(cli_sessions_v2).values([
          {
            session_id: ownerOrgSession,
            kilo_user_id: adminUser.id,
            organization_id: organization.id,
            public_id: ownerOrgPublicId,
          },
          {
            session_id: memberOrgSession,
            kilo_user_id: member.id,
            organization_id: organization.id,
            public_id: memberOrgPublicId,
          },
          {
            session_id: personalSession,
            kilo_user_id: adminUser.id,
            organization_id: null,
            public_id: personalPublicId,
          },
          {
            session_id: otherOrgSession,
            kilo_user_id: otherUser.id,
            organization_id: otherOrganization.id,
            public_id: otherOrgPublicId,
          },
        ]);

        const caller = await createSessionCallerForUser(adminUser.id);
        await caller.organizations.admin.delete({ organizationId: organization.id });
        await runScheduledAfterResponse();

        const shares = await db
          .select({
            sessionId: cli_sessions_v2.session_id,
            publicId: cli_sessions_v2.public_id,
          })
          .from(cli_sessions_v2)
          .where(
            inArray(cli_sessions_v2.session_id, [
              ownerOrgSession,
              memberOrgSession,
              personalSession,
              otherOrgSession,
            ])
          );
        const bySession = new Map(shares.map(share => [share.sessionId, share.publicId]));

        expect(bySession.get(ownerOrgSession)).toBeNull();
        expect(bySession.get(memberOrgSession)).toBeNull();
        expect(bySession.get(personalSession)).toBe(personalPublicId);
        expect(bySession.get(otherOrgSession)).toBe(otherOrgPublicId);
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
          adminUser.id,
          organization.id,
          { allSessions: true }
        );
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
          member.id,
          organization.id,
          { allSessions: true }
        );
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledTimes(2);
      } finally {
        await db
          .delete(cli_sessions_v2)
          .where(
            inArray(cli_sessions_v2.session_id, [
              ownerOrgSession,
              memberOrgSession,
              personalSession,
              otherOrgSession,
            ])
          );
        await db
          .delete(organization_memberships)
          .where(
            inArray(organization_memberships.organization_id, [
              organization.id,
              otherOrganization.id,
            ])
          );
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [organization.id, otherOrganization.id]));
      }
    });

    it('runs post-delete invalidation after durable deletion, share clearing, and audit recording', async () => {
      const member = await insertTestUser();
      const organization = await createTestOrganization(
        `Delete invalidation ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      await addUserToOrganization(organization.id, member.id, 'member');
      const organizationSession = `ses_delete_after_response_${crypto.randomUUID()}`;
      const personalSession = `ses_delete_after_response_${crypto.randomUUID()}`;
      const organizationPublicId = crypto.randomUUID();
      const personalPublicId = crypto.randomUUID();

      try {
        await db.insert(cli_sessions_v2).values([
          {
            session_id: organizationSession,
            kilo_user_id: adminUser.id,
            organization_id: organization.id,
            public_id: organizationPublicId,
          },
          {
            session_id: personalSession,
            kilo_user_id: adminUser.id,
            organization_id: null,
            public_id: personalPublicId,
          },
        ]);

        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.delete({ organizationId: organization.id })
        ).resolves.toBeDefined();

        // The mutation is durable before the deferred callback is invoked.
        expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalled();
        expect(mockAfterResponse).toHaveBeenCalledTimes(1);

        const [deleted] = await db
          .select({ deletedAt: organizations.deleted_at })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(deleted?.deletedAt).not.toBeNull();

        const shares = await db
          .select({
            sessionId: cli_sessions_v2.session_id,
            publicId: cli_sessions_v2.public_id,
          })
          .from(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.session_id, [organizationSession, personalSession]));
        const bySession = new Map(shares.map(share => [share.sessionId, share.publicId]));
        expect(bySession.get(organizationSession)).toBeNull();
        expect(bySession.get(personalSession)).toBe(personalPublicId);

        const audits = await db
          .select({ action: admin_action_audit_logs.action })
          .from(admin_action_audit_logs)
          .where(
            and(
              eq(admin_action_audit_logs.target_type, 'organization'),
              eq(admin_action_audit_logs.target_id, organization.id)
            )
          );
        expect(audits.map(audit => audit.action)).toContain('organization.delete');

        jest
          .mocked(invalidateOrganizationSessionAccess)
          .mockRejectedValueOnce(new Error('invalidation unavailable'));
        await expect(runScheduledAfterResponse()).resolves.toBeUndefined();

        const [stillDeleted] = await db
          .select({ deletedAt: organizations.deleted_at })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(stillDeleted?.deletedAt).not.toBeNull();
        const [stillCleared] = await db
          .select({ publicId: cli_sessions_v2.public_id })
          .from(cli_sessions_v2)
          .where(eq(cli_sessions_v2.session_id, organizationSession));
        expect(stillCleared?.publicId).toBeNull();
        const stillAudited = await db
          .select({ action: admin_action_audit_logs.action })
          .from(admin_action_audit_logs)
          .where(
            and(
              eq(admin_action_audit_logs.target_type, 'organization'),
              eq(admin_action_audit_logs.target_id, organization.id)
            )
          );
        expect(stillAudited.map(audit => audit.action)).toContain('organization.delete');
      } finally {
        await db
          .delete(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.session_id, [organizationSession, personalSession]));
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, organization.id));
        await db.delete(organizations).where(eq(organizations.id, organization.id));
      }
    });
  });

  describe('getDetails', () => {
    beforeEach(async () => {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, testOrganization.id));
    });

    afterEach(async () => {
      await db
        .delete(platform_integrations)
        .where(eq(platform_integrations.owned_by_organization_id, testOrganization.id));
    });

    it('returns active organization integrations grouped by platform', async () => {
      await db.insert(platform_integrations).values([
        {
          owned_by_organization_id: testOrganization.id,
          platform: PLATFORM.GITHUB,
          integration_type: 'app',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          platform_installation_id: 'admin-details-github-1',
        },
        {
          owned_by_organization_id: testOrganization.id,
          platform: PLATFORM.GITHUB,
          integration_type: 'app',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          platform_installation_id: 'admin-details-github-2',
        },
        {
          owned_by_organization_id: testOrganization.id,
          platform: PLATFORM.LINEAR,
          integration_type: 'oauth',
          integration_status: INTEGRATION_STATUS.ACTIVE,
          platform_installation_id: 'admin-details-linear',
        },
        {
          owned_by_organization_id: testOrganization.id,
          platform: PLATFORM.SLACK,
          integration_type: 'oauth',
          integration_status: INTEGRATION_STATUS.PENDING,
          platform_installation_id: 'admin-details-slack',
        },
      ]);

      const caller = await createSessionCallerForUser(adminUser.id);
      const result = await caller.organizations.admin.getDetails({
        organizationId: testOrganization.id,
      });

      expect(result.integrations).toEqual([
        { platform: PLATFORM.GITHUB, installation_count: 2 },
        { platform: PLATFORM.LINEAR, installation_count: 1 },
      ]);
    });

    it('returns the Stripe customer id regardless of the admin org role', async () => {
      await db
        .update(organizations)
        .set({ stripe_customer_id: 'cus_admin_details_test' })
        .where(eq(organizations.id, testOrganization.id));

      const caller = await createSessionCallerForUser(adminUser.id);
      const result = await caller.organizations.admin.getDetails({
        organizationId: testOrganization.id,
      });

      expect(result.stripe_customer_id).toBe('cus_admin_details_test');
    });
  });

  describe('nullifyCredits', () => {
    beforeEach(async () => {
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 5_000_000,
          microdollars_used: 0,
        })
        .where(eq(organizations.id, testOrganization.id));

      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
    });

    it('should successfully nullify credits with valid organization and balance', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      const result = await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
      });

      expect(result.message).toContain('Successfully nullified $5.00');
      expect(result.amount_usd_nullified).toBe(5);

      const [updatedOrg] = await db
        .select({
          total_microdollars_acquired: organizations.total_microdollars_acquired,
          microdollars_used: organizations.microdollars_used,
        })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(updatedOrg.total_microdollars_acquired - updatedOrg.microdollars_used).toBe(0);
      // After nullification, total_microdollars_acquired should equal microdollars_used (zero balance)
      expect(updatedOrg.total_microdollars_acquired).toBe(updatedOrg.microdollars_used);
    });

    it('should throw NOT_FOUND error when organization does not exist', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const nonExistentOrgId = '550e8400-e29b-41d4-a716-446655440099';

      await expect(
        caller.organizations.admin.nullifyCredits({
          organizationId: nonExistentOrgId,
        })
      ).rejects.toThrow('Organization not found');
    });

    it('should throw BAD_REQUEST error when organization has no credits (balance = 0)', async () => {
      await db
        .update(organizations)
        .set({ total_microdollars_acquired: 0 })
        .where(eq(organizations.id, testOrganization.id));

      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.admin.nullifyCredits({
          organizationId: testOrganization.id,
        })
      ).rejects.toThrow('Organization has no credits to nullify');
    });

    it('should throw BAD_REQUEST error when organization has negative balance', async () => {
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 0,
          microdollars_used: 1_000_000,
        })
        .where(eq(organizations.id, testOrganization.id));

      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.admin.nullifyCredits({
          organizationId: testOrganization.id,
        })
      ).rejects.toThrow('Organization has no credits to nullify');
    });

    it('should create correct credit transaction with negative amount', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
      });

      const [creditTransaction] = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, testOrganization.id),
            eq(credit_transactions.kilo_user_id, adminUser.id)
          )
        );

      expect(creditTransaction).toBeDefined();
      expect(creditTransaction.amount_microdollars).toBe(-5_000_000);
      expect(creditTransaction.is_free).toBe(true);
      expect(creditTransaction.credit_category).toBe('organization_custom');
      expect(creditTransaction.description).toBe('Admin credit nullification');
      expect(creditTransaction.created_by_kilo_user_id).toBe(adminUser.id);
    });

    it('should use custom description when provided', async () => {
      const customDescription = 'Fraud detected - nullifying credits';
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
        description: customDescription,
      });

      const [creditTransaction] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      expect(creditTransaction.description).toBe(customDescription);
    });

    it('should trim whitespace from description', async () => {
      const descriptionWithWhitespace = '  Trimmed description  ';
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
        description: descriptionWithWhitespace,
      });

      const [creditTransaction] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      expect(creditTransaction.description).toBe('Trimmed description');
    });

    it('should use default description when empty string is provided', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
        description: '   ',
      });

      const [creditTransaction] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      expect(creditTransaction.description).toBe('Admin credit nullification');
    });

    it('invalidates warmed credit category stats caches after nullifying credits', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const unrelatedLoader = jest.fn(async () => []);

      invalidateCreditCategoryStatsCache();
      try {
        const beforeOrg = summarizeCategoryStats(
          await getCachedCreditCategoryStats('organization_custom')
        );
        const beforeAll = summarizeCreditStats(await getCachedCreditCategoryStats(null));
        await getCachedCreditCategoryStats(
          'unrelated_org_credit_mutation_category',
          unrelatedLoader
        );
        expect(unrelatedLoader).toHaveBeenCalledTimes(1);

        await caller.organizations.admin.nullifyCredits({
          organizationId: testOrganization.id,
        });

        const afterOrg = summarizeCategoryStats(
          await getCachedCreditCategoryStats('organization_custom')
        );
        const afterAll = summarizeCreditStats(await getCachedCreditCategoryStats(null));

        expect(afterOrg.credit_count - beforeOrg.credit_count).toBe(1);
        expect(afterOrg.total_dollars - beforeOrg.total_dollars).toBeCloseTo(-5, 6);
        expect(afterAll.credit_count - beforeAll.credit_count).toBe(1);
        expect(afterAll.total_dollars - beforeAll.total_dollars).toBeCloseTo(-5, 6);

        await getCachedCreditCategoryStats(
          'unrelated_org_credit_mutation_category',
          unrelatedLoader
        );
        expect(unrelatedLoader).toHaveBeenCalledTimes(1);
      } finally {
        invalidateCreditCategoryStatsCache();
      }
    });

    it('should reject admins without credit management access', async () => {
      const caller = await createSessionCallerForUser(adminWithoutCreditAccess.id);

      await expect(
        caller.organizations.admin.nullifyCredits({
          organizationId: testOrganization.id,
        })
      ).rejects.toThrow('Credit management access required');
    });

    it('should reject non-admin users', async () => {
      const caller = await createSessionCallerForUser(nonAdminUser.id);

      await expect(
        caller.organizations.admin.nullifyCredits({
          organizationId: testOrganization.id,
        })
      ).rejects.toThrow();
    });

    it('should validate organizationId format', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.admin.nullifyCredits({
          organizationId: 'invalid-uuid',
        })
      ).rejects.toThrow();
    });

    it('should handle small balance amounts correctly', async () => {
      await db
        .update(organizations)
        .set({ total_microdollars_acquired: 1 })
        .where(eq(organizations.id, testOrganization.id));

      const caller = await createSessionCallerForUser(adminUser.id);

      const result = await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
      });

      expect(result.amount_usd_nullified).toBe(0.000001);

      const [creditTransaction] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      expect(creditTransaction.amount_microdollars).toBe(-1);
    });
  });

  describe('grantCredit', () => {
    beforeEach(async () => {
      await db
        .update(organizations)
        .set({ total_microdollars_acquired: 0, microdollars_used: 0 })
        .where(eq(organizations.id, testOrganization.id));

      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
    });

    it('marks explicitly paid grants as principal and ignores promotional expiry overrides', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 10,
        creditKind: 'paid',
        expiry_date: '2030-01-01T00:00:00.000Z',
        expiry_hours: 1,
      });
      const credit = await db.query.credit_transactions.findFirst({
        where: eq(credit_transactions.organization_id, testOrganization.id),
      });
      expect(credit).toMatchObject({
        is_free: false,
        credit_source: 'admin',
        paid_credit_policy: 'one_year',
      });
      expect(credit?.expiry_date).toEqual(expect.any(String));
    });

    it('should successfully grant positive credits', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const amount = 10;

      const result = await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: amount,
      });

      expect(result.message).toContain(`Successfully granted $${amount} credits`);
      expect(result.amount_usd).toBe(amount);

      const [updatedOrg] = await db
        .select({
          total_microdollars_acquired: organizations.total_microdollars_acquired,
          microdollars_used: organizations.microdollars_used,
        })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(updatedOrg.total_microdollars_acquired - updatedOrg.microdollars_used).toBe(
        amount * 1_000_000
      );
      // total_microdollars_acquired should also increase by the grant amount
      expect(updatedOrg.total_microdollars_acquired).toBe(amount * 1_000_000);

      const [creditTransaction] = await db
        .select({ created_by_kilo_user_id: credit_transactions.created_by_kilo_user_id })
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
      expect(creditTransaction.created_by_kilo_user_id).toBe(adminUser.id);
    });

    it('should successfully grant negative credits with description', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const amount = -5;
      const description = 'Correction';

      const result = await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: amount,
        description,
      });

      expect(result.message).toContain(`Successfully granted $${amount} credits`);
      expect(result.amount_usd).toBe(amount);

      const [creditTransaction] = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, testOrganization.id),
            eq(credit_transactions.amount_microdollars, amount * 1_000_000)
          )
        );

      expect(creditTransaction).toBeDefined();
      expect(creditTransaction.description).toBe(description);
      expect(creditTransaction.credit_category).toBe('organization_custom');
      expect(creditTransaction.created_by_kilo_user_id).toBe(adminUser.id);
    });

    it('records repeated negative grants under the stable organization_custom category', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      for (const description of ['First correction', 'Second correction']) {
        await caller.organizations.admin.grantCredit({
          organizationId: testOrganization.id,
          amount_usd: -2,
          description,
        });
      }

      const debits = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, testOrganization.id),
            lt(credit_transactions.amount_microdollars, 0)
          )
        );
      expect(debits.map(debit => debit.credit_category)).toEqual([
        'organization_custom',
        'organization_custom',
      ]);
    });

    it('invalidates warmed credit category stats caches after a positive grant', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const unrelatedLoader = jest.fn(async () => []);

      invalidateCreditCategoryStatsCache();
      try {
        const beforeOrg = summarizeCategoryStats(
          await getCachedCreditCategoryStats('organization_custom')
        );
        const beforeAll = summarizeCreditStats(await getCachedCreditCategoryStats(null));
        await getCachedCreditCategoryStats(
          'unrelated_org_credit_mutation_category',
          unrelatedLoader
        );
        expect(unrelatedLoader).toHaveBeenCalledTimes(1);

        await caller.organizations.admin.grantCredit({
          organizationId: testOrganization.id,
          amount_usd: 10,
        });

        const afterOrg = summarizeCategoryStats(
          await getCachedCreditCategoryStats('organization_custom')
        );
        const afterAll = summarizeCreditStats(await getCachedCreditCategoryStats(null));

        expect(afterOrg.credit_count - beforeOrg.credit_count).toBe(1);
        expect(afterOrg.total_dollars - beforeOrg.total_dollars).toBeCloseTo(10, 6);
        expect(afterAll.credit_count - beforeAll.credit_count).toBe(1);
        expect(afterAll.total_dollars - beforeAll.total_dollars).toBeCloseTo(10, 6);

        await getCachedCreditCategoryStats(
          'unrelated_org_credit_mutation_category',
          unrelatedLoader
        );
        expect(unrelatedLoader).toHaveBeenCalledTimes(1);
      } finally {
        invalidateCreditCategoryStatsCache();
      }
    });

    it('invalidates warmed credit category stats caches after a negative grant debit', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const unrelatedLoader = jest.fn(async () => []);

      invalidateCreditCategoryStatsCache();
      try {
        const beforeOrg = summarizeCategoryStats(
          await getCachedCreditCategoryStats('organization_custom')
        );
        const beforeAll = summarizeCreditStats(await getCachedCreditCategoryStats(null));
        await getCachedCreditCategoryStats(
          'unrelated_org_credit_mutation_category',
          unrelatedLoader
        );
        expect(unrelatedLoader).toHaveBeenCalledTimes(1);

        await caller.organizations.admin.grantCredit({
          organizationId: testOrganization.id,
          amount_usd: -5,
          description: 'Cache invalidation debit',
        });

        const afterOrg = summarizeCategoryStats(
          await getCachedCreditCategoryStats('organization_custom')
        );
        const afterAll = summarizeCreditStats(await getCachedCreditCategoryStats(null));

        expect(afterOrg.credit_count - beforeOrg.credit_count).toBe(1);
        expect(afterOrg.total_dollars - beforeOrg.total_dollars).toBeCloseTo(-5, 6);
        expect(afterAll.credit_count - beforeAll.credit_count).toBe(1);
        expect(afterAll.total_dollars - beforeAll.total_dollars).toBeCloseTo(-5, 6);

        await getCachedCreditCategoryStats(
          'unrelated_org_credit_mutation_category',
          unrelatedLoader
        );
        expect(unrelatedLoader).toHaveBeenCalledTimes(1);
      } finally {
        invalidateCreditCategoryStatsCache();
      }
    });

    it('should fail to grant negative credits without description', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const amount = -5;

      await expect(
        caller.organizations.admin.grantCredit({
          organizationId: testOrganization.id,
          amount_usd: amount,
        })
      ).rejects.toThrow();
    });

    it('should reject admins without credit management access', async () => {
      const caller = await createSessionCallerForUser(adminWithoutCreditAccess.id);

      await expect(
        caller.organizations.admin.grantCredit({
          organizationId: testOrganization.id,
          amount_usd: 10,
        })
      ).rejects.toThrow('Credit management access required');
    });

    it('should fail to grant zero credits', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.admin.grantCredit({
          organizationId: testOrganization.id,
          amount_usd: 0,
        })
      ).rejects.toThrow();
    });

    it('should store expiry_date on credit transaction', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const expiryDate = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 10,
        expiry_date: expiryDate,
      });

      const [txn] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      expect(txn).toBeDefined();
      expect(new Date(txn.expiry_date!).toISOString()).toBe(expiryDate);
      expect(txn.expiration_baseline_microdollars_used).toBe(0);
    });

    it('should refuse an expiry_date that is not in the future', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.admin.grantCredit({
          organizationId: testOrganization.id,
          amount_usd: 10,
          expiry_date: '2024-06-01T00:00:00.000Z',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('Expiry date must be in the future'),
      });

      const txn = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
      expect(txn).toHaveLength(0);
    });

    it('should allow a past expiry_date on paid credits and negative grants', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const pastDate = '2024-06-01T00:00:00.000Z';

      // Paid credits store the purchase policy expiry, not the supplied one.
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 10,
        creditKind: 'paid',
        expiry_date: pastDate,
      });
      // A negative grant retires the paid lot and inherits its captured expiry.
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: -5,
        description: 'Debit with past expiry',
        expiry_date: pastDate,
      });

      const txns = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
      expect(txns).toHaveLength(2);
      const paid = txns.find(t => t.amount_microdollars > 0)!;
      const debit = txns.find(t => t.amount_microdollars < 0)!;
      expect(paid).toMatchObject({ paid_credit_policy: 'one_year' });
      expect(paid.expiry_date).not.toBeNull();
      expect(new Date(paid.expiry_date!).getTime()).toBeGreaterThan(Date.now());
      expect(debit.expiry_date).toBe(paid.expiry_date);
    });

    it('should store expiry from expiry_hours', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const beforeMs = Date.now();

      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 5,
        expiry_hours: 48,
      });

      const afterMs = Date.now();
      const [txn] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      expect(txn.expiry_date).not.toBeNull();
      const expiryMs = new Date(txn.expiry_date!).getTime();
      // Should be ~48 hours from now (within the test execution window)
      expect(expiryMs).toBeGreaterThanOrEqual(beforeMs + 48 * 3600 * 1000 - 1000);
      expect(expiryMs).toBeLessThanOrEqual(afterMs + 48 * 3600 * 1000 + 1000);
    });

    it('should pick the earlier of expiry_date and expiry_hours', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      // Set expiry_date far in the future and expiry_hours to 1 hour from now
      const farFuture = '2030-01-01T00:00:00.000Z';
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 5,
        expiry_date: farFuture,
        expiry_hours: 1,
      });

      const [txn] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      // expiry_hours (1h from now) is much earlier than 2030
      const expiryMs = new Date(txn.expiry_date!).getTime();
      expect(expiryMs).toBeLessThan(new Date(farFuture).getTime());
      expect(expiryMs).toBeLessThan(Date.now() + 2 * 3600 * 1000);
    });

    it('should update next_credit_expiration_at on org', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const expiryDate = new Date(Date.now() + 45 * 24 * 3600 * 1000).toISOString();

      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 10,
        expiry_date: expiryDate,
      });

      const [updatedOrg] = await db
        .select({ next_credit_expiration_at: organizations.next_credit_expiration_at })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(new Date(updatedOrg.next_credit_expiration_at!).toISOString()).toBe(expiryDate);
    });

    it('should keep earlier next_credit_expiration_at when granting later expiry', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      // First grant with earlier expiry
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 5,
        expiry_date: '2030-02-01T00:00:00.000Z',
      });

      // Second grant with later expiry
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 5,
        expiry_date: '2030-06-01T00:00:00.000Z',
      });

      const [updatedOrg] = await db
        .select({ next_credit_expiration_at: organizations.next_credit_expiration_at })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      // Should still be the earlier date
      expect(new Date(updatedOrg.next_credit_expiration_at!).toISOString()).toBe(
        '2030-02-01T00:00:00.000Z'
      );
    });

    it('should ignore expiry params for negative grants', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: -5,
        description: 'Debit with expiry attempt',
        expiry_date: '2024-06-01T00:00:00.000Z',
        expiry_hours: 24,
      });

      const [txn] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      expect(txn.expiry_date).toBeNull();
      expect(txn.expiration_baseline_microdollars_used).toBeNull();
    });

    it('should set original_baseline_microdollars_used from org microdollars_used', async () => {
      // Set up org with some usage
      await db
        .update(organizations)
        .set({ microdollars_used: 2_000_000, total_microdollars_acquired: 5_000_000 })
        .where(eq(organizations.id, testOrganization.id));

      const caller = await createSessionCallerForUser(adminUser.id);
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 10,
        expiry_date: new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString(),
      });

      const [txn] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      expect(txn.original_baseline_microdollars_used).toBe(2_000_000);
      expect(txn.expiration_baseline_microdollars_used).toBe(2_000_000);
    });
  });

  describe('updateCreditExpiry', () => {
    beforeEach(async () => {
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 0,
          microdollars_used: 0,
          microdollars_balance: 0,
          next_credit_expiration_at: null,
        })
        .where(eq(organizations.id, testOrganization.id));

      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      await db
        .delete(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.target_id, testOrganization.id));
    });

    it('updates a mistaken promotional grant expiry earlier without touching an earlier-expiring paid lot', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const paidExpiry = new Date(Date.now() + 360 * 24 * 3600 * 1000).toISOString();
      const mistakenBonusExpiry = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();
      const correctedBonusExpiry = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();

      const [paidLot] = await db
        .insert(credit_transactions)
        .values({
          organization_id: testOrganization.id,
          kilo_user_id: adminUser.id,
          amount_microdollars: 1_000_000_000,
          is_free: false,
          paid_credit_policy: 'one_year',
          credit_source: 'stripe',
          stripe_payment_id: `pi_test_${Date.now()}`,
          description: 'Organization top-up via stripe',
          expiry_date: paidExpiry,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();

      const [bonusLot] = await db
        .insert(credit_transactions)
        .values({
          organization_id: testOrganization.id,
          kilo_user_id: adminUser.id,
          created_by_kilo_user_id: adminUser.id,
          amount_microdollars: 2_450_000_000,
          is_free: true,
          credit_source: 'promotion',
          credit_category: 'organization_custom',
          description: 'Kilo pass Pro x 100 ( Bonus )',
          expiry_date: mistakenBonusExpiry,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();

      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 3_450_000_000,
          microdollars_used: 350_000_000,
          microdollars_balance: 3_100_000_000,
          next_credit_expiration_at: paidExpiry,
        })
        .where(eq(organizations.id, testOrganization.id));

      const result = await caller.organizations.admin.updateCreditExpiry({
        organizationId: testOrganization.id,
        transactionId: bonusLot.id,
        expiry_date: correctedBonusExpiry,
        reason: 'Correct typo requested by customer@example.com',
      });

      expect(result).toMatchObject({
        transactionId: bonusLot.id,
        previous_expiry_date: mistakenBonusExpiry,
        expiry_date: correctedBonusExpiry,
        remaining_microdollars: 2_450_000_000,
      });

      const [updatedPaid] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.id, paidLot.id));
      const [updatedBonus] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.id, bonusLot.id));
      const [updatedOrg] = await db
        .select({
          total_microdollars_acquired: organizations.total_microdollars_acquired,
          microdollars_balance: organizations.microdollars_balance,
          next_credit_expiration_at: organizations.next_credit_expiration_at,
        })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      // Historical $350 spend stays locked on the paid lot that was earlier before reordering;
      // the full $2,450 bonus moves cleanly to correctedBonusExpiry with baseline advanced.
      expect(updatedPaid.retired_microdollars).toBe(0);
      expect(updatedPaid.consumed_microdollars).toBe(350_000_000);
      expect(updatedPaid.expiration_baseline_microdollars_used).toBe(350_000_000);
      expect(new Date(updatedPaid.expiry_date!).toISOString()).toBe(paidExpiry);

      expect(updatedBonus.retired_microdollars).toBe(0);
      expect(updatedBonus.consumed_microdollars).toBe(0);
      expect(updatedBonus.expiration_baseline_microdollars_used).toBe(350_000_000);
      expect(new Date(updatedBonus.expiry_date!).toISOString()).toBe(correctedBonusExpiry);

      expect(updatedOrg.total_microdollars_acquired).toBe(3_450_000_000);
      expect(updatedOrg.microdollars_balance).toBe(3_100_000_000);
      expect(new Date(updatedOrg.next_credit_expiration_at!).toISOString()).toBe(
        correctedBonusExpiry
      );

      const auditRows = await db
        .select()
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.target_id, testOrganization.id),
            eq(admin_action_audit_logs.action, 'organization.credit.expiry.update')
          )
        );
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0]?.metadata).toMatchObject({
        transactionId: bonusLot.id,
        previousExpiryDate: mistakenBonusExpiry,
        expiryDate: correctedBonusExpiry,
        remainingMicrodollars: 2_450_000_000,
        reason: 'Correct typo requested by [redacted-email]',
      });

      // Advancing past correctedBonusExpiry expires only the edited bonus lot; paid lot stays intact.
      await db.transaction(tx =>
        reconcileCreditExpirationsInTransaction(
          { type: 'organization', id: testOrganization.id },
          tx,
          new Date(new Date(correctedBonusExpiry).getTime() + 1000)
        )
      );
      const [orgAfterExpiry] = await db
        .select({
          microdollars_balance: organizations.microdollars_balance,
          next_credit_expiration_at: organizations.next_credit_expiration_at,
        })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      expect(orgAfterExpiry.microdollars_balance).toBe(650_000_000);
      expect(new Date(orgAfterExpiry.next_credit_expiration_at!).toISOString()).toBe(paidExpiry);
    });

    it('normalizes lots before extending expiry later so prior spend is not shifted onto other lots', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const soonBonusExpiry = new Date(Date.now() + 15 * 24 * 3600 * 1000).toISOString();
      const paidExpiry = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString();
      const extendedBonusExpiry = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();

      const [bonusLot] = await db
        .insert(credit_transactions)
        .values({
          organization_id: testOrganization.id,
          kilo_user_id: adminUser.id,
          created_by_kilo_user_id: adminUser.id,
          amount_microdollars: 10_000_000,
          is_free: true,
          credit_source: 'promotion',
          credit_category: 'organization_custom',
          description: 'Short promo bonus',
          expiry_date: soonBonusExpiry,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();

      const [paidLot] = await db
        .insert(credit_transactions)
        .values({
          organization_id: testOrganization.id,
          kilo_user_id: adminUser.id,
          amount_microdollars: 10_000_000,
          is_free: false,
          paid_credit_policy: 'one_year',
          credit_source: 'stripe',
          description: 'Paid top-up',
          expiry_date: paidExpiry,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();

      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 20_000_000,
          microdollars_used: 4_000_000,
          microdollars_balance: 16_000_000,
          next_credit_expiration_at: soonBonusExpiry,
        })
        .where(eq(organizations.id, testOrganization.id));

      const result = await caller.organizations.admin.updateCreditExpiry({
        organizationId: testOrganization.id,
        transactionId: bonusLot.id,
        expiry_date: extendedBonusExpiry,
      });

      expect(result.remaining_microdollars).toBe(6_000_000);

      const [updatedBonus] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.id, bonusLot.id));
      const [updatedPaid] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.id, paidLot.id));
      const [updatedOrg] = await db
        .select({ next_credit_expiration_at: organizations.next_credit_expiration_at })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      // The $4 already spent from bonusLot stays recorded on bonusLot; paidLot keeps all $10.
      expect(updatedBonus.consumed_microdollars).toBe(4_000_000);
      expect(updatedBonus.expiration_baseline_microdollars_used).toBe(4_000_000);
      expect(updatedPaid.consumed_microdollars).toBe(0);
      expect(updatedPaid.expiration_baseline_microdollars_used).toBe(4_000_000);
      expect(new Date(updatedOrg.next_credit_expiration_at!).toISOString()).toBe(paidExpiry);
    });

    it('supports clearing expiry_date to never expire and setting expiry on a non-expiring promo grant', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const initialExpiry = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
      const reassignedExpiry = new Date(Date.now() + 60 * 24 * 3600 * 1000).toISOString();

      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 25,
        description: 'Promo lot',
        expiry_date: initialExpiry,
      });

      const [grant] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      const cleared = await caller.organizations.admin.updateCreditExpiry({
        organizationId: testOrganization.id,
        transactionId: grant.id,
        expiry_date: null,
      });
      expect(cleared.expiry_date).toBeNull();

      const [orgAfterClear] = await db
        .select({ next_credit_expiration_at: organizations.next_credit_expiration_at })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      expect(orgAfterClear.next_credit_expiration_at).toBeNull();

      const restored = await caller.organizations.admin.updateCreditExpiry({
        organizationId: testOrganization.id,
        transactionId: grant.id,
        expiry_date: reassignedExpiry,
      });
      expect(restored.expiry_date).toBe(reassignedExpiry);

      const [orgAfterRestore] = await db
        .select({ next_credit_expiration_at: organizations.next_credit_expiration_at })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));
      expect(new Date(orgAfterRestore.next_credit_expiration_at!).toISOString()).toBe(
        reassignedExpiry
      );
    });

    it('rejects expiry edits for promotional-shaped grants referenced by Kilo Pass issuance snapshots', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const futureExpiry = new Date(Date.now() + 45 * 24 * 3600 * 1000).toISOString();
      const nowMs = Date.now();
      const windowStart = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
      const windowEnd = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();

      let snapshotId: string | undefined;
      let agreementId: string | undefined;
      let termVersionId: string | undefined;
      const transactionIds: string[] = [];

      try {
        const [snapshotReferencedGrant, controlGrant] = await db
          .insert(credit_transactions)
          .values([
            {
              organization_id: testOrganization.id,
              kilo_user_id: adminUser.id,
              amount_microdollars: 5_000_000,
              is_free: true,
              paid_credit_policy: null,
              credit_source: 'promotion',
              credit_category: 'organization_custom',
              stripe_payment_id: null,
              coinbase_credit_block_id: null,
              description: 'Snapshot-referenced promo-shaped grant',
              expiry_date: null,
              original_baseline_microdollars_used: 0,
              expiration_baseline_microdollars_used: 0,
            },
            {
              organization_id: testOrganization.id,
              kilo_user_id: adminUser.id,
              amount_microdollars: 5_000_000,
              is_free: true,
              paid_credit_policy: null,
              credit_source: 'promotion',
              credit_category: 'organization_custom',
              stripe_payment_id: null,
              coinbase_credit_block_id: null,
              description: 'Unreferenced control promo grant',
              expiry_date: null,
              original_baseline_microdollars_used: 0,
              expiration_baseline_microdollars_used: 0,
            },
          ])
          .returning();
        transactionIds.push(snapshotReferencedGrant.id, controlGrant.id);

        await db
          .update(organizations)
          .set({
            total_microdollars_acquired: 10_000_000,
            microdollars_used: 0,
            microdollars_balance: 10_000_000,
            next_credit_expiration_at: null,
          })
          .where(eq(organizations.id, testOrganization.id));

        const [termVersion] = await db
          .insert(kilo_pass_org_term_versions)
          .values({
            version_key: crypto.randomUUID(),
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
            billing_price_microdollars_per_pass: 19_000_000,
            base_credit_microdollars_per_pass: 5_000_000,
            bonus_credit_microdollars_per_pass: 0,
            unlock_spend_microdollars_per_pass: 0,
            bonus_mode: KiloPassOrgBonusMode.AfterBase,
          })
          .returning({ id: kilo_pass_org_term_versions.id });
        termVersionId = termVersion.id;

        const [agreement] = await db
          .insert(kilo_pass_org_agreements)
          .values({
            parent_organization_id: testOrganization.id,
            term_version_id: termVersion.id,
            state: 'active',
            processing_condition: 'ready',
            purchase_channel: 'manual',
            cadence: KiloPassCadence.Monthly,
            purchased_pass_capacity: 1,
            issuance_anchor_at: windowStart,
          })
          .returning({ id: kilo_pass_org_agreements.id });
        agreementId = agreement.id;

        const [snapshot] = await db
          .insert(kilo_pass_org_issuance_snapshots)
          .values({
            agreement_id: agreement.id,
            term_version_id: termVersion.id,
            allocation_container_organization_id: testOrganization.id,
            window_start: windowStart,
            window_end: windowEnd,
            qualifying_spend_starts_at: windowStart,
            kind: 'regular',
            tranche_key: 'snapshot-referenced-base',
            allocated_pass_capacity: 1,
            base_credit_microdollars: 5_000_000,
            bonus_credit_microdollars: 0,
            unlock_spend_microdollars: 0,
            bonus_mode: KiloPassOrgBonusMode.AfterBase,
            base_credit_transaction_id: snapshotReferencedGrant.id,
          })
          .returning({ id: kilo_pass_org_issuance_snapshots.id });
        snapshotId = snapshot.id;

        await expect(
          caller.organizations.admin.updateCreditExpiry({
            organizationId: testOrganization.id,
            transactionId: snapshotReferencedGrant.id,
            expiry_date: futureExpiry,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

        const [unchangedGrant] = await db
          .select({ expiry_date: credit_transactions.expiry_date })
          .from(credit_transactions)
          .where(eq(credit_transactions.id, snapshotReferencedGrant.id));
        expect(unchangedGrant?.expiry_date).toBeNull();

        const listed = await caller.organizations.admin.creditTransactions({
          organizationId: testOrganization.id,
          limit: 20,
        });
        expect(
          listed.transactions.find(tx => tx.id === snapshotReferencedGrant.id)?.can_edit_expiry
        ).toBe(false);
        expect(listed.transactions.find(tx => tx.id === controlGrant.id)?.can_edit_expiry).toBe(
          true
        );

        const updated = await caller.organizations.admin.updateCreditExpiry({
          organizationId: testOrganization.id,
          transactionId: controlGrant.id,
          expiry_date: futureExpiry,
        });
        expect(updated.expiry_date).toBe(futureExpiry);
      } finally {
        if (snapshotId) {
          await db
            .delete(kilo_pass_org_issuance_snapshots)
            .where(eq(kilo_pass_org_issuance_snapshots.id, snapshotId));
        }
        if (agreementId) {
          await db
            .delete(kilo_pass_org_agreements)
            .where(eq(kilo_pass_org_agreements.id, agreementId));
        }
        if (termVersionId) {
          await db
            .delete(kilo_pass_org_term_versions)
            .where(eq(kilo_pass_org_term_versions.id, termVersionId));
        }
        if (transactionIds.length > 0) {
          await db
            .delete(credit_transactions)
            .where(inArray(credit_transactions.id, transactionIds));
        }
      }
    });

    it('rejects paid grants, negative debits, closed lots, fully consumed lots, foreign transactions, and non-credit-managers', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const nonManagerCaller = await createSessionCallerForUser(adminWithoutCreditAccess.id);
      const futureExpiry = new Date(Date.now() + 45 * 24 * 3600 * 1000).toISOString();

      // Paid grant
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 10,
        creditKind: 'paid',
      });
      const [paidGrant] = await db
        .select()
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      await expect(
        caller.organizations.admin.updateCreditExpiry({
          organizationId: testOrganization.id,
          transactionId: paidGrant.id,
          expiry_date: futureExpiry,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      // Negative debit
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: -2,
        description: 'Debit',
      });
      const [debit] = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, testOrganization.id),
            lt(credit_transactions.amount_microdollars, 0)
          )
        );
      await expect(
        caller.organizations.admin.updateCreditExpiry({
          organizationId: testOrganization.id,
          transactionId: debit.id,
          expiry_date: futureExpiry,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      // Closed (expired) promotional lot
      const [closedPromo] = await db
        .insert(credit_transactions)
        .values({
          organization_id: testOrganization.id,
          kilo_user_id: adminUser.id,
          amount_microdollars: 5_000_000,
          is_free: true,
          credit_source: 'promotion',
          credit_category: 'organization_custom',
          description: 'Already expired bonus',
          expiry_date: futureExpiry,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();
      await db.insert(credit_transactions).values({
        organization_id: testOrganization.id,
        kilo_user_id: 'system',
        amount_microdollars: 0,
        is_free: true,
        credit_category: 'credits_expired',
        original_transaction_id: closedPromo.id,
        description: 'Expired: Already expired bonus',
      });

      await expect(
        caller.organizations.admin.updateCreditExpiry({
          organizationId: testOrganization.id,
          transactionId: closedPromo.id,
          expiry_date: futureExpiry,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'This credit grant has already expired or been closed',
      });

      // Verify creditTransactions query marks closed lot as is_closed = true
      const txList = await caller.organizations.admin.creditTransactions({
        organizationId: testOrganization.id,
        limit: 20,
      });
      const listedClosed = txList.transactions.find(tx => tx.id === closedPromo.id);
      const listedPaid = txList.transactions.find(tx => tx.id === paidGrant.id);
      expect(listedClosed?.is_closed).toBe(true);
      expect(listedPaid?.is_closed).toBe(false);

      // Fully consumed promotional lot
      const [spentPromo] = await db
        .insert(credit_transactions)
        .values({
          organization_id: testOrganization.id,
          kilo_user_id: adminUser.id,
          amount_microdollars: 3_000_000,
          consumed_microdollars: 3_000_000,
          is_free: true,
          credit_source: 'promotion',
          credit_category: 'organization_custom',
          description: 'Spent bonus',
          expiry_date: futureExpiry,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();

      await expect(
        caller.organizations.admin.updateCreditExpiry({
          organizationId: testOrganization.id,
          transactionId: spentPromo.id,
          expiry_date: null,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'This credit grant has no remaining balance to update',
      });

      // Non-credit-manager admin rejected
      await expect(
        nonManagerCaller.organizations.admin.updateCreditExpiry({
          organizationId: testOrganization.id,
          transactionId: spentPromo.id,
          expiry_date: null,
        })
      ).rejects.toThrow('Credit management access required');

      // Pre-policy purchased Kilo Pass base lot (is_free=true, null policy/source) rejected
      const [legacyKpoBase] = await db
        .insert(credit_transactions)
        .values({
          organization_id: testOrganization.id,
          kilo_user_id: adminUser.id,
          amount_microdollars: 4_900_000_000,
          is_free: true,
          paid_credit_policy: null,
          credit_source: null,
          credit_category: 'kpo:base:legacy-snapshot-1',
          description: 'Kilo Pass organization base issuance',
          expiry_date: null,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();

      // Pre-policy parent-to-child transfer with null credit_source rejected
      const [legacyTransferIn] = await db
        .insert(credit_transactions)
        .values({
          organization_id: testOrganization.id,
          kilo_user_id: adminUser.id,
          amount_microdollars: 1_000_000_000,
          is_free: true,
          paid_credit_policy: null,
          credit_source: null,
          credit_category: 'parent_to_child_transfer_in',
          description: 'Legacy transfer from parent',
          expiry_date: null,
          original_baseline_microdollars_used: 0,
          expiration_baseline_microdollars_used: 0,
        })
        .returning();

      await expect(
        caller.organizations.admin.updateCreditExpiry({
          organizationId: testOrganization.id,
          transactionId: legacyKpoBase.id,
          expiry_date: futureExpiry,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      await expect(
        caller.organizations.admin.updateCreditExpiry({
          organizationId: testOrganization.id,
          transactionId: legacyTransferIn.id,
          expiry_date: futureExpiry,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      const listWithLegacy = await caller.organizations.admin.creditTransactions({
        organizationId: testOrganization.id,
        limit: 20,
      });
      expect(
        listWithLegacy.transactions.find(tx => tx.id === legacyKpoBase.id)?.can_edit_expiry
      ).toBe(false);
      expect(
        listWithLegacy.transactions.find(tx => tx.id === legacyTransferIn.id)?.can_edit_expiry
      ).toBe(false);

      // Transaction belonging to another org rejected as NOT_FOUND
      const otherOrg = await createTestOrganization('Other Org For Expiry Test', adminUser.id, 0);
      try {
        await expect(
          caller.organizations.admin.updateCreditExpiry({
            organizationId: otherOrg.id,
            transactionId: spentPromo.id,
            expiry_date: null,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      } finally {
        await db.delete(organizations).where(eq(organizations.id, otherOrg.id));
      }
    });
  });

  describe('creditTransactions', () => {
    it('returns creator details to admins without requiring credit management access', async () => {
      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
      await db.insert(credit_transactions).values({
        kilo_user_id: adminUser.id,
        created_by_kilo_user_id: adminUser.id,
        organization_id: testOrganization.id,
        amount_microdollars: 1_000_000,
        is_free: true,
      });

      const caller = await createSessionCallerForUser(adminWithoutCreditAccess.id);
      const result = await caller.organizations.admin.creditTransactions({
        organizationId: testOrganization.id,
      });
      const [transaction] = result.transactions;

      expect(result.total_count).toBe(1);
      expect(transaction.created_by_kilo_user_id).toBe(adminUser.id);
      expect(transaction.created_by_user_name).toBe(adminUser.google_user_name);
      expect(transaction.created_by_user_email).toBe(adminUser.google_user_email);
    });

    it('returns at most the rendered window and total_count excluding consumption rows', async () => {
      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));

      const visibleRows = Array.from({ length: 12 }, (_, index) => ({
        kilo_user_id: adminUser.id,
        created_by_kilo_user_id: adminUser.id,
        organization_id: testOrganization.id,
        amount_microdollars: 1_000_000 + index,
        is_free: true,
        credit_category: 'grant',
        created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      }));
      const hiddenRows = Array.from({ length: 2 }, (_, index) => ({
        kilo_user_id: adminUser.id,
        organization_id: testOrganization.id,
        amount_microdollars: -500,
        is_free: false,
        credit_category: `kpo:consumption:ai-gateway:request-${index}`,
        created_at: new Date(Date.UTC(2026, 1, 1, 0, 0, index)).toISOString(),
      }));
      await db.insert(credit_transactions).values([...visibleRows, ...hiddenRows]);

      const caller = await createSessionCallerForUser(adminWithoutCreditAccess.id);
      const result = await caller.organizations.admin.creditTransactions({
        organizationId: testOrganization.id,
      });

      expect(result.transactions).toHaveLength(10);
      expect(result.total_count).toBe(12);
      expect(result.transactions[0].amount_microdollars).toBe(1_000_011);
      expect(
        result.transactions.every(
          transaction => !transaction.credit_category?.startsWith('kpo:consumption:')
        )
      ).toBe(true);

      const limited = await caller.organizations.admin.creditTransactions({
        organizationId: testOrganization.id,
        limit: 5,
      });
      expect(limited.transactions).toHaveLength(5);
      expect(limited.total_count).toBe(12);
    });
  });

  describe('nextCreditExpiration', () => {
    beforeEach(async () => {
      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 20_000_000,
          microdollars_used: 0,
          microdollars_balance: 20_000_000,
          next_credit_expiration_at: null,
        })
        .where(eq(organizations.id, testOrganization.id));
    });

    it('returns the next expiration timestamp as UTC ISO', async () => {
      const expiryDate = '2030-03-01T12:34:56.789Z';
      await db
        .update(organizations)
        .set({ next_credit_expiration_at: expiryDate })
        .where(eq(organizations.id, testOrganization.id));
      await db.insert(credit_transactions).values({
        kilo_user_id: adminUser.id,
        organization_id: testOrganization.id,
        amount_microdollars: 20_000_000,
        is_free: true,
        expiry_date: expiryDate,
        expiration_baseline_microdollars_used: 0,
        original_baseline_microdollars_used: 0,
      });

      const caller = await createSessionCallerForUser(adminWithoutCreditAccess.id);
      const result = await caller.organizations.admin.nextCreditExpiration({
        organizationId: testOrganization.id,
      });

      expect(result).toEqual({
        next_credit_expiration_at: expiryDate,
        next_credit_expiration_amount: 20_000_000,
      });
    });

    it('returns the next valid expiration after concurrent overdue processing', async () => {
      const expiredDate = '2024-01-01T00:00:00.000Z';
      const futureDate = '2030-01-01T00:00:00.000Z';
      await db
        .update(organizations)
        .set({ next_credit_expiration_at: expiredDate })
        .where(eq(organizations.id, testOrganization.id));
      await db.insert(credit_transactions).values([
        {
          kilo_user_id: adminUser.id,
          organization_id: testOrganization.id,
          amount_microdollars: 10_000_000,
          is_free: true,
          expiry_date: expiredDate,
          expiration_baseline_microdollars_used: 0,
          original_baseline_microdollars_used: 0,
        },
        {
          kilo_user_id: adminUser.id,
          organization_id: testOrganization.id,
          amount_microdollars: 10_000_000,
          is_free: true,
          expiry_date: futureDate,
          expiration_baseline_microdollars_used: 0,
          original_baseline_microdollars_used: 0,
        },
      ]);

      const firstCaller = await createSessionCallerForUser(adminWithoutCreditAccess.id);
      const secondCaller = await createSessionCallerForUser(adminWithoutCreditAccess.id);
      const results = await Promise.all([
        firstCaller.organizations.admin.nextCreditExpiration({
          organizationId: testOrganization.id,
        }),
        secondCaller.organizations.admin.nextCreditExpiration({
          organizationId: testOrganization.id,
        }),
      ]);

      expect(results).toEqual([
        {
          next_credit_expiration_at: futureDate,
          next_credit_expiration_amount: 10_000_000,
        },
        {
          next_credit_expiration_at: futureDate,
          next_credit_expiration_amount: 10_000_000,
        },
      ]);

      const expirationTransactions = await db
        .select()
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.organization_id, testOrganization.id),
            eq(credit_transactions.credit_category, 'credits_expired')
          )
        );
      expect(expirationTransactions).toHaveLength(1);
    });
  });

  describe('nullifyCredits — expiration state', () => {
    beforeEach(async () => {
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 5_000_000,
          microdollars_used: 0,
          microdollars_balance: 5_000_000,
          next_credit_expiration_at: '2024-06-01T00:00:00.000Z',
        })
        .where(eq(organizations.id, testOrganization.id));

      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
    });

    it('should clear next_credit_expiration_at on nullification', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
      });

      const [updatedOrg] = await db
        .select({
          next_credit_expiration_at: organizations.next_credit_expiration_at,
        })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(updatedOrg.next_credit_expiration_at).toBeNull();
    });

    it('should set microdollars_balance to 0 on nullification', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
      });

      const [updatedOrg] = await db
        .select({
          microdollars_balance: organizations.microdollars_balance,
        })
        .from(organizations)
        .where(eq(organizations.id, testOrganization.id));

      expect(updatedOrg.microdollars_balance).toBe(0);
    });
  });

  // Regression for the "credits expiring soon" total keeping stale/removed
  // grants: an admin nullifies credits, then re-grants credits with a new
  // expiration date. The Balance page's expiring-soon total must reflect
  // only the current, still-open grant — not the nullified one on top of it.
  describe('nullifyCredits then re-grant — expiring credits total', () => {
    beforeEach(async () => {
      await db
        .update(organizations)
        .set({
          total_microdollars_acquired: 0,
          microdollars_used: 0,
          microdollars_balance: 0,
          next_credit_expiration_at: null,
        })
        .where(eq(organizations.id, testOrganization.id));

      await db
        .delete(credit_transactions)
        .where(eq(credit_transactions.organization_id, testOrganization.id));
    });

    it('does not double-count a nullified grant after re-granting with a new expiry', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      // 1. Grant $100 expiring in the future.
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 100,
        expiry_date: '2030-01-01T00:00:00.000Z',
      });

      // 2. Remove (nullify) all credits.
      await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
      });

      // 3. Re-add $40 with a different expiration date.
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 40,
        expiry_date: '2030-06-01T00:00:00.000Z',
      });

      const creditBlocks = await caller.organizations.getCreditBlocks({
        organizationId: testOrganization.id,
      });

      const expiringTotal = creditBlocks.creditBlocks
        .filter(block => block.expiry_date !== null)
        .reduce((sum, block) => sum + block.balance_mUsd, 0);

      // Only the $40 re-grant should count as expiring soon; the nullified
      // $100 grant must not still be summed in on top of it.
      expect(expiringTotal).toBe(40_000_000);
      expect(creditBlocks.totalBalance_mUsd).toBe(40_000_000);
    });

    it('retires multiple still-open grants on nullification', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 60,
        expiry_date: '2030-01-01T00:00:00.000Z',
      });
      await caller.organizations.admin.grantCredit({
        organizationId: testOrganization.id,
        amount_usd: 30,
        expiry_date: '2030-02-01T00:00:00.000Z',
      });

      await caller.organizations.admin.nullifyCredits({
        organizationId: testOrganization.id,
      });

      const expiring = await fetchExpiringTransactionsForOrganization(testOrganization.id);
      expect(
        expiring.every(
          lot =>
            lot.amount_microdollars -
              (lot.retired_microdollars ?? 0) -
              (lot.consumed_microdollars ?? 0) ===
            0
        )
      ).toBe(true);

      const creditBlocks = await caller.organizations.getCreditBlocks({
        organizationId: testOrganization.id,
      });
      expect(creditBlocks.totalBalance_mUsd).toBe(0);
      expect(creditBlocks.creditBlocks).toHaveLength(0);
    });
  });

  it('reports saved controls independently of catalog drift and plan', async () => {
    const caller = await createSessionCallerForUser(adminUser.id);
    const prefix = 'Admin provider control fixture';
    const cases = [
      {
        name: 'full',
        settings: { model_allow_list: ['a/x:free', 'b/y'], model_deny_list: ['a/x'] },
        active: false,
      },
      { name: 'pending', settings: { model_allow_list: ['a/x', 'gone/id'] }, active: false },
      {
        name: 'partial',
        settings: { model_allow_list: ['a/x'], model_deny_list: ['b/y:free'] },
        active: true,
      },
      {
        name: 'downgraded with a retained opt-out',
        settings: { model_allow_list: ['a/x', 'b/y'], model_deny_list: ['retired/id'] },
        teams: true,
        active: true,
      },
      { name: 'empty', settings: { model_allow_list: [] }, active: true },
      { name: 'uninitialized', settings: { model_deny_list: [] }, active: false },
      { name: 'legacy', settings: { model_deny_list: ['b/y'] }, active: true },
      { name: 'providers', settings: { provider_allow_list: [] }, active: true },
      {
        name: 'new models',
        settings: { model_allow_list: ['a/x', 'b/y'], disable_new_models: true },
        active: true,
      },
    ];
    const ids: string[] = [];
    try {
      for (const { name, settings, teams } of cases) {
        const org = await createTestOrganization(
          `${prefix} ${name}`,
          adminUser.id,
          0,
          settings,
          teams ?? false
        );
        ids.push(org.id);
      }
      const page = await caller.organizations.admin.list({
        page: 1,
        limit: 25,
        sortBy: 'name',
        sortOrder: 'asc',
        search: prefix,
        mode: 'all',
        include_deleted: false,
      });
      expect(
        Object.fromEntries(page.organizations.map(org => [org.name, org.has_provider_controls]))
      ).toEqual(Object.fromEntries(cases.map(({ name, active }) => [`${prefix} ${name}`, active])));
    } finally {
      await db.delete(organizations).where(inArray(organizations.id, ids));
    }
  });

  it('derives MRR values and subscription_amount_usd sorting from the canonical paid status set', async () => {
    const caller = await createSessionCallerForUser(adminUser.id);
    const prefix = 'Admin MRR status fixture';
    const paidStatuses = PAID_ORGANIZATION_SEAT_SUBSCRIPTION_STATUSES as unknown as string[];
    const transientStatus = 'provider_future_paid_status';
    paidStatuses.push(transientStatus);
    const cases = [
      { name: 'active', status: 'active', amount: 10 },
      { name: 'trialing', status: 'trialing', amount: 20 },
      { name: 'past_due', status: 'past_due', amount: 30 },
      { name: transientStatus, status: transientStatus, amount: 40 },
      { name: 'canceled', status: 'canceled', amount: 99 },
    ] as const;
    const orgIds: string[] = [];
    const purchaseIds: string[] = [];
    try {
      for (const { name, status, amount } of cases) {
        const org = await createTestOrganization(`${prefix} ${name}`, adminUser.id, 0);
        orgIds.push(org.id);
        const [purchase] = await db
          .insert(organization_seats_purchases)
          .values({
            organization_id: org.id,
            subscription_stripe_id: `sub_test_admin_mrr_${name}`,
            subscription_status: status,
            seat_count: 1,
            amount_usd: amount,
            starts_at: '2026-04-01T00:00:00.000Z',
            expires_at: '2027-04-01T00:00:00.000Z',
            billing_cycle: 'yearly',
          })
          .returning();
        if (purchase) purchaseIds.push(purchase.id);
      }

      const page = await caller.organizations.admin.list({
        page: 1,
        limit: 25,
        sortBy: 'subscription_amount_usd',
        sortOrder: 'desc',
        search: prefix,
        mode: 'all',
        include_deleted: false,
      });

      const byName = new Map(page.organizations.map(org => [org.name, org]));
      expect(byName.get(`${prefix} active`)?.subscription_amount_usd).toBe(10);
      expect(byName.get(`${prefix} trialing`)?.subscription_amount_usd).toBe(20);
      expect(byName.get(`${prefix} past_due`)?.subscription_amount_usd).toBe(30);
      expect(byName.get(`${prefix} ${transientStatus}`)?.subscription_amount_usd).toBe(40);
      expect(byName.get(`${prefix} canceled`)?.subscription_amount_usd).toBeNull();

      const paidNamesInOrder = page.organizations
        .filter(org => org.subscription_amount_usd !== null)
        .map(org => org.name);
      expect(paidNamesInOrder).toEqual([
        `${prefix} ${transientStatus}`,
        `${prefix} past_due`,
        `${prefix} trialing`,
        `${prefix} active`,
      ]);
    } finally {
      paidStatuses.pop();
      if (purchaseIds.length > 0) {
        await db
          .delete(organization_seats_purchases)
          .where(inArray(organization_seats_purchases.id, purchaseIds));
      }
      if (orgIds.length > 0) {
        await db.delete(organizations).where(inArray(organizations.id, orgIds));
      }
    }
  });

  it('derives plan metrics from the canonical organization plan values', async () => {
    const caller = await createSessionCallerForUser(adminUser.id);
    const prefix = 'Admin metrics plan fixture';
    const suffix = crypto.randomUUID();
    const before = await caller.organizations.admin.getMetrics();
    const originalPlanOptions = OrganizationPlanSchema.options;
    const orgIds: string[] = [];
    const purchaseIds: string[] = [];

    try {
      const payingTeams = await createTestOrganization(
        `${prefix} paying teams ${suffix}`,
        adminUser.id,
        0
      );
      const payingEnterprise = await createTestOrganization(
        `${prefix} paying enterprise ${suffix}`,
        adminUser.id,
        0
      );
      const deletedTeams = await createTestOrganization(
        `${prefix} deleted teams ${suffix}`,
        adminUser.id,
        0
      );
      const nonPayingEnterprise = await createTestOrganization(
        `${prefix} non-paying enterprise ${suffix}`,
        adminUser.id,
        0
      );
      orgIds.push(payingTeams.id, payingEnterprise.id, deletedTeams.id, nonPayingEnterprise.id);

      await db
        .update(organizations)
        .set({ plan: 'teams', seat_count: 3 })
        .where(eq(organizations.id, payingTeams.id));
      await db
        .update(organizations)
        .set({ plan: 'enterprise', seat_count: 5 })
        .where(eq(organizations.id, payingEnterprise.id));
      await db
        .update(organizations)
        .set({ plan: 'teams', seat_count: 4, deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, deletedTeams.id));
      await db
        .update(organizations)
        .set({ plan: 'enterprise', seat_count: 7 })
        .where(eq(organizations.id, nonPayingEnterprise.id));

      for (const [index, organization] of [payingTeams, payingEnterprise, deletedTeams].entries()) {
        const [purchase] = await db
          .insert(organization_seats_purchases)
          .values({
            organization_id: organization.id,
            subscription_stripe_id: `sub_test_admin_metrics_${suffix}_${index}`,
            subscription_status: 'active',
            seat_count: 1,
            amount_usd: 10,
            starts_at: '2026-04-01T00:00:00.000Z',
            expires_at: '2027-04-01T00:00:00.000Z',
            billing_cycle: 'yearly',
          })
          .returning();
        if (purchase) purchaseIds.push(purchase.id);
      }

      const after = await caller.organizations.admin.getMetrics();
      expect(after).toEqual({
        activeOrgCount: before.activeOrgCount + 2,
        teamsCount: before.teamsCount + 1,
        enterpriseCount: before.enterpriseCount + 1,
        totalSeats: before.totalSeats + 8,
      });

      // Simulate canonical plan drift: if 'enterprise' were removed from the
      // canonical schema, metrics must stop counting it rather than relying on
      // a hardcoded literal.
      Object.defineProperty(OrganizationPlanSchema, 'options', {
        configurable: true,
        writable: true,
        value: ['teams'],
      });
      const afterDrift = await caller.organizations.admin.getMetrics();
      expect(afterDrift).toEqual({
        activeOrgCount: before.activeOrgCount + 2,
        teamsCount: before.teamsCount + 1,
        enterpriseCount: before.enterpriseCount,
        totalSeats: before.totalSeats + 8,
      });
    } finally {
      Object.defineProperty(OrganizationPlanSchema, 'options', {
        configurable: true,
        writable: true,
        value: originalPlanOptions,
      });
      if (purchaseIds.length > 0) {
        await db
          .delete(organization_seats_purchases)
          .where(inArray(organization_seats_purchases.id, purchaseIds));
      }
      if (orgIds.length > 0) {
        await cleanupHierarchyFixtures([], orgIds);
      }
    }
  });

  // Regressions for the count query branches:
  //   - the stripe_status branch joins latestSubscriptions; previously the
  //     countQuery omitted that join, so any stripe_status value referenced
  //     an alias missing from the FROM clause and Postgres rejected it
  //   - the no-filter branch must not join latestSubscriptions (avoidable
  //     historical-subscription-table work on every list request)
  describe('list — count query', () => {
    it('returns a total when stripe_status filter is set', async () => {
      const [purchase] = await db
        .insert(organization_seats_purchases)
        .values({
          organization_id: testOrganization.id,
          subscription_stripe_id: 'sub_test_admin_list_stripe_status',
          subscription_status: 'active',
          seat_count: 2,
          amount_usd: 42,
          starts_at: '2026-04-01T00:00:00.000Z',
          expires_at: '2027-04-01T00:00:00.000Z',
          billing_cycle: 'yearly',
        })
        .returning();

      try {
        const caller = await createSessionCallerForUser(adminUser.id);
        const result = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'desc',
          search: '',
          mode: 'all',
          include_deleted: false,
          stripe_status: 'active',
        });

        expect(result.organizations).toBeDefined();
        expect(result.pagination).toBeDefined();
        expect(typeof result.pagination.total).toBe('number');
      } finally {
        if (purchase) {
          await db
            .delete(organization_seats_purchases)
            .where(eq(organization_seats_purchases.id, purchase.id));
        }
      }
    });

    it('returns a total when no stripe_status filter is set', async () => {
      const caller = await createSessionCallerForUser(adminUser.id);
      const result = await caller.organizations.admin.list({
        page: 1,
        limit: 25,
        sortBy: 'name',
        sortOrder: 'desc',
        search: '',
        mode: 'all',
        include_deleted: false,
      });

      expect(result.organizations).toBeDefined();
      expect(result.pagination).toBeDefined();
      expect(typeof result.pagination.total).toBe('number');
    });

    it('does not overcount multi-member orgs when has_multiple_users is off', async () => {
      const searchName = `Admin Count No Member Join ${crypto.randomUUID()}`;
      const org = await createTestOrganization(searchName, adminUser.id, 0);
      const member = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@count-no-member-join.example.com`,
      });

      try {
        await addUserToOrganization(org.id, member.id, 'member');

        const caller = await createSessionCallerForUser(adminUser.id);
        const result = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'desc',
          search: searchName,
          mode: 'all',
          include_deleted: false,
          has_multiple_users: false,
        });

        expect(result.organizations.map(organization => organization.id)).toEqual([org.id]);
        expect(result.pagination.total).toBe(1);
      } finally {
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });

    it('counts only non-bot non-billing-manager users for has_multiple_users totals', async () => {
      const searchName = `Admin Count Excluded Members ${crypto.randomUUID()}`;
      const org = await createTestOrganization(searchName, adminUser.id, 0);
      const billingManager = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@billing-manager.example.com`,
      });
      const bot = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@bot.example.com`,
        is_bot: true,
      });
      const member = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@regular-member.example.com`,
      });

      try {
        await addUserToOrganization(org.id, billingManager.id, 'billing_manager');
        await addUserToOrganization(org.id, bot.id, 'member');

        const caller = await createSessionCallerForUser(adminUser.id);
        const resultBeforeRegularMember = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'desc',
          search: searchName,
          mode: 'all',
          include_deleted: false,
          has_multiple_users: true,
        });

        expect(resultBeforeRegularMember.organizations).toEqual([]);
        expect(resultBeforeRegularMember.pagination.total).toBe(0);

        await addUserToOrganization(org.id, member.id, 'member');

        const resultAfterRegularMember = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'desc',
          search: searchName,
          mode: 'all',
          include_deleted: false,
          has_multiple_users: true,
        });

        expect(resultAfterRegularMember.organizations.map(organization => organization.id)).toEqual(
          [org.id]
        );
        expect(resultAfterRegularMember.pagination.total).toBe(1);
      } finally {
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });
  });

  describe('getHierarchy', () => {
    it('returns parent and child organization summaries', async () => {
      const searchPrefix = `Admin Org Hierarchy ${crypto.randomUUID()}`;
      const grandparentOrganization = await createTestOrganization(
        `${searchPrefix} grandparent`,
        adminUser.id,
        0
      );
      const parentOrganization = await createTestOrganization(
        `${searchPrefix} parent`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `${searchPrefix} child`,
        adminUser.id,
        0
      );
      const siblingOrganization = await createTestOrganization(
        `${searchPrefix} sibling`,
        adminUser.id,
        0
      );

      try {
        await db
          .update(organizations)
          .set({ parent_organization_id: grandparentOrganization.id })
          .where(eq(organizations.id, parentOrganization.id));
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(inArray(organizations.id, [childOrganization.id, siblingOrganization.id]));

        const caller = await createSessionCallerForUser(adminUser.id);
        const childHierarchy = await caller.organizations.admin.getHierarchy({
          organizationId: childOrganization.id,
        });
        const parentHierarchy = await caller.organizations.admin.getHierarchy({
          organizationId: parentOrganization.id,
        });

        const noDirectoryBinding = {
          directory_id: null,
          directory_group_id: null,
          directory_idp_id: null,
        };
        expect(childHierarchy.parent).toEqual({
          id: parentOrganization.id,
          name: parentOrganization.name,
          ...noDirectoryBinding,
        });
        expect(childHierarchy.ancestors).toEqual([
          { id: parentOrganization.id, name: parentOrganization.name, ...noDirectoryBinding },
          {
            id: grandparentOrganization.id,
            name: grandparentOrganization.name,
            ...noDirectoryBinding,
          },
        ]);
        expect(childHierarchy.children).toEqual([]);
        expect(childHierarchy.directory_id).toBeNull();
        expect(parentHierarchy.parent).toEqual({
          id: grandparentOrganization.id,
          name: grandparentOrganization.name,
          ...noDirectoryBinding,
        });
        expect(parentHierarchy.ancestors).toEqual([
          {
            id: grandparentOrganization.id,
            name: grandparentOrganization.name,
            ...noDirectoryBinding,
          },
        ]);
        expect(parentHierarchy.children).toEqual([
          { id: childOrganization.id, name: childOrganization.name, ...noDirectoryBinding },
          { id: siblingOrganization.id, name: siblingOrganization.name, ...noDirectoryBinding },
        ]);
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(
            inArray(organizations.id, [
              childOrganization.id,
              siblingOrganization.id,
              parentOrganization.id,
            ])
          );
        await db
          .delete(organizations)
          .where(
            inArray(organizations.id, [
              childOrganization.id,
              siblingOrganization.id,
              parentOrganization.id,
              grandparentOrganization.id,
            ])
          );
      }
    });
  });

  describe('hierarchy management', () => {
    it('creates an empty child organization under a parent organization', async () => {
      const searchPrefix = `Admin Create Child Org ${crypto.randomUUID()}`;
      const parentOrganization = await createTestOrganization(
        `${searchPrefix} parent`,
        adminUser.id,
        0
      );
      const caller = await createSessionCallerForUser(adminUser.id);
      let childOrganizationId: string | null = null;

      try {
        const result = await caller.organizations.admin.create({
          name: `${searchPrefix} child`,
          parentOrganizationId: parentOrganization.id,
        });
        childOrganizationId = result.organization.id;

        const [childOrganization] = await db
          .select({
            parent_organization_id: organizations.parent_organization_id,
            require_seats: organizations.require_seats,
            free_trial_end_at: organizations.free_trial_end_at,
            settings: organizations.settings,
            member_count: sql<number>`(
              SELECT COUNT(*)::int
              FROM ${organization_memberships}
              WHERE ${organization_memberships.organization_id} = ${organizations.id}
            )`,
          })
          .from(organizations)
          .where(eq(organizations.id, childOrganizationId));

        expect(result.organization.parent_organization_id).toBe(parentOrganization.id);
        expect(result.organization.require_seats).toBe(false);
        expect(result.organization.free_trial_end_at).toBeNull();
        expect(result.organization.settings).not.toHaveProperty('suppress_trial_messaging');
        expect(childOrganization.parent_organization_id).toBe(parentOrganization.id);
        expect(childOrganization.require_seats).toBe(false);
        expect(childOrganization.free_trial_end_at).toBeNull();
        expect(childOrganization.settings).not.toHaveProperty('suppress_trial_messaging');
        expect(childOrganization.member_count).toBe(0);
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.parent_organization_id, parentOrganization.id));
        if (childOrganizationId) {
          await db.delete(organizations).where(eq(organizations.id, childOrganizationId));
        }
        await db.delete(organizations).where(eq(organizations.id, parentOrganization.id));
      }
    });

    it('rejects creating a child under an existing child without inserting an organization', async () => {
      const searchPrefix = `Admin Nested Child ${crypto.randomUUID()}`;
      const rootOrganization = await createTestOrganization(
        `${searchPrefix} root`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `${searchPrefix} child`,
        adminUser.id,
        0
      );
      const grandchildName = `${searchPrefix} grandchild`;

      let hierarchySelectCount = 0;
      const commitTransaction = db.transaction.bind(db);
      const transactionSpy = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
        return commitTransaction(async tx => {
          const selectSpy = jest.spyOn(tx, 'select');
          try {
            return await run(tx);
          } finally {
            hierarchySelectCount = selectSpy.mock.calls.length;
          }
        });
      });

      try {
        await db
          .update(organizations)
          .set({ parent_organization_id: rootOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.create({
            name: grandchildName,
            parentOrganizationId: childOrganization.id,
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'Cannot add child organizations to an organization that is already a child',
        });
        expect(hierarchySelectCount).toBe(1);

        const [createdOrganization] = await db
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.name, grandchildName))
          .limit(1);
        expect(createdOrganization).toBeUndefined();
      } finally {
        transactionSpy.mockRestore();
        await db.delete(organizations).where(eq(organizations.name, grandchildName));
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childOrganization.id));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [childOrganization.id, rootOrganization.id]));
      }
    });

    it('sets an existing organization as a child organization', async () => {
      const searchPrefix = `Admin Set Child Org ${crypto.randomUUID()}`;
      const parentOrganization = await createTestOrganization(
        `${searchPrefix} parent`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `${searchPrefix} child`,
        adminUser.id,
        0
      );

      try {
        const caller = await createSessionCallerForUser(adminUser.id);
        await caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: parentOrganization.id,
        });

        expect(syncOrganizationStripeRootMetadata).toHaveBeenCalledWith(childOrganization.id);

        const hierarchy = await caller.organizations.admin.getHierarchy({
          organizationId: parentOrganization.id,
        });
        const [updatedChildOrganization] = await db
          .select({
            require_seats: organizations.require_seats,
            free_trial_end_at: organizations.free_trial_end_at,
            settings: organizations.settings,
          })
          .from(organizations)
          .where(eq(organizations.id, childOrganization.id));

        expect(hierarchy.children).toContainEqual({
          id: childOrganization.id,
          name: childOrganization.name,
          directory_id: null,
          directory_group_id: null,
          directory_idp_id: null,
        });
        expect(updatedChildOrganization.require_seats).toBe(false);
        expect(updatedChildOrganization.free_trial_end_at).toBeNull();
        expect(updatedChildOrganization.settings).not.toHaveProperty('suppress_trial_messaging');
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childOrganization.id));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [childOrganization.id, parentOrganization.id]));
      }
    });

    it('attaches a child to an enrolled root owning an SSO domain', async () => {
      const parent = await createTestOrganization('Enrolled SSO root', adminUser.id, 0);
      const child = await createTestOrganization('Standalone organization', adminUser.id, 0);
      const previous = process.env;
      try {
        await db
          .update(organizations)
          .set({ sso_domain: `${parent.id}.example.test` })
          .where(eq(organizations.id, parent.id));
        // A version row a previous release wrote for the retired organization stream. Nothing
        // reads it now, so it must not refuse the hierarchy write.
        await db.insert(uts_web_authority_versions).values({
          stream: 'organization',
          subject: parent.id,
          hold_required: true,
          source_version: 1,
        });
        process.env = {
          ...previous,
          UTS_BROWSER_SESSIONS: 'on',
        };
        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.setParent({
            organizationId: child.id,
            parentOrganizationId: parent.id,
          })
        ).resolves.toBeDefined();
        const [row] = await db.select().from(organizations).where(eq(organizations.id, child.id));
        expect(row.parent_organization_id).toBe(parent.id);
      } finally {
        process.env = previous;
        await db
          .delete(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, parent.id));
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, child.id));
        await db.delete(organizations).where(eq(organizations.id, child.id));
        await db.delete(organizations).where(eq(organizations.id, parent.id));
      }
    });

    it('moves the Anthropic user profile id with the parent organization', async () => {
      const searchPrefix = `Admin Profile Hierarchy ${crypto.randomUUID()}`;
      const parentOrganization = await createTestOrganization(
        `${searchPrefix} parent`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `${searchPrefix} child`,
        adminUser.id,
        0
      );
      const readProfileId = async (organizationId: string) => {
        const [row] = await db
          .select({ id: organizations.anthropic_user_profile_id })
          .from(organizations)
          .where(eq(organizations.id, organizationId));
        return row.id;
      };

      try {
        await db
          .update(organizations)
          .set({ anthropic_user_profile_id: 'uprof_parent' })
          .where(eq(organizations.id, parentOrganization.id));
        await db
          .update(organizations)
          .set({ anthropic_user_profile_id: 'uprof_child_own' })
          .where(eq(organizations.id, childOrganization.id));
        const caller = await createSessionCallerForUser(adminUser.id);

        await caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: parentOrganization.id,
        });
        expect(await readProfileId(childOrganization.id)).toBe('uprof_parent');

        await caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: null,
        });
        expect(await readProfileId(childOrganization.id)).toBeNull();
        expect(await readProfileId(parentOrganization.id)).toBe('uprof_parent');

        await db
          .update(organizations)
          .set({ anthropic_user_profile_id: null })
          .where(eq(organizations.id, parentOrganization.id));
        await db
          .update(organizations)
          .set({ anthropic_user_profile_id: 'uprof_child_own' })
          .where(eq(organizations.id, childOrganization.id));
        await caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: parentOrganization.id,
        });
        expect(await readProfileId(childOrganization.id)).toBeNull();
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childOrganization.id));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [childOrganization.id, parentOrganization.id]));
      }
    });

    it('revokes inherited UTS access and Cloud Agent streams when detaching a child organization', async () => {
      const inheritedOnly = await insertTestUser();
      const demotedDirectMember = await insertTestUser();
      const retainedDirectOwner = await insertTestUser();
      const parentOrganization = await createTestOrganization(
        `Detach parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `Detach child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const previousEnv = process.env;

      try {
        await addUserToOrganization(parentOrganization.id, inheritedOnly.id, 'admin');
        await addUserToOrganization(parentOrganization.id, demotedDirectMember.id, 'admin');
        await addUserToOrganization(childOrganization.id, demotedDirectMember.id, 'member');
        await addUserToOrganization(parentOrganization.id, retainedDirectOwner.id, 'admin');
        await addUserToOrganization(childOrganization.id, retainedDirectOwner.id, 'owner');
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        process.env = { ...previousEnv, VERCEL_ENV: 'development', UTS_BROWSER_SESSIONS: 'on' };
        delete process.env.VERCEL;
        delete process.env.VERCEL_TARGET_ENV;
        const caller = await createSessionCallerForUser(adminUser.id);
        await caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: null,
        });

        const rows = await db
          .select({
            subject: uts_web_authority_outbox.subject,
            kind: uts_web_authority_outbox.kind,
            body: uts_web_authority_outbox.body,
          })
          .from(uts_web_authority_outbox)
          .where(
            inArray(uts_web_authority_outbox.subject, [
              inheritedOnly.id,
              demotedDirectMember.id,
              retainedDirectOwner.id,
            ])
          );

        expect(rows).toEqual(
          expect.arrayContaining([
            {
              subject: inheritedOnly.id,
              kind: 'membership-removed',
              body: {
                actor: `user:${adminUser.id}`,
                org_id: childOrganization.id,
                change: 'removed',
                notify: [adminUser.id, retainedDirectOwner.id].sort(),
              },
            },
            {
              subject: demotedDirectMember.id,
              kind: 'membership-removed',
              body: {
                actor: `user:${adminUser.id}`,
                org_id: childOrganization.id,
                change: 'demoted',
                notify: [adminUser.id, retainedDirectOwner.id].sort(),
              },
            },
          ])
        );
        expect(rows).toHaveLength(2);
        expect(rows.some(row => row.subject === retainedDirectOwner.id)).toBe(false);

        await runScheduledAfterResponse();
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
          inheritedOnly.id,
          childOrganization.id,
          { allSessions: true }
        );
        expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(
          inheritedOnly.id,
          childOrganization.id
        );
        expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalledWith(
          demotedDirectMember.id,
          childOrganization.id,
          expect.anything()
        );
        expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(
          demotedDirectMember.id,
          childOrganization.id
        );
        expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalledWith(
          retainedDirectOwner.id,
          childOrganization.id,
          expect.anything()
        );
      } finally {
        process.env = previousEnv;
        await cleanupHierarchyFixtures(
          [inheritedOnly.id, demotedDirectMember.id, retainedDirectOwner.id],
          [childOrganization.id, parentOrganization.id]
        );
      }
    });

    it('evaluates former parent managers against direct and new-parent authority when reparenting', async () => {
      const formerParentOnly = await insertTestUser();
      const demotedBilling = await insertTestUser();
      const demotedManaging = await insertTestUser();
      const retainedByNewParent = await insertTestUser();
      const retainedByDirectMembership = await insertTestUser();
      const oldParent = await createTestOrganization(
        `Reparent old ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const newParent = await createTestOrganization(
        `Reparent new ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `Reparent child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const previousEnv = process.env;

      try {
        await addUserToOrganization(oldParent.id, formerParentOnly.id, 'admin');
        await addUserToOrganization(oldParent.id, demotedBilling.id, 'billing_manager');
        await addUserToOrganization(childOrganization.id, demotedBilling.id, 'member');
        await addUserToOrganization(oldParent.id, demotedManaging.id, 'admin');
        await addUserToOrganization(newParent.id, demotedManaging.id, 'billing_manager');
        await addUserToOrganization(oldParent.id, retainedByNewParent.id, 'admin');
        await addUserToOrganization(newParent.id, retainedByNewParent.id, 'owner');
        await addUserToOrganization(oldParent.id, retainedByDirectMembership.id, 'admin');
        await addUserToOrganization(newParent.id, retainedByDirectMembership.id, 'admin');
        await addUserToOrganization(childOrganization.id, retainedByDirectMembership.id, 'member');
        await db
          .update(organizations)
          .set({ parent_organization_id: oldParent.id })
          .where(eq(organizations.id, childOrganization.id));

        process.env = { ...previousEnv, VERCEL_ENV: 'development', UTS_BROWSER_SESSIONS: 'on' };
        delete process.env.VERCEL;
        delete process.env.VERCEL_TARGET_ENV;
        const caller = await createSessionCallerForUser(adminUser.id);
        await caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: newParent.id,
        });

        const rows = await db
          .select({
            subject: uts_web_authority_outbox.subject,
            kind: uts_web_authority_outbox.kind,
            body: uts_web_authority_outbox.body,
          })
          .from(uts_web_authority_outbox)
          .where(
            inArray(uts_web_authority_outbox.subject, [
              formerParentOnly.id,
              demotedBilling.id,
              demotedManaging.id,
              retainedByNewParent.id,
              retainedByDirectMembership.id,
            ])
          );

        expect(rows).toEqual(
          expect.arrayContaining([
            {
              subject: formerParentOnly.id,
              kind: 'membership-removed',
              body: {
                actor: `user:${adminUser.id}`,
                org_id: childOrganization.id,
                change: 'removed',
                notify: [adminUser.id],
              },
            },
            {
              subject: demotedBilling.id,
              kind: 'membership-removed',
              body: {
                actor: `user:${adminUser.id}`,
                org_id: childOrganization.id,
                change: 'demoted',
                notify: [adminUser.id],
              },
            },
            {
              subject: demotedManaging.id,
              kind: 'membership-removed',
              body: {
                actor: `user:${adminUser.id}`,
                org_id: childOrganization.id,
                change: 'demoted',
                notify: [adminUser.id],
              },
            },
          ])
        );
        expect(rows).toHaveLength(3);

        await runScheduledAfterResponse();
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
          formerParentOnly.id,
          childOrganization.id,
          { allSessions: true }
        );
        expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(
          formerParentOnly.id,
          childOrganization.id
        );
        expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(
          demotedBilling.id,
          childOrganization.id
        );
        expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(
          demotedManaging.id,
          childOrganization.id
        );
        expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(
          retainedByNewParent.id,
          childOrganization.id
        );
        expect(closeCloudAgentOrgStreams).not.toHaveBeenCalledWith(
          retainedByDirectMembership.id,
          childOrganization.id
        );
      } finally {
        process.env = previousEnv;
        await cleanupHierarchyFixtures(
          [
            formerParentOnly.id,
            demotedBilling.id,
            demotedManaging.id,
            retainedByNewParent.id,
            retainedByDirectMembership.id,
          ],
          [childOrganization.id, oldParent.id, newParent.id]
        );
      }
    });

    it('does not treat members of a soft-deleted former parent as inherited managers', async () => {
      const formerParentManager = await insertTestUser();
      const parentOrganization = await createTestOrganization(
        `Deleted parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `Deleted parent child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const previousEnv = process.env;

      try {
        await addUserToOrganization(parentOrganization.id, formerParentManager.id, 'admin');
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, childOrganization.id));
        await db
          .update(organizations)
          .set({ deleted_at: new Date().toISOString() })
          .where(eq(organizations.id, parentOrganization.id));

        process.env = { ...previousEnv, VERCEL_ENV: 'development', UTS_BROWSER_SESSIONS: 'on' };
        delete process.env.VERCEL;
        delete process.env.VERCEL_TARGET_ENV;
        const caller = await createSessionCallerForUser(adminUser.id);
        await caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: null,
        });

        const rows = await db
          .select({ subject: uts_web_authority_outbox.subject })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, formerParentManager.id));
        expect(rows).toEqual([]);
        await runScheduledAfterResponse();
        expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalledWith(
          formerParentManager.id,
          childOrganization.id,
          expect.anything()
        );
      } finally {
        process.env = previousEnv;
        await cleanupHierarchyFixtures(
          [formerParentManager.id],
          [childOrganization.id, parentOrganization.id]
        );
      }
    });

    it('revokes removed former parent member resources and shares in the child organization', async () => {
      const removedManager = await insertTestUser();
      const demotedMember = await insertTestUser();
      const parentOrganization = await createTestOrganization(
        `Resources parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `Resources child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const previousEnv = process.env;
      const instanceIds: string[] = [];
      const removedSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
      const demotedSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
      const removedPublicId = crypto.randomUUID();
      const demotedPublicId = crypto.randomUUID();
      const removedShareId = crypto.randomUUID();
      const demotedShareId = crypto.randomUUID();

      try {
        await addUserToOrganization(parentOrganization.id, removedManager.id, 'admin');
        await addUserToOrganization(parentOrganization.id, demotedMember.id, 'admin');
        await addUserToOrganization(childOrganization.id, demotedMember.id, 'member');
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        const [removedInstance] = await db
          .insert(kiloclaw_instances)
          .values({
            user_id: removedManager.id,
            organization_id: childOrganization.id,
            sandbox_id: `sandbox_${crypto.randomUUID()}`,
          })
          .returning({ id: kiloclaw_instances.id });
        instanceIds.push(removedInstance.id);
        const [demotedInstance] = await db
          .insert(kiloclaw_instances)
          .values({
            user_id: demotedMember.id,
            organization_id: childOrganization.id,
            sandbox_id: `sandbox_${crypto.randomUUID()}`,
          })
          .returning({ id: kiloclaw_instances.id });
        instanceIds.push(demotedInstance.id);
        await db.insert(cli_sessions_v2).values([
          {
            session_id: removedSessionId,
            kilo_user_id: removedManager.id,
            organization_id: childOrganization.id,
            public_id: removedPublicId,
          },
          {
            session_id: demotedSessionId,
            kilo_user_id: demotedMember.id,
            organization_id: childOrganization.id,
            public_id: demotedPublicId,
          },
        ]);
        await db.insert(shared_cloud_agent_sessions).values([
          {
            public_id: removedShareId,
            kilo_user_id: removedManager.id,
            organization_id: childOrganization.id,
            session_id: removedSessionId,
            cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
          },
          {
            public_id: demotedShareId,
            kilo_user_id: demotedMember.id,
            organization_id: childOrganization.id,
            session_id: demotedSessionId,
            cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
          },
        ]);

        process.env = { ...previousEnv, VERCEL_ENV: 'development', UTS_BROWSER_SESSIONS: 'on' };
        delete process.env.VERCEL;
        delete process.env.VERCEL_TARGET_ENV;
        const caller = await createSessionCallerForUser(adminUser.id);
        await caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: null,
        });

        const instances = await db
          .select({ id: kiloclaw_instances.id, destroyedAt: kiloclaw_instances.destroyed_at })
          .from(kiloclaw_instances)
          .where(inArray(kiloclaw_instances.id, instanceIds));
        const destroyedAtById = new Map(instances.map(row => [row.id, row.destroyedAt]));
        expect(destroyedAtById.get(removedInstance.id)).not.toBeNull();
        expect(destroyedAtById.get(demotedInstance.id)).toBeNull();

        const sessions = await db
          .select({ sessionId: cli_sessions_v2.session_id, publicId: cli_sessions_v2.public_id })
          .from(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.session_id, [removedSessionId, demotedSessionId]));
        const publicIdBySession = new Map(sessions.map(row => [row.sessionId, row.publicId]));
        expect(publicIdBySession.get(removedSessionId)).toBeNull();
        expect(publicIdBySession.get(demotedSessionId)).toBe(demotedPublicId);

        const shares = await db
          .select({
            publicId: shared_cloud_agent_sessions.public_id,
            revokedAt: shared_cloud_agent_sessions.revoked_at,
          })
          .from(shared_cloud_agent_sessions)
          .where(inArray(shared_cloud_agent_sessions.public_id, [removedShareId, demotedShareId]));
        const revokedAtByShare = new Map(shares.map(row => [row.publicId, row.revokedAt]));
        expect(revokedAtByShare.get(removedShareId)).not.toBeNull();
        expect(revokedAtByShare.get(demotedShareId)).toBeNull();

        await runScheduledAfterResponse();
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
          removedManager.id,
          childOrganization.id,
          { allSessions: true }
        );
        expect(mockDestroy).toHaveBeenCalledWith(
          removedManager.id,
          removedInstance.id,
          expect.objectContaining({ reason: 'org_member_cleanup', signal: expect.any(AbortSignal) })
        );
        expect(mockDestroy).not.toHaveBeenCalledWith(
          demotedMember.id,
          demotedInstance.id,
          expect.anything()
        );
      } finally {
        process.env = previousEnv;
        await db
          .delete(shared_cloud_agent_sessions)
          .where(inArray(shared_cloud_agent_sessions.public_id, [removedShareId, demotedShareId]));
        await db
          .delete(cli_sessions_v2)
          .where(inArray(cli_sessions_v2.session_id, [removedSessionId, demotedSessionId]));
        if (instanceIds.length > 0) {
          await db.delete(kiloclaw_instances).where(inArray(kiloclaw_instances.id, instanceIds));
        }
        await cleanupHierarchyFixtures(
          [removedManager.id, demotedMember.id],
          [childOrganization.id, parentOrganization.id]
        );
      }
    });

    it('refuses to detach a child when a removed former parent manager requires a hold', async () => {
      const formerParentManager = await insertTestUser();
      const parentOrganization = await createTestOrganization(
        `Hold parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `Hold child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const previousEnv = process.env;

      try {
        await addUserToOrganization(parentOrganization.id, formerParentManager.id, 'admin');
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, childOrganization.id));
        await db.insert(uts_web_authority_versions).values({
          stream: 'user',
          subject: formerParentManager.id,
          source_version: 40,
          hold_required: true,
        });

        process.env = {
          ...previousEnv,
          VERCEL_ENV: 'development',
          UTS_BROWSER_SESSIONS: 'on',
        };
        delete process.env.VERCEL;
        delete process.env.VERCEL_TARGET_ENV;
        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.setParent({
            organizationId: childOrganization.id,
            parentOrganizationId: null,
          })
        ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

        const [child] = await db
          .select({ parent: organizations.parent_organization_id })
          .from(organizations)
          .where(eq(organizations.id, childOrganization.id));
        expect(child?.parent).toBe(parentOrganization.id);
        const rows = await db
          .select({ subject: uts_web_authority_outbox.subject })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, formerParentManager.id));
        expect(rows).toEqual([]);
      } finally {
        process.env = previousEnv;
        await cleanupHierarchyFixtures(
          [formerParentManager.id],
          [childOrganization.id, parentOrganization.id]
        );
      }
    });

    it('invalidates removed former parent managers even when review-link cleanup fails', async () => {
      const formerParentManager = await insertTestUser();
      const parentOrganization = await createTestOrganization(
        `Cleanup parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `Cleanup child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const previousEnv = process.env;

      try {
        await addUserToOrganization(parentOrganization.id, formerParentManager.id, 'admin');
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        process.env = { ...previousEnv, VERCEL_ENV: 'development', UTS_BROWSER_SESSIONS: 'on' };
        delete process.env.VERCEL;
        delete process.env.VERCEL_TARGET_ENV;
        jest
          .mocked(disconnectLeavingFamilyReviewLinks)
          .mockRejectedValueOnce(new Error('review link cleanup failed'));
        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.setParent({
            organizationId: childOrganization.id,
            parentOrganizationId: null,
          })
        ).rejects.toThrow('review link cleanup failed');

        await runScheduledAfterResponse();
        expect(invalidateOrganizationSessionAccess).toHaveBeenCalledWith(
          formerParentManager.id,
          childOrganization.id,
          { allSessions: true }
        );
        expect(closeCloudAgentOrgStreams).toHaveBeenCalledWith(
          formerParentManager.id,
          childOrganization.id
        );
      } finally {
        process.env = previousEnv;
        await cleanupHierarchyFixtures(
          [formerParentManager.id],
          [childOrganization.id, parentOrganization.id]
        );
      }
    });

    it('classifies former parent managers after a concurrent membership change commits', async () => {
      const formerParentManager = await insertTestUser();
      const parentOrganization = await createTestOrganization(
        `Concurrent parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `Concurrent child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const previousEnv = process.env;
      const blockerReady = Promise.withResolvers<void>();
      const releaseBlocker = Promise.withResolvers<void>();
      let blockerPid = 0;
      let blocker: Promise<unknown> | undefined;

      try {
        await addUserToOrganization(parentOrganization.id, formerParentManager.id, 'admin');
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        process.env = { ...previousEnv, VERCEL_ENV: 'development', UTS_BROWSER_SESSIONS: 'on' };
        delete process.env.VERCEL;
        delete process.env.VERCEL_TARGET_ENV;
        const caller = await createSessionCallerForUser(adminUser.id);

        blocker = db.transaction(async tx => {
          await tx
            .update(organization_memberships)
            .set({ role: 'member' })
            .where(
              and(
                eq(organization_memberships.organization_id, parentOrganization.id),
                eq(organization_memberships.kilo_user_id, formerParentManager.id)
              )
            );
          const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          blockerPid = rows[0]!.pid;
          blockerReady.resolve();
          await releaseBlocker.promise;
        });
        await blockerReady.promise;
        const moving = caller.organizations.admin.setParent({
          organizationId: childOrganization.id,
          parentOrganizationId: null,
        });
        void moving.catch(() => undefined);
        try {
          await waitForLockWaiter(blockerPid);
        } finally {
          releaseBlocker.resolve();
          await blocker;
        }
        await moving;

        const rows = await db
          .select({ subject: uts_web_authority_outbox.subject })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, formerParentManager.id));
        expect(rows).toEqual([]);
        await runScheduledAfterResponse();
        expect(invalidateOrganizationSessionAccess).not.toHaveBeenCalledWith(
          formerParentManager.id,
          childOrganization.id,
          expect.anything()
        );
      } finally {
        releaseBlocker.resolve();
        await blocker?.catch(() => undefined);
        process.env = previousEnv;
        await cleanupHierarchyFixtures(
          [formerParentManager.id],
          [childOrganization.id, parentOrganization.id]
        );
      }
    });

    it('only returns addable organizations from child autocomplete search', async () => {
      const searchPrefix = `Admin Addable Child Search ${crypto.randomUUID()}`;
      const parentOrganization = await createTestOrganization(
        `${searchPrefix} parent`,
        adminUser.id,
        0
      );
      const directChildOrganization = await createTestOrganization(
        `${searchPrefix} direct child`,
        adminUser.id,
        0
      );
      const parentCandidate = await createTestOrganization(
        `${searchPrefix} has child`,
        adminUser.id,
        0
      );
      const childOfCandidate = await createTestOrganization(
        `${searchPrefix} child of candidate`,
        adminUser.id,
        0
      );
      const addableOrganization = await createTestOrganization(
        `${searchPrefix} addable`,
        adminUser.id,
        0
      );

      try {
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, directChildOrganization.id));
        await db
          .update(organizations)
          .set({ parent_organization_id: parentCandidate.id })
          .where(eq(organizations.id, childOfCandidate.id));

        const caller = await createSessionCallerForUser(adminUser.id);
        const results = await caller.organizations.admin.search({
          search: searchPrefix,
          limit: 20,
          childOfOrganizationId: parentOrganization.id,
        });

        expect(results.map(organization => organization.id)).toEqual([addableOrganization.id]);
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(inArray(organizations.id, [directChildOrganization.id, childOfCandidate.id]));
        await db
          .delete(organizations)
          .where(
            inArray(organizations.id, [
              addableOrganization.id,
              childOfCandidate.id,
              parentCandidate.id,
              directChildOrganization.id,
              parentOrganization.id,
            ])
          );
      }
    });

    it('returns no addable autocomplete results when the target parent is a child', async () => {
      const searchPrefix = `Admin Child Target Search ${crypto.randomUUID()}`;
      const rootOrganization = await createTestOrganization(
        `${searchPrefix} root`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `${searchPrefix} child`,
        adminUser.id,
        0
      );
      const candidateOrganization = await createTestOrganization(
        `${searchPrefix} candidate`,
        adminUser.id,
        0
      );

      try {
        await db
          .update(organizations)
          .set({ parent_organization_id: rootOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        const caller = await createSessionCallerForUser(adminUser.id);
        const results = await caller.organizations.admin.search({
          search: searchPrefix,
          limit: 20,
          childOfOrganizationId: childOrganization.id,
        });

        expect(results).toEqual([]);
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, childOrganization.id));
        await db
          .delete(organizations)
          .where(
            inArray(organizations.id, [
              candidateOrganization.id,
              childOrganization.id,
              rootOrganization.id,
            ])
          );
      }
    });

    it('rejects hierarchy cycles', async () => {
      const searchPrefix = `Admin Hierarchy Cycle ${crypto.randomUUID()}`;
      const parentOrganization = await createTestOrganization(
        `${searchPrefix} parent`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `${searchPrefix} child`,
        adminUser.id,
        0
      );

      try {
        await db
          .update(organizations)
          .set({ parent_organization_id: parentOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.setParent({
            organizationId: parentOrganization.id,
            parentOrganizationId: childOrganization.id,
          })
        ).rejects.toThrow(
          'Cannot add a parent to an organization that already has child organizations'
        );
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(inArray(organizations.id, [childOrganization.id, parentOrganization.id]));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [childOrganization.id, parentOrganization.id]));
      }
    });

    it('rejects adding child organizations to a child organization', async () => {
      const searchPrefix = `Admin Child Parent ${crypto.randomUUID()}`;
      const rootOrganization = await createTestOrganization(
        `${searchPrefix} root`,
        adminUser.id,
        0
      );
      const childOrganization = await createTestOrganization(
        `${searchPrefix} child`,
        adminUser.id,
        0
      );
      const newChildOrganization = await createTestOrganization(
        `${searchPrefix} new child`,
        adminUser.id,
        0
      );

      try {
        await db
          .update(organizations)
          .set({ parent_organization_id: rootOrganization.id })
          .where(eq(organizations.id, childOrganization.id));

        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.setParent({
            organizationId: newChildOrganization.id,
            parentOrganizationId: childOrganization.id,
          })
        ).rejects.toThrow(
          'Cannot add child organizations to an organization that is already a child'
        );

        await expect(
          caller.organizations.admin.create({
            name: `${searchPrefix} created child`,
            parentOrganizationId: childOrganization.id,
          })
        ).rejects.toThrow(
          'Cannot add child organizations to an organization that is already a child'
        );
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(inArray(organizations.id, [childOrganization.id, newChildOrganization.id]));
        await db
          .delete(organizations)
          .where(
            inArray(organizations.id, [
              newChildOrganization.id,
              childOrganization.id,
              rootOrganization.id,
            ])
          );
      }
    });

    it('rejects adding a parent to an organization with child organizations', async () => {
      const searchPrefix = `Admin Parent Child ${crypto.randomUUID()}`;
      const parentOrganization = await createTestOrganization(
        `${searchPrefix} parent`,
        adminUser.id,
        0
      );
      const existingParentOrganization = await createTestOrganization(
        `${searchPrefix} existing parent`,
        adminUser.id,
        0
      );
      const existingChildOrganization = await createTestOrganization(
        `${searchPrefix} existing child`,
        adminUser.id,
        0
      );

      try {
        await db
          .update(organizations)
          .set({ parent_organization_id: existingParentOrganization.id })
          .where(eq(organizations.id, existingChildOrganization.id));

        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.setParent({
            organizationId: existingParentOrganization.id,
            parentOrganizationId: parentOrganization.id,
          })
        ).rejects.toThrow(
          'Cannot add a parent to an organization that already has child organizations'
        );
      } finally {
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, existingChildOrganization.id));
        await db
          .delete(organizations)
          .where(
            inArray(organizations.id, [
              existingChildOrganization.id,
              existingParentOrganization.id,
              parentOrganization.id,
            ])
          );
      }
    });

    it('rejects self-parenting', async () => {
      const organization = await createTestOrganization(
        `Admin Hierarchy Self Parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );

      try {
        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.setParent({
            organizationId: organization.id,
            parentOrganizationId: organization.id,
          })
        ).rejects.toThrow('An organization cannot be its own parent');
      } finally {
        await db.delete(organizations).where(eq(organizations.id, organization.id));
      }
    });

    describe('Kilo Pass allocation guard', () => {
      const organizationIds: string[] = [];
      const agreementIds: string[] = [];
      const termVersionIds: string[] = [];

      afterEach(async () => {
        if (agreementIds.length > 0) {
          await db
            .delete(kilo_pass_org_issuance_snapshots)
            .where(inArray(kilo_pass_org_issuance_snapshots.agreement_id, agreementIds));
          await db
            .delete(kilo_pass_org_agreements)
            .where(inArray(kilo_pass_org_agreements.id, agreementIds));
        }
        if (termVersionIds.length > 0) {
          await db
            .delete(kilo_pass_org_term_versions)
            .where(inArray(kilo_pass_org_term_versions.id, termVersionIds));
        }
        if (organizationIds.length > 0) {
          await db
            .update(organizations)
            .set({ parent_organization_id: null })
            .where(inArray(organizations.id, organizationIds));
          await db.delete(organizations).where(inArray(organizations.id, organizationIds));
        }
        agreementIds.length = 0;
        termVersionIds.length = 0;
        organizationIds.length = 0;
      });

      async function createAllocatedChild(params: {
        initialCapacity: number;
        futureCapacity?: number;
        issuedCreditsOnly?: boolean;
        futureIsEffective?: boolean;
      }) {
        const prefix = `Kilo Pass hierarchy ${crypto.randomUUID()}`;
        const parent = await createTestOrganization(`${prefix} parent`, adminUser.id, 0);
        const child = await createTestOrganization(`${prefix} child`, adminUser.id, 0);
        const replacementParent = await createTestOrganization(
          `${prefix} replacement`,
          adminUser.id,
          0
        );
        organizationIds.push(parent.id, child.id, replacementParent.id);
        await db
          .update(organizations)
          .set({ parent_organization_id: parent.id })
          .where(eq(organizations.id, child.id));

        const [termVersion] = await db
          .insert(kilo_pass_org_term_versions)
          .values({
            version_key: crypto.randomUUID(),
            tier: KiloPassTier.Tier19,
            cadence: KiloPassCadence.Monthly,
            billing_price_microdollars_per_pass: 1,
            base_credit_microdollars_per_pass: 1,
            bonus_credit_microdollars_per_pass: 0,
            unlock_spend_microdollars_per_pass: 0,
            bonus_mode: KiloPassOrgBonusMode.AfterBase,
          })
          .returning({ id: kilo_pass_org_term_versions.id });
        termVersionIds.push(termVersion.id);

        const [agreement] = await db
          .insert(kilo_pass_org_agreements)
          .values({
            parent_organization_id: parent.id,
            term_version_id: termVersion.id,
            state: 'active',
            processing_condition: 'ready',
            purchase_channel: 'manual',
            cadence: KiloPassCadence.Monthly,
            purchased_pass_capacity: 10,
            issuance_anchor_at: new Date().toISOString(),
          })
          .returning({ id: kilo_pass_org_agreements.id });
        agreementIds.push(agreement.id);

        const capacities = [params.initialCapacity];
        if (params.futureCapacity !== undefined) capacities.push(params.futureCapacity);
        const planIntervalMs = 31 * 24 * 60 * 60 * 1000;
        const planBaseTime = Date.now() - (params.futureIsEffective ? planIntervalMs : 1_000);
        for (const [index, capacity] of capacities.entries()) {
          const [plan] = await db
            .insert(kilo_pass_org_allocation_plans)
            .values({
              agreement_id: agreement.id,
              effective_window_start: new Date(planBaseTime + index * planIntervalMs).toISOString(),
              version: index + 1,
              created_by_kilo_user_id: adminUser.id,
            })
            .returning({ id: kilo_pass_org_allocation_plans.id });
          await db.insert(kilo_pass_org_allocation_plan_rows).values({
            allocation_plan_id: plan.id,
            allocation_container_organization_id: child.id,
            pass_capacity: capacity,
          });
        }

        if (params.issuedCreditsOnly) {
          await db.insert(kilo_pass_org_issuance_snapshots).values({
            agreement_id: agreement.id,
            term_version_id: termVersion.id,
            allocation_container_organization_id: child.id,
            window_start: new Date().toISOString(),
            window_end: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            qualifying_spend_starts_at: new Date().toISOString(),
            kind: 'regular',
            tranche_key: 'issued-credit-only',
            allocated_pass_capacity: 1,
            base_credit_microdollars: 1,
            bonus_credit_microdollars: 0,
            unlock_spend_microdollars: 0,
            bonus_mode: KiloPassOrgBonusMode.AfterBase,
          });
        }

        return { parent, child, replacementParent };
      }

      it('blocks detaching a child with a nonzero initial allocation', async () => {
        const { child } = await createAllocatedChild({ initialCapacity: 1 });
        const caller = await createSessionCallerForUser(adminUser.id);

        await expect(
          caller.organizations.admin.setParent({
            organizationId: child.id,
            parentOrganizationId: null,
          })
        ).rejects.toThrow(
          'Cannot change organization hierarchy while it has Kilo Pass allocations'
        );
      });

      it('allows detaching a child with zero allocation despite issued credits', async () => {
        const { child } = await createAllocatedChild({
          initialCapacity: 0,
          issuedCreditsOnly: true,
        });
        const caller = await createSessionCallerForUser(adminUser.id);

        await caller.organizations.admin.setParent({
          organizationId: child.id,
          parentOrganizationId: null,
        });

        const [updated] = await db
          .select({ parentOrganizationId: organizations.parent_organization_id })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(updated.parentOrganizationId).toBeNull();
      });

      it('blocks reparenting a child with a nonzero future allocation', async () => {
        const { child, replacementParent } = await createAllocatedChild({
          initialCapacity: 0,
          futureCapacity: 1,
        });
        const caller = await createSessionCallerForUser(adminUser.id);

        await expect(
          caller.organizations.admin.setParent({
            organizationId: child.id,
            parentOrganizationId: replacementParent.id,
          })
        ).rejects.toThrow(
          'Cannot change organization hierarchy while it has Kilo Pass allocations'
        );
      });

      it('allows reparenting after a historical allocation is replaced by an effective zero plan', async () => {
        const { child, replacementParent } = await createAllocatedChild({
          initialCapacity: 1,
          futureCapacity: 0,
          futureIsEffective: true,
        });
        const caller = await createSessionCallerForUser(adminUser.id);

        await caller.organizations.admin.setParent({
          organizationId: child.id,
          parentOrganizationId: replacementParent.id,
        });

        const [updated] = await db
          .select({ parentOrganizationId: organizations.parent_organization_id })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(updated.parentOrganizationId).toBe(replacementParent.id);
      });

      it('blocks reparenting while a zero allocation is only scheduled for the future', async () => {
        const { child, replacementParent } = await createAllocatedChild({
          initialCapacity: 1,
          futureCapacity: 0,
        });
        const caller = await createSessionCallerForUser(adminUser.id);

        await expect(
          caller.organizations.admin.setParent({
            organizationId: child.id,
            parentOrganizationId: replacementParent.id,
          })
        ).rejects.toThrow(
          'Cannot change organization hierarchy while it has Kilo Pass allocations'
        );
      });

      it('allows reparenting a child with only zero allocations', async () => {
        const { child, replacementParent } = await createAllocatedChild({
          initialCapacity: 0,
          futureCapacity: 0,
        });
        const caller = await createSessionCallerForUser(adminUser.id);

        await caller.organizations.admin.setParent({
          organizationId: child.id,
          parentOrganizationId: replacementParent.id,
        });

        const [updated] = await db
          .select({ parentOrganizationId: organizations.parent_organization_id })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(updated.parentOrganizationId).toBe(replacementParent.id);
      });

      it('blocks archiving a child with a nonzero allocation', async () => {
        const { child } = await createAllocatedChild({ initialCapacity: 1 });
        const caller = await createSessionCallerForUser(adminUser.id);

        await expect(
          caller.organizations.admin.delete({ organizationId: child.id })
        ).rejects.toThrow(
          'Cannot change organization hierarchy while it has Kilo Pass allocations'
        );
      });

      it('allows archiving a child with only zero allocations', async () => {
        const { child } = await createAllocatedChild({ initialCapacity: 0 });
        const caller = await createSessionCallerForUser(adminUser.id);

        await caller.organizations.admin.delete({ organizationId: child.id });

        const [updated] = await db
          .select({ deletedAt: organizations.deleted_at })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(updated.deletedAt).not.toBeNull();
      });
    });
  });

  describe('list — trial active filter', () => {
    it('uses effective trial end date and trial_active threshold', async () => {
      const searchPrefix = `Admin Trial Active ${crypto.randomUUID()}`;
      const fallbackActiveOrg = await createTestOrganization(
        `${searchPrefix} fallback`,
        adminUser.id,
        0
      );
      const explicitActiveOrg = await createTestOrganization(
        `${searchPrefix} explicit active`,
        adminUser.id,
        0
      );
      const endingSoonOrg = await createTestOrganization(
        `${searchPrefix} ending soon`,
        adminUser.id,
        0
      );

      try {
        await db
          .update(organizations)
          .set({
            free_trial_end_at: null,
            created_at: new Date().toISOString(),
          })
          .where(eq(organizations.id, fallbackActiveOrg.id));
        await db
          .update(organizations)
          .set({
            free_trial_end_at: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString(),
          })
          .where(eq(organizations.id, explicitActiveOrg.id));
        await db
          .update(organizations)
          .set({
            free_trial_end_at: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000).toISOString(),
          })
          .where(eq(organizations.id, endingSoonOrg.id));

        const caller = await createSessionCallerForUser(adminUser.id);
        const result = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'asc',
          search: searchPrefix,
          mode: 'trial',
          include_deleted: false,
          trial_ending_in_future: true,
        });

        expect(result.organizations.map(organization => organization.id).sort()).toEqual(
          [explicitActiveOrg.id, fallbackActiveOrg.id].sort()
        );
        expect(result.pagination.total).toBe(2);
      } finally {
        await db
          .delete(organizations)
          .where(
            inArray(organizations.id, [
              fallbackActiveOrg.id,
              explicitActiveOrg.id,
              endingSoonOrg.id,
            ])
          );
      }
    });
  });

  describe('list — search ignores page mode', () => {
    it('finds organizations outside the page mode by name', async () => {
      const searchPrefix = `Admin Search Mode ${crypto.randomUUID()}`;
      const unpaidOrg = await createTestOrganization(`${searchPrefix} unpaid`, adminUser.id, 0);
      const paidOrg = await createTestOrganization(`${searchPrefix} paid`, adminUser.id, 0);
      const [purchase] = await db
        .insert(organization_seats_purchases)
        .values({
          organization_id: paidOrg.id,
          subscription_stripe_id: `sub_test_admin_search_mode_${crypto.randomUUID()}`,
          subscription_status: 'active',
          seat_count: 2,
          amount_usd: 42,
          starts_at: '2026-04-01T00:00:00.000Z',
          expires_at: '2027-04-01T00:00:00.000Z',
          billing_cycle: 'yearly',
        })
        .returning();

      try {
        const caller = await createSessionCallerForUser(adminUser.id);
        const listIds = async (mode: 'paying' | 'trial', search: string) =>
          (
            await caller.organizations.admin.list({
              page: 1,
              limit: 25,
              sortBy: 'name',
              sortOrder: 'asc',
              search,
              mode,
              include_deleted: false,
            })
          ).organizations.map(organization => organization.id);

        expect(await listIds('paying', unpaidOrg.name)).toEqual([unpaidOrg.id]);
        expect(await listIds('trial', paidOrg.name)).toEqual([paidOrg.id]);
      } finally {
        if (purchase) {
          await db
            .delete(organization_seats_purchases)
            .where(eq(organization_seats_purchases.id, purchase.id));
        }
        await db.delete(organizations).where(inArray(organizations.id, [unpaidOrg.id, paidOrg.id]));
      }
    });
  });

  describe('list — organization Kilo Pass tier sorting', () => {
    it('sorts by the organization-owned agreement tier selected for display', async () => {
      const searchPrefix = `Admin Kilo Pass Sort ${crypto.randomUUID()}`;
      const tier19Org = await createTestOrganization(`${searchPrefix} tier 19`, adminUser.id, 0);
      const tier49Org = await createTestOrganization(`${searchPrefix} tier 49`, adminUser.id, 0);
      const termVersionIds: string[] = [];
      const agreementIds: string[] = [];

      try {
        const now = new Date().toISOString();
        const terms = await db
          .insert(kilo_pass_org_term_versions)
          .values([
            {
              version_key: crypto.randomUUID(),
              tier: KiloPassTier.Tier19,
              cadence: KiloPassCadence.Monthly,
              billing_price_microdollars_per_pass: 19_000_000,
              base_credit_microdollars_per_pass: 19_000_000,
              bonus_credit_microdollars_per_pass: 4_000_000,
              unlock_spend_microdollars_per_pass: 19_000_000,
              bonus_mode: KiloPassOrgBonusMode.AfterBase,
            },
            {
              version_key: crypto.randomUUID(),
              tier: KiloPassTier.Tier49,
              cadence: KiloPassCadence.Monthly,
              billing_price_microdollars_per_pass: 49_000_000,
              base_credit_microdollars_per_pass: 49_000_000,
              bonus_credit_microdollars_per_pass: 12_000_000,
              unlock_spend_microdollars_per_pass: 49_000_000,
              bonus_mode: KiloPassOrgBonusMode.AfterBase,
            },
          ])
          .returning({ id: kilo_pass_org_term_versions.id });
        termVersionIds.push(...terms.map(term => term.id));
        const agreements = await db
          .insert(kilo_pass_org_agreements)
          .values([
            {
              parent_organization_id: tier19Org.id,
              term_version_id: terms[0]!.id,
              state: 'active',
              processing_condition: 'ready',
              purchase_channel: 'self_serve',
              cadence: KiloPassCadence.Monthly,
              purchased_pass_capacity: 2,
              issuance_anchor_at: now,
            },
            {
              parent_organization_id: tier49Org.id,
              term_version_id: terms[1]!.id,
              state: 'cancel_at_period_end',
              processing_condition: 'ready',
              purchase_channel: 'self_serve',
              cadence: KiloPassCadence.Monthly,
              purchased_pass_capacity: 2,
              issuance_anchor_at: now,
            },
          ])
          .returning({ id: kilo_pass_org_agreements.id });
        agreementIds.push(...agreements.map(agreement => agreement.id));

        const caller = await createSessionCallerForUser(adminUser.id);
        const result = await caller.organizations.admin.list({
          page: 1,
          limit: 1,
          sortBy: 'kilo_pass_tier',
          sortOrder: 'asc',
          search: searchPrefix,
          mode: 'all',
          include_deleted: false,
        });

        expect(result.organizations).toHaveLength(1);
        expect(result.organizations[0]?.id).toBe(tier19Org.id);
        expect(result.organizations[0]?.kilo_pass_tier).toBe(KiloPassTier.Tier19);
        expect(result.organizations[0]?.kilo_pass_state).toBe('active');
        expect(result.pagination.total).toBe(2);
      } finally {
        await db
          .delete(kilo_pass_org_agreements)
          .where(inArray(kilo_pass_org_agreements.id, agreementIds));
        await db
          .delete(kilo_pass_org_term_versions)
          .where(inArray(kilo_pass_org_term_versions.id, termVersionIds));
        await db
          .delete(organization_memberships)
          .where(inArray(organization_memberships.organization_id, [tier19Org.id, tier49Org.id]));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [tier19Org.id, tier49Org.id]));
      }
    });
  });

  describe('list — lateral subscription and Kilo Pass lookups', () => {
    it('selects the newest seat subscription and filters/counts by its status', async () => {
      const searchPrefix = `Admin Latest Subscription ${crypto.randomUUID()}`;
      const newestOrg = await createTestOrganization(`${searchPrefix} newest`, adminUser.id, 0);
      const singleOrg = await createTestOrganization(`${searchPrefix} single`, adminUser.id, 0);
      const member = await insertTestUser({
        google_user_email: `${crypto.randomUUID()}@latest-subscription-member.example.com`,
      });
      const purchaseIds: string[] = [];

      try {
        await addUserToOrganization(newestOrg.id, member.id, 'member');
        const purchases = await db
          .insert(organization_seats_purchases)
          .values([
            {
              organization_id: newestOrg.id,
              subscription_stripe_id: `sub_test_latest_older_${crypto.randomUUID()}`,
              subscription_status: 'active',
              seat_count: 1,
              amount_usd: 10,
              created_at: '2026-01-01T00:00:00.000Z',
              starts_at: '2026-01-01T00:00:00.000Z',
              expires_at: '2027-01-01T00:00:00.000Z',
              billing_cycle: 'yearly',
            },
            {
              organization_id: newestOrg.id,
              subscription_stripe_id: `sub_test_latest_newer_${crypto.randomUUID()}`,
              subscription_status: 'past_due',
              seat_count: 1,
              amount_usd: 30,
              created_at: '2026-02-01T00:00:00.000Z',
              starts_at: '2026-02-01T00:00:00.000Z',
              expires_at: '2027-02-01T00:00:00.000Z',
              billing_cycle: 'yearly',
            },
            {
              organization_id: singleOrg.id,
              subscription_stripe_id: `sub_test_latest_single_${crypto.randomUUID()}`,
              subscription_status: 'active',
              seat_count: 1,
              amount_usd: 20,
              created_at: '2026-01-15T00:00:00.000Z',
              starts_at: '2026-01-15T00:00:00.000Z',
              expires_at: '2027-01-15T00:00:00.000Z',
              billing_cycle: 'yearly',
            },
          ])
          .returning({ id: organization_seats_purchases.id });
        purchaseIds.push(...purchases.map(purchase => purchase.id));

        const caller = await createSessionCallerForUser(adminUser.id);

        const sorted = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'subscription_amount_usd',
          sortOrder: 'desc',
          search: searchPrefix,
          mode: 'all',
          include_deleted: false,
        });
        expect(
          sorted.organizations.map(organization => ({
            id: organization.id,
            amount: organization.subscription_amount_usd,
            status: organization.latest_stripe_status,
          }))
        ).toEqual([
          { id: newestOrg.id, amount: 30, status: 'past_due' },
          { id: singleOrg.id, amount: 20, status: 'active' },
        ]);

        const pastDueSingleUser = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'asc',
          search: searchPrefix,
          mode: 'all',
          include_deleted: false,
          stripe_status: 'past_due',
          has_multiple_users: false,
        });
        expect(pastDueSingleUser.organizations.map(organization => organization.id)).toEqual([
          newestOrg.id,
        ]);
        expect(pastDueSingleUser.pagination.total).toBe(1);

        const pastDueMultiUser = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'asc',
          search: searchPrefix,
          mode: 'all',
          include_deleted: false,
          stripe_status: 'past_due',
          has_multiple_users: true,
        });
        expect(pastDueMultiUser.organizations.map(organization => organization.id)).toEqual([
          newestOrg.id,
        ]);
        expect(pastDueMultiUser.pagination.total).toBe(1);

        const activeMultiUser = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'asc',
          search: searchPrefix,
          mode: 'all',
          include_deleted: false,
          stripe_status: 'active',
          has_multiple_users: true,
        });
        expect(activeMultiUser.organizations).toEqual([]);
        expect(activeMultiUser.pagination.total).toBe(0);
      } finally {
        if (purchaseIds.length > 0) {
          await db
            .delete(organization_seats_purchases)
            .where(inArray(organization_seats_purchases.id, purchaseIds));
        }
        await db
          .delete(organization_memberships)
          .where(inArray(organization_memberships.organization_id, [newestOrg.id, singleOrg.id]));
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [newestOrg.id, singleOrg.id]));
        await db.delete(kilocode_users).where(eq(kilocode_users.id, member.id));
      }
    });

    it('selects the preferred Kilo Pass agreement in both the sorted and deferred paths', async () => {
      const searchPrefix = `Admin Lateral Kilo Pass ${crypto.randomUUID()}`;
      const mixedOrg = await createTestOrganization(`${searchPrefix} mixed`, adminUser.id, 0);
      const endedOrg = await createTestOrganization(`${searchPrefix} ended`, adminUser.id, 0);
      const noneOrg = await createTestOrganization(`${searchPrefix} none`, adminUser.id, 0);
      const termVersionIds: string[] = [];
      const agreementIds: string[] = [];

      try {
        const now = new Date().toISOString();
        const terms = await db
          .insert(kilo_pass_org_term_versions)
          .values([
            {
              version_key: crypto.randomUUID(),
              tier: KiloPassTier.Tier19,
              cadence: KiloPassCadence.Monthly,
              billing_price_microdollars_per_pass: 19_000_000,
              base_credit_microdollars_per_pass: 19_000_000,
              bonus_credit_microdollars_per_pass: 4_000_000,
              unlock_spend_microdollars_per_pass: 19_000_000,
              bonus_mode: KiloPassOrgBonusMode.AfterBase,
            },
            {
              version_key: crypto.randomUUID(),
              tier: KiloPassTier.Tier49,
              cadence: KiloPassCadence.Monthly,
              billing_price_microdollars_per_pass: 49_000_000,
              base_credit_microdollars_per_pass: 49_000_000,
              bonus_credit_microdollars_per_pass: 12_000_000,
              unlock_spend_microdollars_per_pass: 49_000_000,
              bonus_mode: KiloPassOrgBonusMode.AfterBase,
            },
          ])
          .returning({ id: kilo_pass_org_term_versions.id });
        termVersionIds.push(...terms.map(term => term.id));

        const agreements = await db
          .insert(kilo_pass_org_agreements)
          .values([
            {
              parent_organization_id: mixedOrg.id,
              term_version_id: terms[1]!.id,
              state: 'ended',
              processing_condition: 'ready',
              purchase_channel: 'self_serve',
              cadence: KiloPassCadence.Monthly,
              purchased_pass_capacity: 2,
              issuance_anchor_at: now,
              created_at: '2026-03-01T00:00:00.000Z',
            },
            {
              parent_organization_id: mixedOrg.id,
              term_version_id: terms[0]!.id,
              state: 'active',
              processing_condition: 'ready',
              purchase_channel: 'self_serve',
              cadence: KiloPassCadence.Monthly,
              purchased_pass_capacity: 2,
              issuance_anchor_at: now,
              created_at: '2026-01-01T00:00:00.000Z',
            },
            {
              parent_organization_id: endedOrg.id,
              term_version_id: terms[0]!.id,
              state: 'ended',
              processing_condition: 'ready',
              purchase_channel: 'self_serve',
              cadence: KiloPassCadence.Monthly,
              purchased_pass_capacity: 2,
              issuance_anchor_at: now,
              created_at: '2026-02-05T00:00:00.000Z',
            },
            {
              parent_organization_id: endedOrg.id,
              term_version_id: terms[1]!.id,
              state: 'ended',
              processing_condition: 'ready',
              purchase_channel: 'self_serve',
              cadence: KiloPassCadence.Monthly,
              purchased_pass_capacity: 2,
              issuance_anchor_at: now,
              created_at: '2026-03-05T00:00:00.000Z',
            },
          ])
          .returning({ id: kilo_pass_org_agreements.id });
        agreementIds.push(...agreements.map(agreement => agreement.id));

        const caller = await createSessionCallerForUser(adminUser.id);

        const sortedByTier = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'kilo_pass_tier',
          sortOrder: 'asc',
          search: searchPrefix,
          mode: 'all',
          include_deleted: false,
        });
        expect(
          sortedByTier.organizations.map(organization => ({
            id: organization.id,
            tier: organization.kilo_pass_tier,
            state: organization.kilo_pass_state,
          }))
        ).toEqual([
          { id: mixedOrg.id, tier: KiloPassTier.Tier19, state: 'active' },
          { id: endedOrg.id, tier: KiloPassTier.Tier49, state: 'ended' },
          { id: noneOrg.id, tier: null, state: null },
        ]);

        const sortedByName = await caller.organizations.admin.list({
          page: 1,
          limit: 25,
          sortBy: 'name',
          sortOrder: 'asc',
          search: searchPrefix,
          mode: 'all',
          include_deleted: false,
        });
        const byId = new Map(
          sortedByName.organizations.map(organization => [organization.id, organization])
        );
        expect(byId.get(mixedOrg.id)).toMatchObject({
          kilo_pass_tier: KiloPassTier.Tier19,
          kilo_pass_state: 'active',
        });
        expect(byId.get(endedOrg.id)).toMatchObject({
          kilo_pass_tier: KiloPassTier.Tier49,
          kilo_pass_state: 'ended',
        });
        expect(byId.get(noneOrg.id)).toMatchObject({
          kilo_pass_tier: null,
          kilo_pass_state: null,
        });
      } finally {
        if (agreementIds.length > 0) {
          await db
            .delete(kilo_pass_org_agreements)
            .where(inArray(kilo_pass_org_agreements.id, agreementIds));
        }
        if (termVersionIds.length > 0) {
          await db
            .delete(kilo_pass_org_term_versions)
            .where(inArray(kilo_pass_org_term_versions.id, termVersionIds));
        }
        await db
          .delete(organization_memberships)
          .where(
            inArray(organization_memberships.organization_id, [
              mixedOrg.id,
              endedOrg.id,
              noneOrg.id,
            ])
          );
        await db
          .delete(organizations)
          .where(inArray(organizations.id, [mixedOrg.id, endedOrg.id, noneOrg.id]));
      }
    });

    it('plans every admin list query without a window over subscriptions or agreements', async () => {
      const searchPrefix = `Admin Lateral Explain ${crypto.randomUUID()}`;
      const org = await createTestOrganization(`${searchPrefix} org`, adminUser.id, 0);

      type CapturedQuery = { text: string; values: unknown[] };
      type PlanNode = {
        'Node Type': string;
        'Relation Name'?: string;
        Plans?: PlanNode[];
      };

      const captured: CapturedQuery[] = [];
      const original = Client.prototype.query as unknown as (
        this: InstanceType<typeof Client>,
        ...args: unknown[]
      ) => unknown;

      try {
        const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
          this: InstanceType<typeof Client>,
          ...args: unknown[]
        ) {
          const [config, values] = args;
          if (typeof config === 'string') {
            captured.push({ text: config, values: Array.isArray(values) ? values : [] });
          } else if (config && typeof config === 'object') {
            const queryConfig = config as { text?: string; values?: unknown[] };
            if (typeof queryConfig.text === 'string') {
              captured.push({
                text: queryConfig.text,
                values: Array.isArray(values) ? values : (queryConfig.values ?? []),
              });
            }
          }
          return original.apply(this, args);
        } as unknown as typeof Client.prototype.query);
        try {
          const caller = await createSessionCallerForUser(adminUser.id);
          // Tier sort exercises the main query's Kilo Pass lateral and the
          // simple count query.
          await caller.organizations.admin.list({
            page: 1,
            limit: 1,
            sortBy: 'kilo_pass_tier',
            sortOrder: 'asc',
            search: searchPrefix,
            mode: 'all',
            include_deleted: false,
          });
          // Name sort exercises the main query without the Kilo Pass lateral,
          // the deferred Kilo Pass lookup for the returned page, and the
          // subscription-less simple count query.
          await caller.organizations.admin.list({
            page: 1,
            limit: 1,
            sortBy: 'name',
            sortOrder: 'asc',
            search: searchPrefix,
            mode: 'all',
            include_deleted: false,
          });
          // Stripe status + multiple-users filter exercises the count query
          // that joins the subscription lateral and membership joins.
          await caller.organizations.admin.list({
            page: 1,
            limit: 1,
            sortBy: 'name',
            sortOrder: 'asc',
            search: searchPrefix,
            mode: 'all',
            include_deleted: false,
            stripe_status: 'past_due',
            has_multiple_users: true,
          });
          // Multiple-users filter without a status filter exercises the count
          // query that joins memberships while skipping the subscription
          // lateral.
          await caller.organizations.admin.list({
            page: 1,
            limit: 1,
            sortBy: 'name',
            sortOrder: 'asc',
            search: searchPrefix,
            mode: 'all',
            include_deleted: false,
            has_multiple_users: true,
          });
          // Status filter without the multiple-users filter exercises the
          // count query that joins the subscription lateral without
          // membership joins.
          await caller.organizations.admin.list({
            page: 1,
            limit: 1,
            sortBy: 'name',
            sortOrder: 'asc',
            search: searchPrefix,
            mode: 'all',
            include_deleted: false,
            stripe_status: 'past_due',
          });
        } finally {
          spy.mockRestore();
        }

        const mainQueries = captured.filter(
          query =>
            query.text.includes('"organizations"."seat_count"') &&
            query.text.includes('"latest_subscriptions"') &&
            /order by/i.test(query.text) &&
            /\blimit\b/i.test(query.text)
        );
        const isDirectCountQuery = (query: CapturedQuery) =>
          /^select count\(\*\) from "organizations"/i.test(query.text);
        const isGroupedCountQuery = (query: CapturedQuery) =>
          /^select count\(\*\) from \(select "organizations"\."id" from "organizations"/i.test(
            query.text
          );
        const isCountQuery = (query: CapturedQuery) =>
          isDirectCountQuery(query) || isGroupedCountQuery(query);
        expect(mainQueries.length).toBeGreaterThanOrEqual(5);

        const fromClauseOf = (query: CapturedQuery) => {
          const fromIndex = query.text.search(/from\s+"organizations"/i);
          expect(fromIndex).toBeGreaterThanOrEqual(0);
          return query.text.slice(fromIndex);
        };
        const expectJoinBefore = (
          query: CapturedQuery,
          earlierRelation: string,
          laterRelation: string
        ) => {
          const fromAndAfter = fromClauseOf(query);
          const earlierIndex = fromAndAfter.indexOf(`"${earlierRelation}"`);
          const laterIndex = fromAndAfter.indexOf(`"${laterRelation}"`);
          expect(earlierIndex).toBeGreaterThanOrEqual(0);
          expect(laterIndex).toBeGreaterThanOrEqual(0);
          expect(earlierIndex).toBeLessThan(laterIndex);
        };

        const tierSortedMain = mainQueries.find(query =>
          query.text.includes('"organization_kilo_pass_agreements"')
        );
        expect(tierSortedMain).toBeDefined();

        const tierlessMains = mainQueries.filter(
          query => !query.text.includes('"organization_kilo_pass_agreements"')
        );
        expect(tierlessMains.length).toBeGreaterThanOrEqual(4);
        for (const mainQuery of mainQueries) {
          // Lateral probes must precede membership joins so they run once per
          // organization instead of once per membership row. Inspect the
          // FROM/JOIN clause rather than the SELECT list, which also
          // references the lateral alias.
          expectJoinBefore(mainQuery, 'latest_subscriptions', 'organization_memberships');
        }
        expectJoinBefore(
          tierSortedMain!,
          'organization_kilo_pass_agreements',
          'organization_memberships'
        );

        const deferredKiloPassQuery = captured.find(
          query =>
            query.text.includes('"kilo_pass_org_agreements"') &&
            !query.text.includes('"latest_subscriptions"') &&
            !/\bcount\(/i.test(query.text) &&
            /\blateral\b/i.test(query.text)
        );
        expect(deferredKiloPassQuery).toBeDefined();
        expect(deferredKiloPassQuery!.text).toMatch(/"organizations"\."id"\s+in\s*\(/i);

        for (const kiloPassQuery of [tierSortedMain!, deferredKiloPassQuery!]) {
          // The probe is split into index-aligned non-ended and ended branches
          // so it does not sort the organization's agreement history.
          expect(kiloPassQuery.text).toMatch(/\bunion all\b/i);
          expect(kiloPassQuery.text).toMatch(/"state"\s*<>\s*'ended'/i);
          expect(kiloPassQuery.text).toMatch(/"state"\s*=\s*\$\d+/i);
        }

        const subscriptionCountQuery = captured.find(
          query =>
            isCountQuery(query) &&
            query.text.includes('"latest_subscriptions"') &&
            query.text.includes('"organization_memberships"')
        );
        expect(subscriptionCountQuery).toBeDefined();
        expectJoinBefore(
          subscriptionCountQuery!,
          'latest_subscriptions',
          'organization_memberships'
        );

        const subscriptionCountWithoutMembershipsQuery = captured.find(
          query =>
            isDirectCountQuery(query) &&
            query.text.includes('"latest_subscriptions"') &&
            !query.text.includes('"organization_memberships"') &&
            !query.text.includes('"organization_kilo_pass_agreements"')
        );
        expect(subscriptionCountWithoutMembershipsQuery).toBeDefined();
        expect(isGroupedCountQuery(subscriptionCountQuery!)).toBe(true);

        const membershipCountWithoutSubscriptionQuery = captured.find(
          query =>
            isGroupedCountQuery(query) &&
            query.text.includes('"organization_memberships"') &&
            !query.text.includes('"latest_subscriptions"') &&
            !query.text.includes('"organization_kilo_pass_agreements"')
        );
        expect(membershipCountWithoutSubscriptionQuery).toBeDefined();

        const simpleCountQuery = captured.find(
          query =>
            isDirectCountQuery(query) &&
            !query.text.includes('"latest_subscriptions"') &&
            !query.text.includes('"organization_kilo_pass_agreements"') &&
            !query.text.includes('"organization_memberships"')
        );
        expect(simpleCountQuery).toBeDefined();

        const queriesProbingLookupTables = captured.filter(query =>
          /organization_seats_purchases|kilo_pass_org_agreements/.test(query.text)
        );
        expect(queriesProbingLookupTables.length).toBeGreaterThanOrEqual(8);

        const relationsUnderWindowAgg = new Set<string>();
        const collectRelations = (node: PlanNode, output: Set<string>) => {
          if (node['Relation Name']) output.add(node['Relation Name']);
          node.Plans?.forEach(child => collectRelations(child, output));
        };
        const visit = (node: PlanNode) => {
          if (node['Node Type'] === 'WindowAgg') {
            collectRelations(node, relationsUnderWindowAgg);
          }
          node.Plans?.forEach(visit);
        };

        for (const query of queriesProbingLookupTables) {
          expect(query.text).not.toMatch(/row_number\s*\(/i);
          const explained = await pool.query({
            text: `EXPLAIN (FORMAT JSON) ${query.text}`,
            values: query.values,
          });
          const raw = (explained.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
          const parsed: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw;
          const root = (parsed as [{ Plan: PlanNode }])[0].Plan;
          visit(root);
        }

        expect(relationsUnderWindowAgg.has('organization_seats_purchases')).toBe(false);
        expect(relationsUnderWindowAgg.has('kilo_pass_org_agreements')).toBe(false);
      } finally {
        await db
          .delete(organization_memberships)
          .where(eq(organization_memberships.organization_id, org.id));
        await db.delete(organizations).where(eq(organizations.id, org.id));
      }
    });
  });

  describe('clearKiloPassPaymentReview', () => {
    it('requires credit management access', async () => {
      const input = { organizationId: testOrganization.id, reason: 'reviewed' };
      const refused = await createSessionCallerForUser(adminWithoutCreditAccess.id);
      await expect(
        refused.organizations.admin.clearKiloPassPaymentReview(input)
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const admitted = await createSessionCallerForUser(adminUser.id);
      await expect(admitted.organizations.admin.clearKiloPassPaymentReview(input)).rejects.toThrow(
        'Kilo Pass organization agreement not found'
      );
    });
  });

  describe('serviceFeeExemption', () => {
    async function createExemptionTestOrganization(name = 'Service fee exemption') {
      return createTestOrganization(`${name} ${crypto.randomUUID()}`, adminUser.id, 0);
    }

    async function cleanupExemptionTestOrganization(organizationId: string) {
      await db
        .delete(organization_service_fee_exemptions)
        .where(eq(organization_service_fee_exemptions.organization_id, organizationId));
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }

    it('grants an exemption with a trimmed reason, actor, and history row', async () => {
      const org = await createExemptionTestOrganization();
      try {
        const caller = await createSessionCallerForUser(adminUser.id);
        const result = await caller.organizations.admin.setServiceFeeExemption({
          organizationId: org.id,
          isExempt: true,
          reason: '  nonprofit partner  ',
        });

        expect(result.current).toMatchObject({
          organizationId: org.id,
          isExempt: true,
          reason: 'nonprofit partner',
          changedByKiloUserId: adminUser.id,
        });
        expect(result.current.id).toBe(result.created.id);
        expect(result.created).toMatchObject({
          organizationId: org.id,
          isExempt: true,
          reason: 'nonprofit partner',
          changedByKiloUserId: adminUser.id,
        });
        // Timestamps are normalized to UTC ISO at the API boundary.
        expect(new Date(result.current.createdAt).toISOString()).toBe(result.current.createdAt);
        expect(new Date(result.created.createdAt).toISOString()).toBe(result.created.createdAt);

        const view = await caller.organizations.admin.getServiceFeeExemption({
          organizationId: org.id,
        });
        expect(view.current?.isExempt).toBe(true);
        expect(view.current?.reason).toBe('nonprofit partner');
        expect(view.history).toHaveLength(1);
        expect(view.history[0].id).toBe(result.created.id);
      } finally {
        await cleanupExemptionTestOrganization(org.id);
      }
    });

    it('revokes an exemption and returns the newest history first', async () => {
      const org = await createExemptionTestOrganization();
      try {
        const caller = await createSessionCallerForUser(adminUser.id);
        await caller.organizations.admin.setServiceFeeExemption({
          organizationId: org.id,
          isExempt: true,
          reason: 'initial grant',
        });
        const revoked = await caller.organizations.admin.setServiceFeeExemption({
          organizationId: org.id,
          isExempt: false,
          reason: 'revoked after contract review',
        });

        expect(revoked.current.isExempt).toBe(false);
        expect(revoked.current.reason).toBe('revoked after contract review');
        expect(revoked.current.id).toBe(revoked.created.id);

        const view = await caller.organizations.admin.getServiceFeeExemption({
          organizationId: org.id,
        });
        expect(view.current?.isExempt).toBe(false);
        expect(view.history.map(row => row.reason)).toEqual([
          'revoked after contract review',
          'initial grant',
        ]);
        expect(view.history.map(row => row.isExempt)).toEqual([false, true]);
        expect(view.history.every(row => row.changedByKiloUserId === adminUser.id)).toBe(true);
        expect(
          view.history.every(row => new Date(row.createdAt).toISOString() === row.createdAt)
        ).toBe(true);
      } finally {
        await cleanupExemptionTestOrganization(org.id);
      }
    });

    it('allows repeating the same state with a new reason and appends another row', async () => {
      const org = await createExemptionTestOrganization();
      try {
        const caller = await createSessionCallerForUser(adminUser.id);
        const first = await caller.organizations.admin.setServiceFeeExemption({
          organizationId: org.id,
          isExempt: true,
          reason: 'initial grant',
        });
        const second = await caller.organizations.admin.setServiceFeeExemption({
          organizationId: org.id,
          isExempt: true,
          reason: 'renewed with updated documentation',
        });

        expect(second.current.isExempt).toBe(true);
        expect(second.current.reason).toBe('renewed with updated documentation');
        expect(second.current.id).toBe(second.created.id);
        expect(second.current.id).not.toBe(first.current.id);

        const view = await caller.organizations.admin.getServiceFeeExemption({
          organizationId: org.id,
        });
        expect(view.history).toHaveLength(2);
        expect(view.history.map(row => row.reason)).toEqual([
          'renewed with updated documentation',
          'initial grant',
        ]);
      } finally {
        await cleanupExemptionTestOrganization(org.id);
      }
    });

    it('rejects non-admin users from reading and mutating exemption state', async () => {
      const org = await createExemptionTestOrganization();
      try {
        const caller = await createSessionCallerForUser(nonAdminUser.id);

        await expect(
          caller.organizations.admin.getServiceFeeExemption({ organizationId: org.id })
        ).rejects.toThrow('Admin access required');
        await expect(
          caller.organizations.admin.setServiceFeeExemption({
            organizationId: org.id,
            isExempt: true,
            reason: 'non-admin attempt',
          })
        ).rejects.toThrow('Admin access required');
      } finally {
        await cleanupExemptionTestOrganization(org.id);
      }
    });

    it('rejects blank and undersized reasons', async () => {
      const org = await createExemptionTestOrganization();
      try {
        const caller = await createSessionCallerForUser(adminUser.id);

        await expect(
          caller.organizations.admin.setServiceFeeExemption({
            organizationId: org.id,
            isExempt: true,
            reason: '   ',
          })
        ).rejects.toThrow();
        await expect(
          caller.organizations.admin.setServiceFeeExemption({
            organizationId: org.id,
            isExempt: true,
            reason: 'no',
          })
        ).rejects.toThrow();

        const view = await caller.organizations.admin.getServiceFeeExemption({
          organizationId: org.id,
        });
        expect(view.current).toBeNull();
        expect(view.history).toEqual([]);
      } finally {
        await cleanupExemptionTestOrganization(org.id);
      }
    });

    it('rejects oversized reasons', async () => {
      const org = await createExemptionTestOrganization();
      try {
        const caller = await createSessionCallerForUser(adminUser.id);

        await expect(
          caller.organizations.admin.setServiceFeeExemption({
            organizationId: org.id,
            isExempt: true,
            reason: 'x'.repeat(501),
          })
        ).rejects.toThrow();
      } finally {
        await cleanupExemptionTestOrganization(org.id);
      }
    });

    it('maps deleted and missing organizations to NOT_FOUND', async () => {
      const org = await createExemptionTestOrganization();
      try {
        await markOrganizationAsDeleted(org.id);
        const caller = await createSessionCallerForUser(adminUser.id);

        await expect(
          caller.organizations.admin.setServiceFeeExemption({
            organizationId: org.id,
            isExempt: true,
            reason: 'deleted organization',
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found' });
        await expect(
          caller.organizations.admin.setServiceFeeExemption({
            organizationId: '550e8400-e29b-41d4-a716-446655440099',
            isExempt: true,
            reason: 'missing organization',
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found' });
      } finally {
        await cleanupExemptionTestOrganization(org.id);
      }
    });

    it('does not expose exemption fields through customer organization APIs', async () => {
      const org = await createTestOrganization(
        `Customer surface ${crypto.randomUUID()}`,
        nonAdminUser.id,
        0
      );
      try {
        const adminCaller = await createSessionCallerForUser(adminUser.id);
        await adminCaller.organizations.admin.setServiceFeeExemption({
          organizationId: org.id,
          isExempt: true,
          reason: 'granted for customer surface check',
        });

        const customerCaller = await createSessionCallerForUser(nonAdminUser.id);
        const customerOrganizations = await customerCaller.organizations.list();
        const row = customerOrganizations.find(entry => entry.organizationId === org.id);

        expect(row).toBeDefined();
        expect(Object.keys(row ?? {}).some(key => /exempt/i.test(key))).toBe(false);
        expect(JSON.stringify(row)).not.toMatch(
          /service_fee_exemption|serviceFeeExemption|isExempt/
        );
      } finally {
        await cleanupExemptionTestOrganization(org.id);
      }
    });
  });

  describe('getKiloPassSummary', () => {
    it('returns the parent agreement as read-only information for a child organization', async () => {
      const parent = await createTestOrganization(
        `Admin pass parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const child = await createTestOrganization(
        `Admin pass child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      const [term] = await db
        .insert(kilo_pass_org_term_versions)
        .values({
          version_key: crypto.randomUUID(),
          tier: KiloPassTier.Tier49,
          cadence: KiloPassCadence.Yearly,
          billing_price_microdollars_per_pass: 49_000_000,
          base_credit_microdollars_per_pass: 49_000_000,
          bonus_credit_microdollars_per_pass: 12_000_000,
          unlock_spend_microdollars_per_pass: 49_000_000,
          bonus_mode: KiloPassOrgBonusMode.AfterBase,
        })
        .returning({ id: kilo_pass_org_term_versions.id });
      const agreements = await db
        .insert(kilo_pass_org_agreements)
        .values([
          {
            parent_organization_id: parent.id,
            term_version_id: term.id,
            state: 'active',
            processing_condition: 'ready',
            purchase_channel: 'self_serve',
            cadence: KiloPassCadence.Yearly,
            purchased_pass_capacity: 4,
            issuance_anchor_at: new Date().toISOString(),
            created_at: '2026-01-01T00:00:00.000Z',
            provider_subscription_id: 'sub_admin_summary',
            provider_seat_add_on_item_id: 'si_admin_summary',
          },
          {
            parent_organization_id: parent.id,
            term_version_id: term.id,
            state: 'ended',
            processing_condition: 'ready',
            purchase_channel: 'self_serve',
            cadence: KiloPassCadence.Yearly,
            purchased_pass_capacity: 4,
            issuance_anchor_at: new Date().toISOString(),
            created_at: '2026-02-01T00:00:00.000Z',
          },
        ])
        .returning({ id: kilo_pass_org_agreements.id });

      try {
        const caller = await createSessionCallerForUser(adminUser.id);
        await expect(
          caller.organizations.admin.getKiloPassSummary({ organizationId: child.id })
        ).resolves.toMatchObject({
          managedByOrganization: { id: parent.id, name: parent.name },
          agreement: {
            state: 'active',
            processingCondition: 'ready',
            tier: KiloPassTier.Tier49,
            tierName: 'Pro',
            cadence: KiloPassCadence.Yearly,
            purchasedPassCapacity: 4,
            providerSubscriptionId: 'sub_admin_summary',
            providerSeatAddOnItemId: 'si_admin_summary',
          },
        });
      } finally {
        await db.delete(kilo_pass_org_agreements).where(
          inArray(
            kilo_pass_org_agreements.id,
            agreements.map(agreement => agreement.id)
          )
        );
        await db
          .delete(kilo_pass_org_term_versions)
          .where(eq(kilo_pass_org_term_versions.id, term.id));
        await db
          .update(organizations)
          .set({ parent_organization_id: null })
          .where(eq(organizations.id, child.id));
        await db
          .delete(organization_memberships)
          .where(inArray(organization_memberships.organization_id, [parent.id, child.id]));
        await db.delete(organizations).where(inArray(organizations.id, [parent.id, child.id]));
      }
    });
  });

  describe('addMember', () => {
    it('rejects adding someone who is not a parent organization member to a child organization', async () => {
      const parent = await createTestOrganization(
        `Add child parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const child = await createTestOrganization(
        `Add child org ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const outsider = await insertTestUser();
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.admin.addMember({
          organizationId: child.id,
          userId: outsider.id,
          role: 'member',
        })
      ).rejects.toThrow(
        'Child organizations can only add people who are already members of the parent organization.'
      );
    });

    it('adds a parent organization member to a child organization', async () => {
      const parent = await createTestOrganization(
        `Add parent member ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const child = await createTestOrganization(
        `Add parent member child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const parentMember = await insertTestUser();
      await addUserToOrganization(parent.id, parentMember.id, 'member');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.addMember({
        organizationId: child.id,
        userId: parentMember.id,
        role: 'member',
      });

      const [membership] = await db
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, child.id),
            eq(organization_memberships.kilo_user_id, parentMember.id)
          )
        );
      expect(membership?.role).toBe('member');
    });

    it('requires a WorkOS provider for an IDN member and matches a legacy stored host domain', async () => {
      const rawDomain = `idn-${crypto.randomUUID()}-münchen.example`;
      const canonicalDomain = normalizeSsoDomain(rawDomain);
      if (canonicalDomain === null) throw new Error('expected canonical IDN domain');
      const organization = await createTestOrganization(
        `IDN member ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: canonicalDomain,
      });
      const member = await insertTestUser({
        google_user_email: `idn-member-${crypto.randomUUID()}@${rawDomain}`,
      });
      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.admin.addMember({
          organizationId: organization.id,
          userId: member.id,
          role: 'member',
        })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'User must authenticate through the organization SSO provider first',
      });

      await db.insert(user_auth_provider).values({
        kilo_user_id: member.id,
        provider: 'workos',
        provider_account_id: `workos_${crypto.randomUUID()}`,
        email: member.google_user_email,
        avatar_url: '',
        hosted_domain: rawDomain,
      });

      await caller.organizations.admin.addMember({
        organizationId: organization.id,
        userId: member.id,
        role: 'member',
      });

      const [membership] = await db
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organization.id),
            eq(organization_memberships.kilo_user_id, member.id)
          )
        );
      expect(membership?.role).toBe('member');
    });

    it('clears a stale removal tombstone when re-adding a removed user', async () => {
      const org = await createTestOrganization(
        `Admin Readd Tombstone ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const removedMember = await insertTestUser();
      await db.insert(organization_membership_removals).values({
        organization_id: org.id,
        kilo_user_id: removedMember.id,
        previous_role: 'member',
      });
      const caller = await createSessionCallerForUser(adminUser.id);

      await caller.organizations.admin.addMember({
        organizationId: org.id,
        userId: removedMember.id,
        role: 'member',
      });

      const [membership] = await db
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, org.id),
            eq(organization_memberships.kilo_user_id, removedMember.id)
          )
        );
      expect(membership?.role).toBe('member');
      const [tombstone] = await db
        .select({ id: organization_membership_removals.id })
        .from(organization_membership_removals)
        .where(
          and(
            eq(organization_membership_removals.organization_id, org.id),
            eq(organization_membership_removals.kilo_user_id, removedMember.id)
          )
        );
      expect(tombstone).toBeUndefined();
    });

    it('rejects adding a parent member after the parent organization is deleted', async () => {
      const parent = await createTestOrganization(
        `Deleted parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const child = await createTestOrganization(
        `Deleted parent child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const parentMember = await insertTestUser();
      await addUserToOrganization(parent.id, parentMember.id, 'member');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await markOrganizationAsDeleted(parent.id);
      const caller = await createSessionCallerForUser(adminUser.id);

      await expect(
        caller.organizations.admin.addMember({
          organizationId: child.id,
          userId: parentMember.id,
          role: 'member',
        })
      ).rejects.toThrow(
        'Child organizations can only add people who are already members of the parent organization.'
      );
    });

    it('searches only live parent members who are not already in the child organization', async () => {
      const suffix = crypto.randomUUID();
      const parent = await createTestOrganization(`Search parent ${suffix}`, adminUser.id, 0);
      const child = await createTestOrganization(`Search child ${suffix}`, adminUser.id, 0);
      const match = await insertTestUser({
        google_user_email: `match-${suffix}@example.com`,
        google_user_name: `Match ${suffix}`,
      });
      const alreadyChild = await insertTestUser({
        google_user_email: `already-${suffix}@example.com`,
        google_user_name: `Already ${suffix}`,
      });
      const outsider = await insertTestUser({
        google_user_email: `outsider-${suffix}@example.com`,
        google_user_name: `Outsider ${suffix}`,
      });
      await addUserToOrganization(parent.id, match.id, 'member');
      await addUserToOrganization(parent.id, alreadyChild.id, 'member');
      await addUserToOrganization(child.id, alreadyChild.id, 'member');
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      const caller = await createSessionCallerForUser(adminUser.id);

      const result = await caller.organizations.admin.searchParentMembers({
        organizationId: child.id,
        search: suffix,
      });

      expect(result.users.map(user => user.id)).toEqual([match.id]);
      expect(result.users.map(user => user.id)).not.toContain(outsider.id);
    });
  });

  describe('directory group binding', () => {
    async function createDirectoryChild() {
      const suffix = crypto.randomUUID();
      const parent = await createTestOrganization(`Directory parent ${suffix}`, adminUser.id, 0);
      const child = await createTestOrganization(`Directory child ${suffix}`, adminUser.id, 0);
      const directoryId = `directory_admin_${suffix}`;
      await db
        .update(organizations)
        .set({ directory_id: directoryId })
        .where(eq(organizations.id, parent.id));
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      return { parent, child, directoryId };
    }

    async function cleanupDirectoryChild(organizationIds: string[]) {
      await db
        .delete(organization_audit_logs)
        .where(inArray(organization_audit_logs.organization_id, organizationIds));
      await db
        .delete(admin_action_audit_logs)
        .where(inArray(admin_action_audit_logs.target_id, organizationIds));
      await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    }

    it('binds and unbinds a direct child, auditing both', async () => {
      const { parent, child, directoryId } = await createDirectoryChild();
      const directoryGroupId = `directory_group_${crypto.randomUUID()}`;
      const directoryIdpId = `idp_group_${crypto.randomUUID()}`;
      getWorkOsGroup.mockResolvedValue({
        id: directoryGroupId,
        idpId: directoryIdpId,
        directoryId,
        name: 'Kilo users',
      });
      const caller = await createSessionCallerForUser(adminUser.id);

      try {
        await caller.organizations.admin.bindDirectoryGroup({
          organizationId: child.id,
          directoryGroupId,
        });

        const [bound] = await db
          .select({
            directory_id: organizations.directory_id,
            directory_group_id: organizations.directory_group_id,
            directory_idp_id: organizations.directory_idp_id,
            directory_adopted_at: organizations.directory_adopted_at,
          })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(bound).toEqual({
          directory_id: directoryId,
          directory_group_id: directoryGroupId,
          directory_idp_id: directoryIdpId,
          directory_adopted_at: expect.any(String),
        });

        const hierarchy = await caller.organizations.admin.getHierarchy({
          organizationId: parent.id,
        });
        expect(hierarchy.directory_id).toBe(directoryId);
        expect(hierarchy.children).toEqual([
          {
            id: child.id,
            name: child.name,
            directory_id: directoryId,
            directory_group_id: directoryGroupId,
            directory_idp_id: directoryIdpId,
          },
        ]);

        const organizationAudits = await db
          .select({ action: organization_audit_logs.action })
          .from(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, child.id));
        expect(organizationAudits).toEqual([{ action: 'organization.directory.bind' }]);

        await caller.organizations.admin.unbindDirectoryGroup({ organizationId: child.id });

        const [unbound] = await db
          .select({
            directory_id: organizations.directory_id,
            directory_group_id: organizations.directory_group_id,
            directory_idp_id: organizations.directory_idp_id,
            directory_adopted_at: organizations.directory_adopted_at,
          })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(unbound).toEqual({
          directory_id: null,
          directory_group_id: null,
          directory_idp_id: null,
          directory_adopted_at: null,
        });

        const adminActions = await db
          .select({ action: admin_action_audit_logs.action })
          .from(admin_action_audit_logs)
          .where(eq(admin_action_audit_logs.target_id, child.id));
        expect(adminActions.map(row => row.action).sort()).toEqual([
          'organization.directory.bind',
          'organization.directory.unbind',
        ]);
      } finally {
        await cleanupDirectoryChild([child.id, parent.id]);
      }
    });

    it('rejects a group that belongs to another directory', async () => {
      const { parent, child } = await createDirectoryChild();
      const directoryGroupId = `directory_group_${crypto.randomUUID()}`;
      getWorkOsGroup.mockResolvedValue({
        id: directoryGroupId,
        idpId: `idp_group_${crypto.randomUUID()}`,
        directoryId: `directory_other_${crypto.randomUUID()}`,
        name: 'Other tenant group',
      });
      const caller = await createSessionCallerForUser(adminUser.id);

      try {
        await expect(
          caller.organizations.admin.bindDirectoryGroup({
            organizationId: child.id,
            directoryGroupId,
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: "Directory group belongs to a different organization's directory",
        });

        const [row] = await db
          .select({
            directory_id: organizations.directory_id,
            directory_group_id: organizations.directory_group_id,
          })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(row).toEqual({ directory_id: null, directory_group_id: null });
      } finally {
        await cleanupDirectoryChild([child.id, parent.id]);
      }
    });

    it('refuses to rebind a child bound to another directory', async () => {
      const { parent, child, directoryId } = await createDirectoryChild();
      const otherDirectoryId = `directory_other_${crypto.randomUUID()}`;
      await db
        .update(organizations)
        .set({ directory_id: otherDirectoryId })
        .where(eq(organizations.id, child.id));
      const directoryGroupId = `directory_group_${crypto.randomUUID()}`;
      getWorkOsGroup.mockResolvedValue({
        id: directoryGroupId,
        idpId: `idp_group_${crypto.randomUUID()}`,
        directoryId,
        name: 'Kilo users',
      });
      const caller = await createSessionCallerForUser(adminUser.id);

      try {
        await expect(
          caller.organizations.admin.bindDirectoryGroup({
            organizationId: child.id,
            directoryGroupId,
          })
        ).rejects.toMatchObject({ code: 'CONFLICT' });

        const [row] = await db
          .select({
            directory_id: organizations.directory_id,
            directory_group_id: organizations.directory_group_id,
          })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(row).toEqual({ directory_id: otherDirectoryId, directory_group_id: null });
      } finally {
        await cleanupDirectoryChild([child.id, parent.id]);
      }
    });

    it('refuses a directory group already bound to another child', async () => {
      const { parent, child, directoryId } = await createDirectoryChild();
      const otherChild = await createTestOrganization(
        `Other directory child ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, otherChild.id));
      const directoryGroupId = `directory_group_${crypto.randomUUID()}`;
      getWorkOsGroup.mockResolvedValue({
        id: directoryGroupId,
        idpId: `idp_group_${crypto.randomUUID()}`,
        directoryId,
        name: 'Kilo users',
      });
      const caller = await createSessionCallerForUser(adminUser.id);

      try {
        await caller.organizations.admin.bindDirectoryGroup({
          organizationId: child.id,
          directoryGroupId,
        });

        await expect(
          caller.organizations.admin.bindDirectoryGroup({
            organizationId: otherChild.id,
            directoryGroupId,
          })
        ).rejects.toMatchObject({ code: 'CONFLICT' });

        const [row] = await db
          .select({ directory_group_id: organizations.directory_group_id })
          .from(organizations)
          .where(eq(organizations.id, otherChild.id));
        expect(row.directory_group_id).toBeNull();
      } finally {
        await cleanupDirectoryChild([child.id, otherChild.id, parent.id]);
      }
    });

    it('refuses to reparent or detach a directory-bound child', async () => {
      const { parent, child, directoryId } = await createDirectoryChild();
      const otherParent = await createTestOrganization(
        `Other directory parent ${crypto.randomUUID()}`,
        adminUser.id,
        0
      );
      const directoryGroupId = `directory_group_${crypto.randomUUID()}`;
      getWorkOsGroup.mockResolvedValue({
        id: directoryGroupId,
        idpId: `idp_group_${crypto.randomUUID()}`,
        directoryId,
        name: 'Kilo users',
      });
      const caller = await createSessionCallerForUser(adminUser.id);

      try {
        await caller.organizations.admin.bindDirectoryGroup({
          organizationId: child.id,
          directoryGroupId,
        });

        await expect(
          caller.organizations.admin.setParent({
            organizationId: child.id,
            parentOrganizationId: otherParent.id,
          })
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        await expect(
          caller.organizations.admin.setParent({
            organizationId: child.id,
            parentOrganizationId: null,
          })
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

        const [row] = await db
          .select({
            parent_organization_id: organizations.parent_organization_id,
            directory_id: organizations.directory_id,
            directory_group_id: organizations.directory_group_id,
          })
          .from(organizations)
          .where(eq(organizations.id, child.id));
        expect(row).toEqual({
          parent_organization_id: parent.id,
          directory_id: directoryId,
          directory_group_id: directoryGroupId,
        });
      } finally {
        await cleanupDirectoryChild([child.id, parent.id, otherParent.id]);
      }
    });

    it('refuses to reparent a directory owner without a group binding', async () => {
      const suffix = crypto.randomUUID();
      const owner = await createTestOrganization(`Directory owner ${suffix}`, adminUser.id, 0);
      const directoryId = `directory_admin_${suffix}`;
      await db
        .update(organizations)
        .set({ directory_id: directoryId })
        .where(eq(organizations.id, owner.id));
      const otherParent = await createTestOrganization(
        `Other directory parent ${suffix}`,
        adminUser.id,
        0
      );
      const caller = await createSessionCallerForUser(adminUser.id);

      try {
        await expect(
          caller.organizations.admin.setParent({
            organizationId: owner.id,
            parentOrganizationId: otherParent.id,
          })
        ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

        const [row] = await db
          .select({
            parent_organization_id: organizations.parent_organization_id,
            directory_id: organizations.directory_id,
            directory_group_id: organizations.directory_group_id,
          })
          .from(organizations)
          .where(eq(organizations.id, owner.id));
        expect(row).toEqual({
          parent_organization_id: null,
          directory_id: directoryId,
          directory_group_id: null,
        });
      } finally {
        await cleanupDirectoryChild([owner.id, otherParent.id]);
      }
    });

    it('rejects non-admin users', async () => {
      const { parent, child } = await createDirectoryChild();
      const caller = await createSessionCallerForUser(nonAdminUser.id);

      try {
        await expect(
          caller.organizations.admin.bindDirectoryGroup({
            organizationId: child.id,
            directoryGroupId: `directory_group_${crypto.randomUUID()}`,
          })
        ).rejects.toThrow('Admin access required');
        await expect(
          caller.organizations.admin.unbindDirectoryGroup({ organizationId: child.id })
        ).rejects.toThrow('Admin access required');
      } finally {
        await cleanupDirectoryChild([child.id, parent.id]);
      }
    });
  });
});

describe('AdminOrganizationKiloPassSummarySchema cadence contract', () => {
  it('derives allowed cadences from canonical KILO_PASS_CADENCES', async () => {
    jest.resetModules();
    jest.doMock('@kilocode/app-shared/commerce', () => ({
      ...jest.requireActual<typeof AppSharedCommerce>('@kilocode/app-shared/commerce'),
      KILO_PASS_CADENCES: ['monthly', 'quarterly'] as const,
    }));
    const { AdminOrganizationKiloPassSummarySchema: schema } =
      await import('./organization-admin-router');

    const base = {
      managedByOrganization: { id: '00000000-0000-4000-8000-000000000001', name: 'Org' },
      agreement: {
        state: 'active',
        processingCondition: 'ready',
        tier: 'tier_19',
        tierName: 'Tier 19',
        cadence: 'quarterly',
        purchasedPassCapacity: 1,
        paidUntil: null,
        providerSubscriptionId: null,
        providerSeatAddOnItemId: null,
      },
    };

    expect(schema.safeParse(base).success).toBe(true);
    expect(
      schema.safeParse({
        ...base,
        agreement: { ...base.agreement, cadence: 'yearly' },
      }).success
    ).toBe(false);
  });
});
