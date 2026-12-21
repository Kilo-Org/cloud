import { randomUUID } from 'node:crypto';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
  agent_configs,
  cloud_agent_code_reviews,
  credit_transactions,
  kilocode_users,
  kiloclaw_instances,
  organization_invitations,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  sendOssInviteExistingUserEmail,
  sendOssInviteNewUserEmail,
} from '@kilocode/web-shared/lib/email';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray } from 'drizzle-orm';

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/email'),
  sendOssInviteNewUserEmail: jest.fn(),
  sendOssInviteExistingUserEmail: jest.fn(),
}));

const repoName = `oss-${randomUUID()}`;
const csvRow = {
  githubUrl: `https://github.com/example/${repoName}`,
  email: `${repoName}@example.com`,
  creditsDollars: 100,
  tier: 2 as const,
};

async function createStaffCaller(canManageCredits: boolean) {
  const staff = await insertTestUser({ is_admin: true, can_manage_credits: canManageCredits });
  return (await createSessionCallerForUser(staff.id)).admin.ossSponsorship;
}

function existingOrgInput(organizationId: string) {
  return { organizationId, tier: 2 as const, monthlyTopUpDollars: 100, addInitialGrant: true };
}

async function cleanupOssData(organizationIds: string[], userIds: string[] = []) {
  if (organizationIds.length > 0) {
    await db
      .delete(kiloclaw_instances)
      .where(inArray(kiloclaw_instances.organization_id, organizationIds));
  }
  if (userIds.length > 0) {
    await db.delete(kiloclaw_instances).where(inArray(kiloclaw_instances.user_id, userIds));
  }
  if (organizationIds.length > 0) {
    await db
      .delete(credit_transactions)
      .where(inArray(credit_transactions.organization_id, organizationIds));
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.owned_by_organization_id, organizationIds));
    await db
      .delete(agent_configs)
      .where(inArray(agent_configs.owned_by_organization_id, organizationIds));
    await db
      .delete(platform_integrations)
      .where(inArray(platform_integrations.owned_by_organization_id, organizationIds));
    await db
      .delete(organization_invitations)
      .where(inArray(organization_invitations.organization_id, organizationIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
  }
  if (userIds.length > 0) {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  }
}

describe('OSS sponsorship router', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });
  it('denies both enrollment mutations to staff without credit management access', async () => {
    const caller = await createStaffCaller(false);

    await expect(caller.processOssCsv([csvRow])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.addExistingOrgToOss(existingOrgInput(randomUUID()))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('rejects amounts above $10,000 before attempting either enrollment', async () => {
    const caller = await createStaffCaller(true);

    await expect(
      caller.processOssCsv([{ ...csvRow, creditsDollars: 10_001 }])
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      caller.addExistingOrgToOss({ ...existingOrgInput(randomUUID()), monthlyTopUpDollars: 10_001 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('sends the new-user invite email only after the organization transaction commits', async () => {
    const caller = await createStaffCaller(true);
    const email = `${repoName}-new@example.com`;
    const orgName = `${repoName}-new-repo`;
    let committedOrganizationId: string | null = null;
    let sawCommittedOrganization = false;
    let sawCommittedInvitation = false;

    jest.mocked(sendOssInviteNewUserEmail).mockImplementation(async data => {
      committedOrganizationId = data.organizationId;
      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, data.organizationId));
      const [invitation] = await db
        .select({ id: organization_invitations.id })
        .from(organization_invitations)
        .where(eq(organization_invitations.organization_id, data.organizationId));
      sawCommittedOrganization = organization !== undefined;
      sawCommittedInvitation = invitation !== undefined;
      return { sent: true };
    });

    try {
      const [result] = await caller.processOssCsv([
        {
          ...csvRow,
          githubUrl: `https://github.com/example/${orgName}`,
          email,
        },
      ]);

      expect(result).toMatchObject({ success: true, orgId: expect.any(String) });
      expect(sendOssInviteNewUserEmail).toHaveBeenCalledTimes(1);
      expect(committedOrganizationId).toBe(result.orgId);
      expect(sawCommittedOrganization).toBe(true);
      expect(sawCommittedInvitation).toBe(true);
    } finally {
      const orgIds = committedOrganizationId ? [committedOrganizationId] : [];
      await cleanupOssData(orgIds);
    }
  });

  it('sends the existing-user invite email only after the organization transaction commits', async () => {
    const caller = await createStaffCaller(true);
    const email = `${repoName}-existing@example.com`;
    const orgName = `${repoName}-existing-repo`;
    const existingUser = await insertTestUser({ google_user_email: email });
    let committedOrganizationId: string | null = null;
    let sawCommittedOrganization = false;
    let sawCommittedMembership = false;

    jest.mocked(sendOssInviteExistingUserEmail).mockImplementation(async data => {
      committedOrganizationId = data.organizationId;
      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, data.organizationId));
      const [membership] = await db
        .select({ id: organization_memberships.id })
        .from(organization_memberships)
        .where(eq(organization_memberships.organization_id, data.organizationId));
      sawCommittedOrganization = organization !== undefined;
      sawCommittedMembership = membership !== undefined;
      return { sent: true };
    });

    try {
      const [result] = await caller.processOssCsv([
        {
          ...csvRow,
          githubUrl: `https://github.com/example/${orgName}`,
          email,
        },
      ]);

      expect(result).toMatchObject({ success: true, orgId: expect.any(String) });
      expect(sendOssInviteExistingUserEmail).toHaveBeenCalledTimes(1);
      expect(committedOrganizationId).toBe(result.orgId);
      expect(sawCommittedOrganization).toBe(true);
      expect(sawCommittedMembership).toBe(true);
    } finally {
      const orgIds = committedOrganizationId ? [committedOrganizationId] : [];
      await cleanupOssData(orgIds, [existingUser.id]);
    }
  });

  it('reports a committed enrollment when the invite email fails after commit', async () => {
    const caller = await createStaffCaller(true);
    const email = `${repoName}-email-failure@example.com`;
    const orgName = `${repoName}-email-failure-repo`;
    let committedOrganizationId: string | null = null;
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    jest.mocked(sendOssInviteNewUserEmail).mockImplementation(async data => {
      committedOrganizationId = data.organizationId;
      throw new Error('Mailgun API key is unavailable');
    });

    try {
      const [result] = await caller.processOssCsv([
        {
          ...csvRow,
          githubUrl: `https://github.com/example/${orgName}`,
          email,
        },
      ]);

      expect(result).toMatchObject({
        success: true,
        orgId: expect.any(String),
        emailError: 'Mailgun API key is unavailable',
      });
      expect(committedOrganizationId).toBe(result.orgId);
      expect(sendOssInviteNewUserEmail).toHaveBeenCalledTimes(1);

      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, result.orgId!));
      expect(organization?.id).toBe(result.orgId);
      const invitation = await db
        .select({ id: organization_invitations.id })
        .from(organization_invitations)
        .where(eq(organization_invitations.organization_id, result.orgId!));
      expect(invitation).toHaveLength(1);
    } finally {
      consoleErrorSpy.mockRestore();
      const orgIds = committedOrganizationId ? [committedOrganizationId] : [];
      await cleanupOssData(orgIds);
    }
  });

  it('lists OSS sponsorships with correct per-org data using a constant query count', async () => {
    const caller = await createStaffCaller(true);
    const invitedUser = await insertTestUser({
      google_user_email: `${repoName}-invited@example.com`,
    });
    const memberUser = await insertTestUser({
      google_user_email: `${repoName}-member@example.com`,
    });
    const invitedEmail = invitedUser.google_user_email;
    const createdOrgIds: string[] = [];
    const createdUserIds = [invitedUser.id, memberUser.id];

    const insertOssOrg = async (name: string) => {
      const [organization] = await db
        .insert(organizations)
        .values({
          name,
          plan: 'enterprise',
          total_microdollars_acquired: 500_000_000,
          microdollars_used: 100_000_000,
          settings: {
            oss_sponsorship_tier: 2,
            oss_monthly_credit_amount_microdollars: 100_000_000,
            oss_github_url: `https://github.com/example/${name}`,
            oss_credits_last_reset_at: '2026-01-01T00:00:00.000Z',
          },
        })
        .returning();
      createdOrgIds.push(organization.id);
      return organization;
    };

    const insertOwnerInvitation = async (organizationId: string, email: string) => {
      await db.insert(organization_invitations).values({
        organization_id: organizationId,
        email,
        role: 'owner',
        invited_by: 'test-admin',
        expires_at: '2027-01-01T00:00:00.000Z',
      });
    };

    try {
      await db.insert(kiloclaw_instances).values({
        user_id: invitedUser.id,
        sandbox_id: `sandbox-${randomUUID()}`,
      });

      const invitationOrg = await insertOssOrg(`${repoName}-invitation-org`);
      await insertOwnerInvitation(invitationOrg.id, invitedEmail);
      await db.insert(platform_integrations).values({
        owned_by_organization_id: invitationOrg.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `${Math.floor(Math.random() * 1_000_000_000) + 1}`,
        integration_status: 'active',
        github_connection_role: 'workflow',
      });
      await db.insert(agent_configs).values({
        owned_by_organization_id: invitationOrg.id,
        agent_type: 'code_review',
        platform: 'github',
        is_enabled: true,
        created_by: 'test-admin',
      });
      await db.insert(cloud_agent_code_reviews).values([
        {
          owned_by_organization_id: invitationOrg.id,
          repo_full_name: 'example/repo',
          pr_number: 1,
          pr_url: 'https://github.com/example/repo/pull/1',
          pr_title: 'First review',
          pr_author: 'author',
          base_ref: 'main',
          head_ref: 'feature',
          head_sha: 'a'.repeat(40),
          status: 'completed',
          completed_at: '2026-02-01T00:00:00.000Z',
        },
        {
          owned_by_organization_id: invitationOrg.id,
          repo_full_name: 'example/repo',
          pr_number: 2,
          pr_url: 'https://github.com/example/repo/pull/2',
          pr_title: 'Latest review',
          pr_author: 'author',
          base_ref: 'main',
          head_ref: 'feature',
          head_sha: 'b'.repeat(40),
          status: 'completed',
          completed_at: '2026-03-01T00:00:00.000Z',
        },
      ]);

      const membershipOrg = await insertOssOrg(`${repoName}-membership-org`);
      await db.insert(organization_memberships).values({
        organization_id: membershipOrg.id,
        kilo_user_id: memberUser.id,
        role: 'owner',
      });

      const pendingInviteOrg = await insertOssOrg(`${repoName}-pending-org`);
      await insertOwnerInvitation(pendingInviteOrg.id, `${repoName}-unknown@example.com`);

      const selectSpy = jest.spyOn(db, 'select');
      const selectDistinctSpy = jest.spyOn(db, 'selectDistinct');
      const selectDistinctOnSpy = jest.spyOn(db, 'selectDistinctOn');
      const queryCount = () =>
        selectSpy.mock.calls.length +
        selectDistinctSpy.mock.calls.length +
        selectDistinctOnSpy.mock.calls.length;

      try {
        const firstResults = await caller.listOssSponsorships();
        const baselineQueryCount = queryCount();
        expect(baselineQueryCount).toBeGreaterThan(0);
        expect(baselineQueryCount).toBeLessThanOrEqual(10);

        const byId = new Map(firstResults.map(result => [result.organizationId, result]));
        expect(byId.get(invitationOrg.id)).toMatchObject({
          email: invitedEmail,
          hasKiloAccount: true,
          kiloUserId: invitedUser.id,
          organizationName: invitationOrg.name,
          monthlyCreditsUsd: 100,
          lastResetAt: '2026-01-01T00:00:00.000Z',
          currentBalanceUsd: 400,
          hasGitHubIntegration: true,
          hasCodeReviewsEnabled: true,
          isOnboardingComplete: true,
          hasCompletedCodeReview: true,
          hasKiloClawInstance: true,
        });
        expect(new Date(byId.get(invitationOrg.id)?.lastCodeReviewDate ?? 0).toISOString()).toBe(
          '2026-03-01T00:00:00.000Z'
        );
        expect(byId.get(membershipOrg.id)).toMatchObject({
          email: memberUser.google_user_email,
          hasKiloAccount: true,
          kiloUserId: memberUser.id,
          hasGitHubIntegration: false,
          hasCodeReviewsEnabled: false,
          isOnboardingComplete: false,
          hasCompletedCodeReview: false,
          lastCodeReviewDate: null,
          hasKiloClawInstance: false,
        });
        expect(byId.get(pendingInviteOrg.id)).toMatchObject({
          email: `${repoName}-unknown@example.com`,
          hasKiloAccount: false,
          kiloUserId: null,
          hasKiloClawInstance: false,
        });

        for (let index = 0; index < 3; index += 1) {
          const extraOrg = await insertOssOrg(`${repoName}-extra-org-${index}`);
          await insertOwnerInvitation(extraOrg.id, invitedEmail);
        }

        const beforeExpandedCount = queryCount();
        const expandedResults = await caller.listOssSponsorships();
        expect(expandedResults.length).toBeGreaterThanOrEqual(firstResults.length + 3);
        expect(queryCount() - beforeExpandedCount).toBe(baselineQueryCount);
        expect(baselineQueryCount).toBeLessThanOrEqual(10);
      } finally {
        selectSpy.mockRestore();
        selectDistinctSpy.mockRestore();
        selectDistinctOnSpy.mockRestore();
      }
    } finally {
      await cleanupOssData(createdOrgIds, createdUserIds);
    }
  });

  it('enrolls and grants credits through both mutations for a credit manager', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const existingOrg = await createTestOrganization('Existing OSS candidate', owner.id, 0);

    try {
      const [imported] = await caller.processOssCsv([csvRow]);
      expect(imported).toMatchObject({ success: true, orgId: expect.any(String) });
      if (!imported.orgId) throw new Error(imported.error);
      await expect(
        caller.addExistingOrgToOss(existingOrgInput(existingOrg.id))
      ).resolves.toMatchObject({ success: true, organizationId: existingOrg.id });

      const organizationIds = [imported.orgId, existingOrg.id];
      const grants = await db
        .select()
        .from(credit_transactions)
        .where(inArray(credit_transactions.organization_id, organizationIds));
      expect(grants).toHaveLength(2);
      for (const organizationId of organizationIds) {
        expect(grants).toContainEqual(
          expect.objectContaining({
            organization_id: organizationId,
            credit_category: 'oss-sponsorship',
            amount_microdollars: 100_000_000,
          })
        );
      }
    } finally {
      const importedOrgs = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.name, repoName));
      const organizationIds = [existingOrg.id, ...importedOrgs.map(org => org.id)];
      await db
        .delete(credit_transactions)
        .where(inArray(credit_transactions.organization_id, organizationIds));
      await db
        .delete(organization_invitations)
        .where(inArray(organization_invitations.organization_id, organizationIds));
      await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    }
  });
});
