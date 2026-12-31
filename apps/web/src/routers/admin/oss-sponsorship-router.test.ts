import { randomUUID } from 'node:crypto';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createSessionCallerForRouter } from '@/routers/router-test-caller';
import {
  admin_action_audit_logs,
  agent_configs,
  cloud_agent_code_reviews,
  credit_transactions,
  kiloclaw_instances,
  organization_invitations,
  organization_memberships,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { grantEntityCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import type * as PromotionalCreditsModule from '@kilocode/web-shared/lib/promotionalCredits';
import {
  sendOssExistingOrgProvisionedEmail,
  sendOssInviteExistingUserEmail,
  sendOssInviteNewUserEmail,
} from '@kilocode/web-shared/lib/email';
import { eq, inArray } from 'drizzle-orm';
import { setAdminActionSinkForTest } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  extractRepoNameFromUrl,
  ossSponsorshipRouter,
} from '@/routers/admin/oss-sponsorship-router';
import { getProfileRedirectPath } from '@/lib/user/profile-redirect-path';
import { clearProfileRedirectPathCache } from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { MAX_OSS_CSV_ROWS } from '@/lib/oss-sponsorship/constants';

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/email'),
  sendOssInviteNewUserEmail: jest.fn(),
  sendOssInviteExistingUserEmail: jest.fn(),
  sendOssExistingOrgProvisionedEmail: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/promotionalCredits');
  return {
    ...actual,
    grantEntityCreditForCategory: jest.fn(
      (...args: Parameters<typeof actual.grantEntityCreditForCategory>) =>
        actual.grantEntityCreditForCategory(...args)
    ),
  };
});

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ ossSponsorship: ossSponsorshipRouter }),
});

const repoName = `oss-${randomUUID()}`;
const csvRow = {
  githubUrl: `https://github.com/example/${repoName}`,
  email: `${repoName}@example.com`,
  creditsDollars: 100,
  tier: 2 as const,
};

async function createStaffSession(canManageCredits: boolean) {
  const staff = await insertTestUser({ is_admin: true, can_manage_credits: canManageCredits });
  return {
    staff,
    caller: (await createSessionCallerForRouter(testRouter, staff.id)).admin.ossSponsorship,
  };
}

async function createStaffCaller(canManageCredits: boolean) {
  return (await createStaffSession(canManageCredits)).caller;
}

function existingOrgInput(organizationId: string) {
  return { organizationId, tier: 2 as const, monthlyTopUpDollars: 100, addInitialGrant: true };
}

const actualGrantEntityCreditForCategory = jest.requireActual<typeof PromotionalCreditsModule>(
  '@kilocode/web-shared/lib/promotionalCredits'
).grantEntityCreditForCategory;

const existingUserMock = jest.mocked(sendOssInviteExistingUserEmail);
const newUserMock = jest.mocked(sendOssInviteNewUserEmail);
const provisionedOrgMock = jest.mocked(sendOssExistingOrgProvisionedEmail);
const grantMock = jest.mocked(grantEntityCreditForCategory);

beforeEach(() => {
  existingUserMock.mockReset();
  newUserMock.mockReset();
  provisionedOrgMock.mockReset();
  grantMock.mockReset();
  grantMock.mockImplementation(actualGrantEntityCreditForCategory);
});

async function cleanupOrganizations(organizationIds: string[], kiloclawInstanceIds: string[] = []) {
  if (kiloclawInstanceIds.length > 0) {
    await db.delete(kiloclaw_instances).where(inArray(kiloclaw_instances.id, kiloclawInstanceIds));
  }
  if (organizationIds.length > 0) {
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
      .delete(credit_transactions)
      .where(inArray(credit_transactions.organization_id, organizationIds));
    await db
      .delete(organization_invitations)
      .where(inArray(organization_invitations.organization_id, organizationIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
  }
}

function uniq(prefix: string) {
  return `${prefix}-${randomUUID()}`;
}

type OssOrgSettings = NonNullable<typeof organizations.$inferInsert.settings>;

function ossOrgRow(overrides: Partial<typeof csvRow> = {}) {
  const repo = uniq('oss-row');
  return {
    githubUrl: `https://github.com/example/${repo}`,
    email: `${repo}@example.com`,
    creditsDollars: 100,
    tier: 2 as const,
    ...overrides,
  };
}

describe('OSS sponsorship router', () => {
  it('denies both enrollment mutations to staff without credit management access', async () => {
    const caller = await createStaffCaller(false);

    await expect(caller.processOssCsv([csvRow])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.addExistingOrgToOss(existingOrgInput(randomUUID()))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('rejects CSV batches above MAX_OSS_CSV_ROWS', async () => {
    const caller = await createStaffCaller(true);
    const rows = Array.from({ length: MAX_OSS_CSV_ROWS + 1 }, () => ossOrgRow());

    await expect(caller.processOssCsv(rows)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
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

  it('persists the same enrollment fields from both write paths without overwriting existing GitHub URLs', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const existingGithubUrl = 'https://github.com/example/existing-url';
    const existingOrg = await createTestOrganization(
      'Existing OSS fields candidate',
      owner.id,
      0,
      { oss_github_url: existingGithubUrl },
      true
    );
    const row = ossOrgRow();
    let csvOrgId: string | null = null;
    try {
      const before = Date.now();
      const [imported] = await caller.processOssCsv([row]);
      expect(imported).toMatchObject({ success: true, orgId: expect.any(String) });
      if (!imported.orgId) throw new Error(imported.error);
      csvOrgId = imported.orgId;
      await caller.addExistingOrgToOss(existingOrgInput(existingOrg.id));

      const [csvOrg] = await db.select().from(organizations).where(eq(organizations.id, csvOrgId));
      const [enrolledOrg] = await db
        .select()
        .from(organizations)
        .where(eq(organizations.id, existingOrg.id));

      expect(csvOrg.plan).toBe('enterprise');
      expect(enrolledOrg.plan).toBe('enterprise');
      expect(csvOrg.require_seats).toBe(false);
      expect(enrolledOrg.require_seats).toBe(false);
      const expectedTrialEnd = before + 365 * 24 * 60 * 60 * 1000;
      expect(new Date(csvOrg.free_trial_end_at!).getTime()).toBeGreaterThanOrEqual(
        expectedTrialEnd
      );
      expect(new Date(enrolledOrg.free_trial_end_at!).getTime()).toBeGreaterThanOrEqual(
        expectedTrialEnd
      );
      expect(new Date(enrolledOrg.free_trial_end_at!).getTime()).toBeLessThan(
        expectedTrialEnd + 60_000
      );

      for (const org of [csvOrg, enrolledOrg]) {
        expect(org.settings).toMatchObject({
          suppress_trial_messaging: true,
          oss_sponsorship_tier: 2,
          oss_monthly_credit_amount_microdollars: 100_000_000,
          oss_credits_last_reset_at: expect.any(String),
        });
      }
      expect(csvOrg.settings.oss_github_url).toBe(row.githubUrl);
      expect(enrolledOrg.settings.oss_github_url).toBe(existingGithubUrl);
    } finally {
      await cleanupOrganizations(csvOrgId ? [csvOrgId, existingOrg.id] : [existingOrg.id]);
    }
  });

  it('creates and funds one organization when two uploads name the same repository in different case', async () => {
    const caller = await createStaffCaller(true);
    const row = ossOrgRow();
    const name = extractRepoNameFromUrl(row.githubUrl)!;
    const upperName = name.toUpperCase();
    const upperRow = { ...row, githubUrl: `https://github.com/example/${upperName}` };
    try {
      const results = (
        await Promise.all([caller.processOssCsv([row]), caller.processOssCsv([upperRow])])
      ).flat();

      expect(results.filter(result => result.success)).toHaveLength(1);
      expect(results.find(result => !result.success)?.error).toContain('already exists');
      const created = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(inArray(organizations.name, [name, upperName]));
      expect(created).toHaveLength(1);
      expect(
        await db
          .select({ id: credit_transactions.id })
          .from(credit_transactions)
          .where(eq(credit_transactions.organization_id, created[0]!.id))
      ).toHaveLength(1);
    } finally {
      const created = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(inArray(organizations.name, [name, upperName]));
      await cleanupOrganizations(created.map(org => org.id));
    }
  });

  it('sends the new-user invite email only after the enrollment transaction commits', async () => {
    const caller = await createStaffCaller(true);
    const row = ossOrgRow();
    let organizationCommittedDuringEmail: boolean | null = null;
    newUserMock.mockImplementation(async args => {
      const rows = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, args.organizationId));
      organizationCommittedDuringEmail = rows.length === 1;
      return { sent: true as const };
    });

    let orgId: string | null = null;
    try {
      const [result] = await caller.processOssCsv([row]);
      expect(result).toMatchObject({ success: true, orgId: expect.any(String) });
      orgId = result.orgId;
      expect(organizationCommittedDuringEmail).toBe(true);
      expect(newUserMock).toHaveBeenCalledTimes(1);
    } finally {
      if (orgId) await cleanupOrganizations([orgId]);
    }
  });

  it('does not send an invite email when the enrollment transaction rolls back', async () => {
    const caller = await createStaffCaller(true);
    const row = ossOrgRow();
    grantMock.mockResolvedValueOnce({ success: false, message: 'forced credit failure' });

    const [result] = await caller.processOssCsv([row]);

    expect(result).toMatchObject({
      success: false,
      orgId: null,
      error: expect.stringContaining('forced credit failure'),
    });
    expect(newUserMock).not.toHaveBeenCalled();
    const rows = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.name, row.githubUrl.split('/').pop()!));
    expect(rows).toHaveLength(0);
  });

  it('keeps the committed organization and returns success when post-commit email dispatch throws', async () => {
    const caller = await createStaffCaller(true);
    const row = ossOrgRow();
    newUserMock.mockRejectedValueOnce(new Error(`smtp rejected ${row.email}`));
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    let orgId: string | null = null;
    try {
      const [result] = await caller.processOssCsv([row]);
      expect(result).toMatchObject({ success: true, orgId: expect.any(String) });
      orgId = result.orgId;
      const rows = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, orgId!));
      expect(rows).toHaveLength(1);
      const logArgs = errorSpy.mock.calls.find(call =>
        String(call[0]).includes('Failed to send invite email')
      );
      expect(logArgs?.[1]).toEqual({ errorType: 'Error' });
      expect(JSON.stringify(logArgs)).not.toContain(row.email);
    } finally {
      errorSpy.mockRestore();
      if (orgId) await cleanupOrganizations([orgId]);
    }
  });

  it('sends the existing-user invite email after the enrollment transaction commits', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const row = ossOrgRow({ email: owner.google_user_email });
    clearProfileRedirectPathCache();
    expect(await getProfileRedirectPath(owner)).toBe('/profile');
    let organizationCommittedDuringEmail: boolean | null = null;
    existingUserMock.mockImplementation(async args => {
      const rows = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, args.organizationId));
      organizationCommittedDuringEmail = rows.length === 1;
      return { sent: true as const };
    });

    let orgId: string | null = null;
    try {
      const [result] = await caller.processOssCsv([row]);
      expect(result).toMatchObject({ success: true, orgId: expect.any(String) });
      orgId = result.orgId;
      expect(await getProfileRedirectPath(owner)).toBe(`/organizations/${orgId}`);
      expect(organizationCommittedDuringEmail).toBe(true);
      expect(existingUserMock).toHaveBeenCalledTimes(1);
      expect(newUserMock).not.toHaveBeenCalled();
    } finally {
      if (orgId) await cleanupOrganizations([orgId]);
    }
  });

  it('returns batched listOssSponsorships data with O(1) database queries', async () => {
    const caller = await createStaffCaller(true);
    const invitedUser = await insertTestUser();
    const membershipOwner = await insertTestUser();
    const otherMember = await insertTestUser();
    const orgIds: string[] = [];
    const kiloclawIds: string[] = [];

    try {
      const insertOrg = async (
        name: string,
        settings: OssOrgSettings,
        balance: { acquired: number; used: number }
      ) => {
        const [org] = await db
          .insert(organizations)
          .values({
            name,
            plan: 'enterprise',
            settings,
            total_microdollars_acquired: balance.acquired,
            microdollars_used: balance.used,
          })
          .returning({ id: organizations.id });
        orgIds.push(org.id);
        return org.id;
      };

      // Scenario A: invitation owner (precedence over membership), existing user,
      // healthy workflow integration, enabled config, multiple completed reviews,
      // and an active KiloClaw instance.
      const orgA = await insertOrg(
        uniq('oss-list-a'),
        {
          oss_sponsorship_tier: 2,
          oss_monthly_credit_amount_microdollars: 5_000_000,
          oss_credits_last_reset_at: '2026-01-01T00:00:00.000Z',
          oss_github_url: 'https://github.com/example/a',
        },
        { acquired: 10_200_000, used: 2_200_000 }
      );
      await db
        .insert(organization_memberships)
        .values([{ organization_id: orgA, kilo_user_id: otherMember.id, role: 'owner' }]);
      await db.insert(organization_invitations).values({
        organization_id: orgA,
        email: invitedUser.google_user_email,
        role: 'owner',
        invited_by: otherMember.id,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      });
      await db.insert(platform_integrations).values({
        owned_by_organization_id: orgA,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        platform_installation_id: uniq('install-a'),
        github_app_type: 'standard',
        github_connection_role: 'workflow',
      });
      await db.insert(agent_configs).values({
        owned_by_organization_id: orgA,
        agent_type: 'code_review',
        platform: 'github',
        config: {},
        is_enabled: true,
        created_by: otherMember.id,
      });
      await db.insert(cloud_agent_code_reviews).values([
        {
          owned_by_organization_id: orgA,
          repo_full_name: 'example/a',
          pr_number: 1,
          pr_url: 'https://github.com/example/a/pull/1',
          pr_title: 'First',
          pr_author: 'octocat',
          base_ref: 'main',
          head_ref: 'feature/1',
          head_sha: 'sha-1',
          status: 'completed',
          completed_at: '2026-02-01T00:00:00.000Z',
        },
        {
          owned_by_organization_id: orgA,
          repo_full_name: 'example/a',
          pr_number: 2,
          pr_url: 'https://github.com/example/a/pull/2',
          pr_title: 'Second',
          pr_author: 'octocat',
          base_ref: 'main',
          head_ref: 'feature/2',
          head_sha: 'sha-2',
          status: 'completed',
          completed_at: '2026-03-01T00:00:00.000Z',
        },
        {
          owned_by_organization_id: orgA,
          repo_full_name: 'example/a',
          pr_number: 3,
          pr_url: 'https://github.com/example/a/pull/3',
          pr_title: 'Pending',
          pr_author: 'octocat',
          base_ref: 'main',
          head_ref: 'feature/3',
          head_sha: 'sha-3',
          status: 'running',
          completed_at: '2026-04-01T00:00:00.000Z',
        },
      ]);
      const [activeInstance] = await db
        .insert(kiloclaw_instances)
        .values({ user_id: invitedUser.id, sandbox_id: uniq('sandbox-a') })
        .returning({ id: kiloclaw_instances.id });
      kiloclawIds.push(activeInstance.id);

      // Scenario B: membership owner, disabled config, only a completed review with
      // null completed_at, and a destroyed KiloClaw instance.
      const orgB = await insertOrg(
        uniq('oss-list-b'),
        { oss_sponsorship_tier: 1, oss_monthly_credit_amount_microdollars: null },
        { acquired: 0, used: 0 }
      );
      await db.insert(organization_memberships).values({
        organization_id: orgB,
        kilo_user_id: membershipOwner.id,
        role: 'owner',
      });
      await db.insert(agent_configs).values({
        owned_by_organization_id: orgB,
        agent_type: 'code_review',
        platform: 'github',
        config: {},
        is_enabled: false,
        created_by: membershipOwner.id,
      });
      await db.insert(cloud_agent_code_reviews).values({
        owned_by_organization_id: orgB,
        repo_full_name: 'example/b',
        pr_number: 1,
        pr_url: 'https://github.com/example/b/pull/1',
        pr_title: 'Null completion',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/1',
        head_sha: 'sha-b1',
        status: 'completed',
        completed_at: null,
      });
      const [destroyedInstance] = await db
        .insert(kiloclaw_instances)
        .values({
          user_id: membershipOwner.id,
          sandbox_id: uniq('sandbox-b'),
          destroyed_at: new Date().toISOString(),
        })
        .returning({ id: kiloclaw_instances.id });
      kiloclawIds.push(destroyedInstance.id);

      // Scenario C: invitation for an email with no Kilo account, no other data.
      const orgC = await insertOrg(
        uniq('oss-list-c'),
        { oss_sponsorship_tier: 3 },
        {
          acquired: 0,
          used: 0,
        }
      );
      await db.insert(organization_invitations).values({
        organization_id: orgC,
        email: uniq('ghost') + '@example.com',
        role: 'owner',
        invited_by: otherMember.id,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      });

      // Scenario D: no invitation and no owner membership.
      const orgD = await insertOrg(
        uniq('oss-list-d'),
        { oss_sponsorship_tier: 1 },
        {
          acquired: 0,
          used: 0,
        }
      );

      const selectSpy = jest.spyOn(db, 'select');
      let results: Awaited<ReturnType<typeof caller.listOssSponsorships>>['items'];
      let total: number;
      let selectCalls = 0;
      try {
        const page = await caller.listOssSponsorships({ limit: 200 });
        results = page.items;
        total = page.total;
        selectCalls = selectSpy.mock.calls.length;
      } finally {
        selectSpy.mockRestore();
      }
      expect(selectCalls).toBeLessThanOrEqual(9);
      expect(total).toBeGreaterThanOrEqual(4);

      const byId = new Map(
        results
          .filter(result => orgIds.includes(result.organizationId))
          .map(r => [r.organizationId, r])
      );

      expect(byId.get(orgA)).toMatchObject({
        email: invitedUser.google_user_email,
        hasKiloAccount: true,
        kiloUserId: invitedUser.id,
        organizationName: expect.any(String),
        githubUrl: 'https://github.com/example/a',
        tier: 2,
        monthlyCreditsUsd: 5,
        lastResetAt: '2026-01-01T00:00:00.000Z',
        currentBalanceUsd: 8,
        hasGitHubIntegration: true,
        hasCodeReviewsEnabled: true,
        isOnboardingComplete: true,
        hasCompletedCodeReview: true,
        hasKiloClawInstance: true,
      });
      expect(new Date(byId.get(orgA)!.lastCodeReviewDate!).toISOString()).toBe(
        '2026-03-01T00:00:00.000Z'
      );

      expect(byId.get(orgB)).toMatchObject({
        email: membershipOwner.google_user_email,
        hasKiloAccount: true,
        kiloUserId: membershipOwner.id,
        tier: 1,
        monthlyCreditsUsd: null,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: true,
        lastCodeReviewDate: null,
        hasKiloClawInstance: false,
      });

      const orgCInvitation = (
        await db
          .select({ email: organization_invitations.email })
          .from(organization_invitations)
          .where(eq(organization_invitations.organization_id, orgC))
      )[0].email;
      expect(byId.get(orgC)).toMatchObject({
        email: orgCInvitation,
        hasKiloAccount: false,
        kiloUserId: null,
        tier: 3,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        lastCodeReviewDate: null,
        hasKiloClawInstance: false,
      });

      expect(byId.get(orgD)).toMatchObject({
        email: null,
        hasKiloAccount: false,
        kiloUserId: null,
        tier: 1,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        lastCodeReviewDate: null,
        hasKiloClawInstance: false,
      });
    } finally {
      await cleanupOrganizations(orgIds, kiloclawIds);
    }
  });

  it('defaults listOssSponsorships pagination when called without input', async () => {
    const caller = await createStaffCaller(true);

    const result = await caller.listOssSponsorships();

    expect(result.limit).toBe(50);
    expect(result.offset).toBe(0);
    expect(Array.isArray(result.items)).toBe(true);
    expect(result.total).toBeGreaterThanOrEqual(result.items.length);
    expect(result.items.length).toBeLessThanOrEqual(50);
  });

  it('paginates deterministically and filters server-side with an independent total', async () => {
    const caller = await createStaffCaller(true);
    const prefix = uniq('oss-page');
    const orgIds: string[] = [];
    try {
      const insertOrg = async (
        name: string,
        tier: 1 | 2 | 3,
        created_at: string
      ): Promise<string> => {
        const [org] = await db
          .insert(organizations)
          .values({
            name: `${prefix}-${name}`,
            plan: 'enterprise',
            settings: { oss_sponsorship_tier: tier },
            created_at,
          })
          .returning({ id: organizations.id });
        orgIds.push(org.id);
        return org.id;
      };

      const oldest = await insertOrg('oldest', 1, '2026-01-01T00:00:00.000Z');
      const middle = await insertOrg('middle', 2, '2026-01-02T00:00:00.000Z');
      const newestA = await insertOrg('newest-a', 2, '2026-01-03T00:00:00.000Z');
      const newestB = await insertOrg('newest-b', 2, '2026-01-03T00:00:00.000Z');

      const expectedOrder = [newestA, newestB]
        .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
        .concat(middle, oldest);

      const firstPage = await caller.listOssSponsorships({
        limit: 2,
        offset: 0,
        search: prefix,
      });
      expect(firstPage).toMatchObject({ total: 4, limit: 2, offset: 0 });
      expect(firstPage.items.map(item => item.organizationId)).toEqual(expectedOrder.slice(0, 2));

      const secondPage = await caller.listOssSponsorships({
        limit: 2,
        offset: 2,
        search: prefix,
      });
      expect(secondPage).toMatchObject({ total: 4, limit: 2, offset: 2 });
      expect(secondPage.items.map(item => item.organizationId)).toEqual(expectedOrder.slice(2));

      const tierFiltered = await caller.listOssSponsorships({
        limit: 10,
        offset: 0,
        search: prefix,
        tier: 2,
      });
      expect(tierFiltered.total).toBe(3);
      expect(tierFiltered.items.map(item => item.organizationId).sort()).toEqual(
        [middle, newestA, newestB].sort()
      );

      const selectSpy = jest.spyOn(db, 'select');
      let emptyPage: Awaited<ReturnType<typeof caller.listOssSponsorships>>;
      let selectCalls = 0;
      try {
        emptyPage = await caller.listOssSponsorships({ limit: 2, offset: 10, search: prefix });
        selectCalls = selectSpy.mock.calls.length;
      } finally {
        selectSpy.mockRestore();
      }
      expect(selectCalls).toBeLessThanOrEqual(2);
      expect(emptyPage).toEqual({ items: [], total: 4, limit: 2, offset: 10 });
    } finally {
      await cleanupOrganizations(orgIds);
    }
  });

  it('filters and sorts listOssSponsorships server-side before paginating', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const prefix = uniq('oss-filter');
    const orgIds: string[] = [];
    try {
      const insertOrg = async (
        name: string,
        tier: 1 | 2 | 3,
        created_at: string
      ): Promise<string> => {
        const [org] = await db
          .insert(organizations)
          .values({
            name: `${prefix}-${name}`,
            plan: 'enterprise',
            settings: { oss_sponsorship_tier: tier },
            created_at,
          })
          .returning({ id: organizations.id });
        orgIds.push(org.id);
        return org.id;
      };

      const oldest = await insertOrg('oldest', 1, '2026-01-01T00:00:00.000Z');
      const middle = await insertOrg('middle', 2, '2026-01-02T00:00:00.000Z');
      const newestA = await insertOrg('newest-a', 2, '2026-01-03T00:00:00.000Z');
      const newestB = await insertOrg('newest-b', 3, '2026-01-03T00:00:00.000Z');

      await db.insert(organization_memberships).values({
        organization_id: middle,
        kilo_user_id: owner.id,
        role: 'owner',
      });
      await db.insert(platform_integrations).values({
        owned_by_organization_id: newestA,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        platform_installation_id: uniq('install-filter'),
        github_app_type: 'standard',
        github_connection_role: 'workflow',
      });
      await db.insert(agent_configs).values({
        owned_by_organization_id: newestA,
        agent_type: 'code_review',
        platform: 'github',
        config: {},
        is_enabled: true,
        created_by: owner.id,
      });
      await db.insert(cloud_agent_code_reviews).values({
        owned_by_organization_id: newestB,
        repo_full_name: 'example/filter',
        pr_number: 1,
        pr_url: 'https://github.com/example/filter/pull/1',
        pr_title: 'Filter',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/filter',
        head_sha: 'sha-filter',
        status: 'completed',
        completed_at: '2026-04-01T00:00:00.000Z',
      });

      const base = { search: prefix, limit: 10, offset: 0 };
      const hasKilo = await caller.listOssSponsorships({ ...base, hasKiloAccount: 'yes' });
      expect(hasKilo.total).toBe(1);
      expect(hasKilo.items.map(item => item.organizationId)).toEqual([middle]);

      const noKilo = await caller.listOssSponsorships({ ...base, hasKiloAccount: 'no' });
      expect(noKilo.total).toBe(3);
      expect(noKilo.items.map(item => item.organizationId).sort()).toEqual(
        [oldest, newestA, newestB].sort()
      );

      const github = await caller.listOssSponsorships({
        ...base,
        hasGitHubIntegration: 'yes',
      });
      expect(github.total).toBe(1);
      expect(github.items.map(item => item.organizationId)).toEqual([newestA]);

      const codeReviews = await caller.listOssSponsorships({
        ...base,
        hasCodeReviewsEnabled: 'yes',
      });
      expect(codeReviews.total).toBe(1);
      expect(codeReviews.items.map(item => item.organizationId)).toEqual([newestA]);

      const onboarding = await caller.listOssSponsorships({
        ...base,
        isOnboardingComplete: 'yes',
      });
      expect(onboarding.total).toBe(1);
      expect(onboarding.items.map(item => item.organizationId)).toEqual([newestA]);

      const notOnboarding = await caller.listOssSponsorships({
        ...base,
        isOnboardingComplete: 'no',
      });
      expect(notOnboarding.total).toBe(3);
      expect(notOnboarding.items.map(item => item.organizationId).sort()).toEqual(
        [oldest, middle, newestB].sort()
      );

      const byName = await caller.listOssSponsorships({
        ...base,
        sortField: 'organizationName',
        sortDirection: 'asc',
      });
      expect(byName.items.map(item => item.organizationId)).toEqual([
        middle,
        newestA,
        newestB,
        oldest,
      ]);

      const byTier = await caller.listOssSponsorships({
        ...base,
        sortField: 'tier',
        sortDirection: 'asc',
      });
      expect(byTier.items[0]?.organizationId).toBe(oldest);
      expect(byTier.items.at(-1)?.organizationId).toBe(newestB);

      const byLastReview = await caller.listOssSponsorships({
        ...base,
        sortField: 'lastCodeReviewDate',
        sortDirection: 'desc',
      });
      expect(byLastReview.items[0]?.organizationId).toBe(newestB);

      const filteredPage = await caller.listOssSponsorships({
        ...base,
        hasGitHubIntegration: 'no',
        sortField: 'organizationName',
        sortDirection: 'asc',
        limit: 2,
        offset: 0,
      });
      expect(filteredPage.total).toBe(3);
      expect(filteredPage.items.map(item => item.organizationId)).toEqual([middle, newestB]);

      const nextFilteredPage = await caller.listOssSponsorships({
        ...base,
        hasGitHubIntegration: 'no',
        sortField: 'organizationName',
        sortDirection: 'asc',
        limit: 2,
        offset: 2,
      });
      expect(nextFilteredPage.total).toBe(3);
      expect(nextFilteredPage.items.map(item => item.organizationId)).toEqual([oldest]);
    } finally {
      await cleanupOrganizations(orgIds);
    }
  });

  it('batches CSV enrollment audit entries in row order with a fallback when none succeed', async () => {
    const { staff, caller } = await createStaffSession(true);
    const rows = [ossOrgRow(), ossOrgRow()];
    const events: Array<Record<string, unknown>> = [];
    setAdminActionSinkForTest(event => events.push(event as unknown as Record<string, unknown>));
    const orgIds: string[] = [];
    try {
      const results = await caller.processOssCsv(rows);
      orgIds.push(...results.flatMap(result => (result.orgId ? [result.orgId] : [])));
      expect(results.every(result => result.success)).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: 'oss_sponsorship.enroll',
        entryCount: 2,
        targetIds: orgIds,
      });

      events.length = 0;
      const failed = await caller.processOssCsv(rows);
      expect(failed.every(result => !result.success)).toBe(true);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: 'oss_sponsorship.enroll',
        targetId: null,
        metadata: { source: 'csv', rowCount: 2 },
      });

      const stored = await db
        .select({
          targetId: admin_action_audit_logs.target_id,
          message: admin_action_audit_logs.message,
        })
        .from(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.actor_id, staff.id));
      expect(stored).toHaveLength(3);
      expect(stored.filter(row => row.targetId === null)).toHaveLength(1);
      expect(stored.every(row => row.message.includes('OSS sponsorship'))).toBe(true);
    } finally {
      setAdminActionSinkForTest(null);
      await cleanupOrganizations(orgIds);
      await db
        .delete(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.actor_id, staff.id));
    }
  });

  it('sends provisioned email to resolved owner addresses only when enrolling existing orgs', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const emptyEmailOwner = await insertTestUser({ google_user_email: '' });
    const member = await insertTestUser();
    const existingOrg = await createTestOrganization('Existing OSS email candidate', owner.id, 0);
    const anotherOrg = await createTestOrganization(
      'Existing OSS no owner email candidate',
      emptyEmailOwner.id,
      0
    );
    await db.insert(organization_memberships).values([
      { organization_id: existingOrg.id, kilo_user_id: emptyEmailOwner.id, role: 'owner' },
      { organization_id: existingOrg.id, kilo_user_id: member.id, role: 'member' },
    ]);
    try {
      await caller.addExistingOrgToOss({ ...existingOrgInput(existingOrg.id), sendEmail: true });
      expect(provisionedOrgMock).toHaveBeenCalledTimes(1);
      expect(provisionedOrgMock).toHaveBeenCalledWith(
        expect.objectContaining({ to: [owner.google_user_email], organizationId: existingOrg.id })
      );

      provisionedOrgMock.mockClear();
      await caller.addExistingOrgToOss({ ...existingOrgInput(anotherOrg.id), sendEmail: true });
      expect(provisionedOrgMock).not.toHaveBeenCalled();
    } finally {
      await cleanupOrganizations([existingOrg.id, anotherOrg.id]);
    }
  });

  it('prefetches existing users once across a CSV batch and preserves input order', async () => {
    const caller = await createStaffCaller(true);
    const existingOwner = await insertTestUser();
    const mixedCaseOwner = await insertTestUser({
      google_user_email: `MixedCase-${randomUUID()}@Example.com`,
    });
    const rows = [
      ossOrgRow(),
      ossOrgRow({ email: existingOwner.google_user_email }),
      ossOrgRow({ email: mixedCaseOwner.google_user_email.toLowerCase() }),
      ossOrgRow(),
      ossOrgRow(),
    ];
    const orgIds: string[] = [];
    const selectSpy = jest.spyOn(db, 'select');
    try {
      const results = await caller.processOssCsv(rows);

      expect(selectSpy.mock.calls.length).toBeLessThanOrEqual(2);
      expect(results.map(result => result.email)).toEqual(rows.map(row => row.email));
      expect(results.every(result => result.success && result.orgId)).toBe(true);
      orgIds.push(...results.flatMap(result => (result.orgId ? [result.orgId] : [])));
      expect(existingUserMock).toHaveBeenCalledTimes(2);
      expect(newUserMock).toHaveBeenCalledTimes(rows.length - 2);
    } finally {
      selectSpy.mockRestore();
      await cleanupOrganizations(orgIds);
    }
  });

  it('processes same-repository case variants sequentially so the first CSV row wins', async () => {
    const caller = await createStaffCaller(true);
    const firstRow = ossOrgRow();
    const repo = extractRepoNameFromUrl(firstRow.githubUrl)!;
    const secondRow = {
      ...firstRow,
      githubUrl: `https://github.com/example/${repo.toUpperCase()}`,
      email: `second-${firstRow.email}`,
    };
    const orgIds: string[] = [];
    try {
      const results = await caller.processOssCsv([firstRow, secondRow]);

      expect(results[0]).toMatchObject({
        email: firstRow.email,
        success: true,
        orgId: expect.any(String),
      });
      expect(results[1]).toMatchObject({
        email: secondRow.email,
        success: false,
        orgId: null,
        error: expect.stringContaining('already exists'),
      });
      if (!results[0].orgId) throw new Error(results[0].error);
      orgIds.push(results[0].orgId);
      const created = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, results[0].orgId));
      expect(created).toHaveLength(1);
      const grants = await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.organization_id, results[0].orgId));
      expect(grants).toHaveLength(1);
    } finally {
      await cleanupOrganizations(orgIds);
    }
  });

  it('finishes all CSV enrollment transactions before dispatching invite emails', async () => {
    const caller = await createStaffCaller(true);
    const rows = [ossOrgRow(), ossOrgRow(), ossOrgRow()];
    const repoNames = rows.map(row => extractRepoNameFromUrl(row.githubUrl)!);
    const committedOrgCounts: number[] = [];
    newUserMock.mockImplementation(async () => {
      const committed = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(inArray(organizations.name, repoNames));
      committedOrgCounts.push(committed.length);
      return { sent: true as const };
    });
    const orgIds: string[] = [];
    try {
      const results = await caller.processOssCsv(rows);

      expect(results.every(result => result.success && result.orgId)).toBe(true);
      orgIds.push(...results.flatMap(result => (result.orgId ? [result.orgId] : [])));
      expect(newUserMock).toHaveBeenCalledTimes(rows.length);
      expect(committedOrgCounts).toEqual(rows.map(() => rows.length));
    } finally {
      await cleanupOrganizations(orgIds);
    }
  });

  it('isolates a failed CSV invite email so other rows still enroll and dispatch', async () => {
    const caller = await createStaffCaller(true);
    const rows = [ossOrgRow(), ossOrgRow()];
    newUserMock
      .mockRejectedValueOnce(new Error('smtp unavailable'))
      .mockResolvedValue({ sent: true as const });
    const orgIds: string[] = [];
    try {
      const results = await caller.processOssCsv(rows);

      expect(results.every(result => result.success && result.orgId)).toBe(true);
      orgIds.push(...results.flatMap(result => (result.orgId ? [result.orgId] : [])));
      expect(newUserMock).toHaveBeenCalledTimes(rows.length);
      const stored = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(inArray(organizations.id, orgIds));
      expect(stored).toHaveLength(rows.length);
    } finally {
      await cleanupOrganizations(orgIds);
    }
  });

  it('searches organizations with whitespace, exact UUID, and substring queries safely', async () => {
    const caller = await createStaffCaller(true);
    const prefix = uniq('oss-org-search');
    const [candidate] = await db
      .insert(organizations)
      .values({ name: `${prefix}-candidate`, plan: 'enterprise', settings: {} })
      .returning({ id: organizations.id, name: organizations.name });
    const [deleted] = await db
      .insert(organizations)
      .values({
        name: `${prefix}-deleted`,
        plan: 'enterprise',
        settings: {},
        deleted_at: new Date().toISOString(),
      })
      .returning({ id: organizations.id });
    const [sponsored] = await db
      .insert(organizations)
      .values({
        name: `${prefix}-sponsored`,
        plan: 'enterprise',
        settings: { oss_sponsorship_tier: 2 },
      })
      .returning({ id: organizations.id });
    const orgIds = [candidate.id, deleted.id, sponsored.id];
    try {
      const selectSpy = jest.spyOn(db, 'select');
      let whitespaceResults: Awaited<ReturnType<typeof caller.searchOrganizations>>;
      let selectCalls = 0;
      try {
        whitespaceResults = await caller.searchOrganizations({ query: '   ' });
        selectCalls = selectSpy.mock.calls.length;
      } finally {
        selectSpy.mockRestore();
      }
      expect(whitespaceResults).toEqual([]);
      expect(selectCalls).toBe(0);

      const byId = await caller.searchOrganizations({ query: candidate.id });
      expect(byId).toContainEqual(expect.objectContaining({ id: candidate.id }));

      const deletedById = await caller.searchOrganizations({ query: deleted.id });
      expect(deletedById).toEqual([]);

      const sponsoredById = await caller.searchOrganizations({ query: sponsored.id });
      expect(sponsoredById).toEqual([]);

      const byName = await caller.searchOrganizations({ query: `${prefix}-candidate` });
      expect(byName).toContainEqual(expect.objectContaining({ id: candidate.id }));
      expect(byName.some(org => org.id === deleted.id || org.id === sponsored.id)).toBe(false);
    } finally {
      await cleanupOrganizations(orgIds);
    }
  });

  it.each([
    'javascript:alert(1)',
    'ftp://github.com/example/repo',
    'http://github.com/example/repo',
    'data:text/html,<script>alert(1)</script>',
    'https://evil.example/example/repo',
  ])(
    'rejects non-HTTPS or non-GitHub URL %s in processOssCsv and extractRepoNameFromUrl',
    async badUrl => {
      const caller = await createStaffCaller(true);

      expect(extractRepoNameFromUrl(badUrl)).toBeNull();
      await expect(caller.processOssCsv([ossOrgRow({ githubUrl: badUrl })])).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
    }
  );
});
