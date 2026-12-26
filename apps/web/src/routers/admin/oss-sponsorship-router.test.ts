import { randomUUID } from 'node:crypto';
import { createSessionCallerForUser } from '@/routers/test-utils';
import {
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
import { recordAdminActions } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import type * as AdminActionAuditModule from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  sendOssInviteExistingUserEmail,
  sendOssInviteNewUserEmail,
} from '@kilocode/web-shared/lib/email';
import { eq, inArray } from 'drizzle-orm';
import { extractRepoNameFromUrl } from '@/routers/admin/oss-sponsorship-router';

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/email'),
  sendOssInviteNewUserEmail: jest.fn(),
  sendOssInviteExistingUserEmail: jest.fn(),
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

jest.mock('@kilocode/web-shared/lib/admin/admin-action-audit', () => {
  const actual = jest.requireActual('@kilocode/web-shared/lib/admin/admin-action-audit');
  return {
    ...actual,
    recordAdminActions: jest.fn((...args: Parameters<typeof actual.recordAdminActions>) =>
      actual.recordAdminActions(...args)
    ),
  };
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

const actualGrantEntityCreditForCategory = jest.requireActual<typeof PromotionalCreditsModule>(
  '@kilocode/web-shared/lib/promotionalCredits'
).grantEntityCreditForCategory;

const existingUserMock = jest.mocked(sendOssInviteExistingUserEmail);
const newUserMock = jest.mocked(sendOssInviteNewUserEmail);
const grantMock = jest.mocked(grantEntityCreditForCategory);
const recordAdminActionsMock = jest.mocked(recordAdminActions);
const actualRecordAdminActions = jest.requireActual<typeof AdminActionAuditModule>(
  '@kilocode/web-shared/lib/admin/admin-action-audit'
).recordAdminActions;

beforeEach(() => {
  existingUserMock.mockReset();
  newUserMock.mockReset();
  grantMock.mockReset();
  grantMock.mockImplementation(actualGrantEntityCreditForCategory);
  recordAdminActionsMock.mockReset();
  recordAdminActionsMock.mockImplementation(actualRecordAdminActions);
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
    newUserMock.mockRejectedValueOnce(new Error('smtp unavailable'));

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
    } finally {
      if (orgId) await cleanupOrganizations([orgId]);
    }
  });

  it('batches CSV user and repository lookups and records one audit entry per successful enrollment', async () => {
    const caller = await createStaffCaller(true);
    const existingOwner = await insertTestUser();
    const rows = [
      ossOrgRow(),
      ossOrgRow({ email: existingOwner.google_user_email }),
      ossOrgRow(),
      ossOrgRow(),
      ossOrgRow(),
    ];
    const createdOrgIds: string[] = [];
    const selectSpy = jest.spyOn(db, 'select');

    try {
      const results = await caller.processOssCsv(rows);

      createdOrgIds.push(
        ...results.map(result => result.orgId).filter((orgId): orgId is string => orgId !== null)
      );
      expect(results.map(result => result.email)).toEqual(rows.map(row => row.email));
      expect(results.every(result => result.success)).toBe(true);
      expect(selectSpy.mock.calls.length).toBeLessThanOrEqual(2);
      expect(recordAdminActionsMock).toHaveBeenCalledTimes(1);
      expect(recordAdminActionsMock.mock.calls[0]?.[1]).toHaveLength(rows.length);
    } finally {
      selectSpy.mockRestore();
      await cleanupOrganizations(createdOrgIds);
    }
  });

  it('skips writer transactions for repositories already enrolled in OSS', async () => {
    const caller = await createStaffCaller(true);
    const rows = [ossOrgRow(), ossOrgRow(), ossOrgRow()];
    const orgIds: string[] = [];
    for (const row of rows) {
      const [org] = await db
        .insert(organizations)
        .values({
          name: extractRepoNameFromUrl(row.githubUrl)!,
          plan: 'enterprise',
          settings: { oss_sponsorship_tier: 2 },
        })
        .returning({ id: organizations.id });
      orgIds.push(org.id);
    }
    const selectSpy = jest.spyOn(db, 'select');
    const transactionSpy = jest.spyOn(db, 'transaction');

    try {
      const results = await caller.processOssCsv(rows);

      expect(results).toMatchObject(
        rows.map(row => ({
          email: row.email,
          orgId: null,
          success: false,
          error: expect.stringContaining('already exists in OSS program'),
        }))
      );
      expect(selectSpy.mock.calls.length).toBeLessThanOrEqual(2);
      expect(transactionSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
      transactionSpy.mockRestore();
      await cleanupOrganizations(orgIds);
    }
  });

  it('reports duplicate repositories within one CSV in input order while enrolling only the first', async () => {
    const caller = await createStaffCaller(true);
    const first = ossOrgRow();
    const repo = extractRepoNameFromUrl(first.githubUrl)!;
    const duplicate = {
      ...ossOrgRow(),
      githubUrl: `https://github.com/example/${repo.toUpperCase()}`,
    };
    const createdOrgIds: string[] = [];

    try {
      const results = await caller.processOssCsv([first, duplicate]);
      createdOrgIds.push(
        ...results.map(result => result.orgId).filter((orgId): orgId is string => orgId !== null)
      );

      expect(results).toMatchObject([
        { email: first.email, success: true },
        {
          email: duplicate.email,
          orgId: null,
          success: false,
          error: expect.stringContaining('already exists in OSS program'),
        },
      ]);
    } finally {
      await cleanupOrganizations(createdOrgIds);
    }
  });

  it('awaits every invite email only after all batch enrollments commit and isolates send failures', async () => {
    const caller = await createStaffCaller(true);
    const rows = [ossOrgRow(), ossOrgRow(), ossOrgRow()];
    const names = rows.map(row => extractRepoNameFromUrl(row.githubUrl)!);
    let sawIncompleteBatch = false;
    let sendAttempts = 0;
    newUserMock.mockImplementation(async () => {
      sendAttempts += 1;
      const committed = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(inArray(organizations.name, names));
      if (committed.length !== rows.length) {
        sawIncompleteBatch = true;
      }
      if (sendAttempts === 1) {
        throw new Error('transient smtp failure');
      }
      return { sent: true as const };
    });
    const createdOrgIds: string[] = [];

    try {
      const results = await caller.processOssCsv(rows);
      createdOrgIds.push(
        ...results.map(result => result.orgId).filter((orgId): orgId is string => orgId !== null)
      );

      expect(results.every(result => result.success)).toBe(true);
      expect(newUserMock).toHaveBeenCalledTimes(rows.length);
      expect(sawIncompleteBatch).toBe(false);
    } finally {
      await cleanupOrganizations(createdOrgIds);
    }
  });

  it('sends the existing-user invite email after the enrollment transaction commits', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const row = ossOrgRow({ email: owner.google_user_email });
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
      try {
        const page = await caller.listOssSponsorships({ limit: 200 });
        results = page.items;
        total = page.total;
      } finally {
        selectSpy.mockRestore();
      }
      expect(selectSpy.mock.calls.length).toBeLessThanOrEqual(9);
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

  it('searches non-OSS organizations by trimmed substring without requiring a UUID', async () => {
    const caller = await createStaffCaller(true);
    const prefix = uniq('oss-search');
    const [organization] = await db
      .insert(organizations)
      .values({ name: `${prefix}-alpha` })
      .returning({ id: organizations.id });

    try {
      const results = await caller.searchOrganizations({ query: `  ${prefix}  ` });
      expect(results).toEqual([
        expect.objectContaining({ id: organization.id, name: `${prefix}-alpha` }),
      ]);
    } finally {
      await cleanupOrganizations([organization.id]);
    }
  });

  it('returns no organizations for whitespace-only search', async () => {
    const caller = await createStaffCaller(true);

    await expect(caller.searchOrganizations({ query: '   ' })).resolves.toEqual([]);
  });

  it('searches an exact organization UUID without matching names that contain it', async () => {
    const caller = await createStaffCaller(true);
    const targetId = randomUUID();
    const namePrefix = uniq('oss-search-uuid');
    const [target, nameMatch] = await db
      .insert(organizations)
      .values([
        { id: targetId, name: `${namePrefix}-target` },
        { name: `${namePrefix}-${targetId}` },
      ])
      .returning({ id: organizations.id, name: organizations.name });

    try {
      const results = await caller.searchOrganizations({ query: targetId });
      expect(results).toEqual([expect.objectContaining({ id: target.id, name: target.name })]);
      expect(results.some(result => result.id === nameMatch.id)).toBe(false);
    } finally {
      await cleanupOrganizations([target.id, nameMatch.id]);
    }
  });

  it('treats ILIKE wildcards literally in organization search', async () => {
    const caller = await createStaffCaller(true);
    const prefix = uniq('oss-search-wildcard');
    const [literal, plain] = await db
      .insert(organizations)
      .values([{ name: `${prefix}-%_` }, { name: `${prefix}-ab` }])
      .returning({ id: organizations.id });

    try {
      const results = await caller.searchOrganizations({ query: `${prefix}-%_` });
      expect(results.map(result => result.id)).toEqual([literal.id]);
      expect(results.some(result => result.id === plain.id)).toBe(false);
    } finally {
      await cleanupOrganizations([literal.id, plain.id]);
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
      try {
        emptyPage = await caller.listOssSponsorships({ limit: 2, offset: 10, search: prefix });
      } finally {
        selectSpy.mockRestore();
      }
      expect(selectSpy.mock.calls.length).toBeLessThanOrEqual(2);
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
