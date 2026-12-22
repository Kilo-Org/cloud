import { randomUUID } from 'node:crypto';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
  admin_action_audit_logs,
  agent_configs,
  cloud_agent_code_reviews,
  credit_transactions,
  kiloclaw_instances,
  kilocode_users,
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
import type { grantEntityCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import { and, eq, inArray } from 'drizzle-orm';

const mockGrantState: {
  implementation:
    | ((
        ...args: Parameters<typeof grantEntityCreditForCategory>
      ) => ReturnType<typeof grantEntityCreditForCategory>)
    | null;
} = { implementation: null };

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/promotionalCredits') as Record<
    string,
    unknown
  > & {
    grantEntityCreditForCategory: typeof grantEntityCreditForCategory;
  };
  return {
    ...actual,
    grantEntityCreditForCategory: (
      ...args: Parameters<typeof actual.grantEntityCreditForCategory>
    ) => {
      if (mockGrantState.implementation) {
        return mockGrantState.implementation(...args);
      }
      return actual.grantEntityCreditForCategory(...args);
    },
  };
});

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/email'),
  sendOssInviteNewUserEmail: jest.fn(),
  sendOssInviteExistingUserEmail: jest.fn(),
}));

const sendNewUserEmailMock = sendOssInviteNewUserEmail as jest.MockedFunction<
  typeof sendOssInviteNewUserEmail
>;
const sendExistingUserEmailMock = sendOssInviteExistingUserEmail as jest.MockedFunction<
  typeof sendOssInviteExistingUserEmail
>;

beforeEach(() => {
  mockGrantState.implementation = null;
  sendNewUserEmailMock.mockReset();
  sendNewUserEmailMock.mockResolvedValue({ sent: true });
  sendExistingUserEmailMock.mockReset();
  sendExistingUserEmailMock.mockResolvedValue({ sent: true });
});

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

async function cleanupOrganizations(organizationIds: string[], userIds: string[] = []) {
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
    await db
      .delete(admin_action_audit_logs)
      .where(inArray(admin_action_audit_logs.target_id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
  }
  if (userIds.length > 0) {
    await db.delete(kiloclaw_instances).where(inArray(kiloclaw_instances.user_id, userIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  }
}

async function insertOssOrganization(
  name: string,
  settings: NonNullable<(typeof organizations.$inferInsert)['settings']> = {
    oss_sponsorship_tier: 2,
    oss_monthly_credit_amount_microdollars: 100_000_000,
    oss_github_url: 'https://github.com/example/repo',
  }
) {
  const [organization] = await db
    .insert(organizations)
    .values({ name, plan: 'enterprise', settings })
    .returning();
  return organization;
}

function insertCompletedReview(organizationId: string, completedAt: string | null) {
  return db.insert(cloud_agent_code_reviews).values({
    owned_by_organization_id: organizationId,
    repo_full_name: 'example/repo',
    pr_number: 1,
    pr_url: 'https://github.com/example/repo/pull/1',
    pr_title: 'Test PR',
    pr_author: 'author',
    base_ref: 'main',
    head_ref: 'feature',
    head_sha: randomUUID(),
    status: 'completed',
    completed_at: completedAt,
  });
}

describe('OSS sponsorship router', () => {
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

  it('lists OSS sponsorships with batched owner and activity lookups', async () => {
    const caller = await createStaffCaller(true);
    const invitedUser = await insertTestUser();
    const membershipUser = await insertTestUser();
    const suffix = randomUUID();
    const invitationOrg = await insertOssOrganization(`oss-invitation-${suffix}`);
    const membershipOrg = await insertOssOrganization(`oss-membership-${suffix}`);
    const organizationIds = [invitationOrg.id, membershipOrg.id];
    const earlierReview = new Date('2026-01-01T00:00:00.000Z');
    const laterReview = new Date('2026-02-01T00:00:00.000Z');

    try {
      await db.insert(organization_invitations).values({
        organization_id: invitationOrg.id,
        email: invitedUser.google_user_email,
        role: 'owner',
        invited_by: invitedUser.id,
        expires_at: '2027-01-01T00:00:00.000Z',
      });
      await db.insert(organization_memberships).values([
        {
          organization_id: invitationOrg.id,
          kilo_user_id: membershipUser.id,
          role: 'owner',
        },
        {
          organization_id: membershipOrg.id,
          kilo_user_id: membershipUser.id,
          role: 'owner',
        },
      ]);
      await db.insert(platform_integrations).values({
        owned_by_organization_id: invitationOrg.id,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        github_connection_role: 'workflow',
        platform_installation_id: `installation-${suffix}`,
      });
      await db.insert(agent_configs).values({
        owned_by_organization_id: invitationOrg.id,
        agent_type: 'code_review',
        platform: 'github',
        is_enabled: true,
        created_by: invitedUser.id,
      });
      await Promise.all([
        insertCompletedReview(invitationOrg.id, earlierReview.toISOString()),
        insertCompletedReview(invitationOrg.id, laterReview.toISOString()),
        insertCompletedReview(invitationOrg.id, null),
        insertCompletedReview(membershipOrg.id, null),
      ]);
      await db.insert(kiloclaw_instances).values([
        {
          user_id: invitedUser.id,
          sandbox_id: `active-${suffix}`,
        },
        {
          user_id: membershipUser.id,
          sandbox_id: `destroyed-${suffix}`,
          destroyed_at: new Date().toISOString(),
        },
      ]);

      const results = await caller.listOssSponsorships();
      const invitationResult = results.find(row => row.organizationId === invitationOrg.id);
      const membershipResult = results.find(row => row.organizationId === membershipOrg.id);

      expect(invitationResult).toMatchObject({
        email: invitedUser.google_user_email,
        hasKiloAccount: true,
        kiloUserId: invitedUser.id,
        organizationId: invitationOrg.id,
        organizationName: invitationOrg.name,
        hasGitHubIntegration: true,
        hasCodeReviewsEnabled: true,
        isOnboardingComplete: true,
        hasCompletedCodeReview: true,
        hasKiloClawInstance: true,
      });
      expect(new Date(invitationResult!.lastCodeReviewDate!).getTime()).toBe(laterReview.getTime());
      expect(membershipResult).toMatchObject({
        email: membershipUser.google_user_email,
        hasKiloAccount: true,
        kiloUserId: membershipUser.id,
        organizationId: membershipOrg.id,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: true,
        lastCodeReviewDate: null,
        hasKiloClawInstance: false,
      });
    } finally {
      await cleanupOrganizations(organizationIds, [invitedUser.id, membershipUser.id]);
    }
  });

  it('keeps listOssSponsorships query count bounded as OSS organizations grow', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const suffix = randomUUID();
    const organizationIds: string[] = [];
    const selectSpy = jest.spyOn(db, 'select');
    const selectDistinctSpy = jest.spyOn(db, 'selectDistinct');
    const selectDistinctOnSpy = jest.spyOn(db, 'selectDistinctOn');
    const queryCount = () =>
      selectSpy.mock.calls.length +
      selectDistinctSpy.mock.calls.length +
      selectDistinctOnSpy.mock.calls.length;

    try {
      const firstOrg = await insertOssOrganization(`oss-scale-one-${suffix}`);
      organizationIds.push(firstOrg.id);
      await db.insert(organization_memberships).values({
        organization_id: firstOrg.id,
        kilo_user_id: owner.id,
        role: 'owner',
      });

      selectSpy.mockClear();
      selectDistinctSpy.mockClear();
      selectDistinctOnSpy.mockClear();
      await caller.listOssSponsorships();
      const oneOrgQueryCount = queryCount();

      for (let index = 0; index < 3; index++) {
        const org = await insertOssOrganization(`oss-scale-many-${suffix}-${index}`);
        organizationIds.push(org.id);
        await db.insert(organization_memberships).values({
          organization_id: org.id,
          kilo_user_id: owner.id,
          role: 'owner',
        });
      }

      selectSpy.mockClear();
      selectDistinctSpy.mockClear();
      selectDistinctOnSpy.mockClear();
      await caller.listOssSponsorships();
      const manyOrgQueryCount = queryCount();

      expect(oneOrgQueryCount).toBeGreaterThan(0);
      expect(manyOrgQueryCount).toBe(oneOrgQueryCount);
      expect(manyOrgQueryCount).toBeLessThanOrEqual(8);
    } finally {
      selectSpy.mockRestore();
      selectDistinctSpy.mockRestore();
      selectDistinctOnSpy.mockRestore();
      await cleanupOrganizations(organizationIds, [owner.id]);
    }
  });

  it('short-circuits empty OSS sponsorship listings after one query', async () => {
    const caller = await createStaffCaller(true);
    const where = jest.fn().mockResolvedValue([]);
    const from = jest.fn().mockReturnValue({ where });
    const selectSpy = jest.spyOn(db, 'select').mockReturnValueOnce({ from } as never);
    const selectDistinctSpy = jest.spyOn(db, 'selectDistinct');
    const selectDistinctOnSpy = jest.spyOn(db, 'selectDistinctOn');

    try {
      await expect(caller.listOssSponsorships()).resolves.toEqual([]);
      expect(selectSpy).toHaveBeenCalledTimes(1);
      expect(selectDistinctSpy).not.toHaveBeenCalled();
      expect(selectDistinctOnSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
      selectDistinctSpy.mockRestore();
      selectDistinctOnSpy.mockRestore();
    }
  });

  it('sends invite email after commit and keeps the org on email failure', async () => {
    const caller = await createStaffCaller(true);
    const suffix = randomUUID();
    const row = {
      ...csvRow,
      githubUrl: `https://github.com/example/oss-email-failure-${suffix}`,
      email: `oss-email-failure-${suffix}@example.com`,
    };
    let organizationVisibleAtEmailTime = false;
    sendNewUserEmailMock.mockImplementation(async data => {
      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, data.organizationId));
      organizationVisibleAtEmailTime = !!organization;
      throw new Error('mail delivery failed');
    });

    const [result] = await caller.processOssCsv([row]);
    const organizationId = result?.orgId ?? '';
    try {
      expect(organizationVisibleAtEmailTime).toBe(true);
      expect(result).toMatchObject({
        success: false,
        orgId: expect.any(String),
      });
      expect(result?.error).toContain('mail delivery failed');

      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, organizationId));
      expect(organization).toBeDefined();

      const auditRows = await db
        .select({ targetId: admin_action_audit_logs.target_id })
        .from(admin_action_audit_logs)
        .where(
          and(
            eq(admin_action_audit_logs.action, 'oss_sponsorship.enroll'),
            eq(admin_action_audit_logs.target_id, organizationId)
          )
        );
      expect(auditRows.length).toBeGreaterThan(0);
    } finally {
      await cleanupOrganizations(organizationId ? [organizationId] : []);
    }
  });

  it('sends existing-user invite email only after the transaction commits', async () => {
    const caller = await createStaffCaller(true);
    const suffix = randomUUID();
    const existingUser = await insertTestUser({
      google_user_email: `oss-existing-${suffix}@example.com`,
    });
    const row = {
      ...csvRow,
      githubUrl: `https://github.com/example/oss-existing-${suffix}`,
      email: existingUser.google_user_email,
    };
    let organizationVisibleAtEmailTime = false;
    sendExistingUserEmailMock.mockImplementation(async data => {
      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, data.organizationId));
      organizationVisibleAtEmailTime = !!organization;
      return { sent: true };
    });

    const [result] = await caller.processOssCsv([row]);
    const organizationId = result?.orgId ?? '';
    try {
      expect(result).toMatchObject({ success: true, orgId: expect.any(String) });
      expect(organizationVisibleAtEmailTime).toBe(true);
      expect(sendExistingUserEmailMock).toHaveBeenCalledWith(
        expect.objectContaining({
          to: existingUser.google_user_email,
          organizationId,
        })
      );
    } finally {
      await cleanupOrganizations(organizationId ? [organizationId] : [], [existingUser.id]);
    }
  });

  it('does not send invite email when the transaction fails', async () => {
    const caller = await createStaffCaller(true);
    const suffix = randomUUID();
    const organizationName = `oss-rollback-${suffix}`;
    mockGrantState.implementation = async () => ({
      success: false,
      message: 'forced credit grant failure',
    });

    const [result] = await caller.processOssCsv([
      {
        ...csvRow,
        githubUrl: `https://github.com/example/${organizationName}`,
        email: `${organizationName}@example.com`,
      },
    ]);

    expect(result).toMatchObject({
      success: false,
      orgId: null,
      error: 'Failed to grant credits: forced credit grant failure',
    });
    expect(sendNewUserEmailMock).not.toHaveBeenCalled();
    expect(sendExistingUserEmailMock).not.toHaveBeenCalled();

    const [organization] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.name, organizationName));
    expect(organization).toBeUndefined();
  });
});
