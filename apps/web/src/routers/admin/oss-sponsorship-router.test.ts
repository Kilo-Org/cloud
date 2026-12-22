import { randomUUID } from 'node:crypto';
import { createSessionCallerForUser } from '@/routers/test-utils';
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
import {
  sendOssInviteExistingUserEmail,
  sendOssInviteNewUserEmail,
} from '@kilocode/web-shared/lib/email';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { completedOrganizationCodeReviewPredicate } from '@/lib/oss-sponsorship/completed-review-predicate';

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/email'),
  sendOssInviteNewUserEmail: jest.fn(),
  sendOssInviteExistingUserEmail: jest.fn(),
}));

const mockSendOssInviteNewUserEmail = jest.mocked(sendOssInviteNewUserEmail);
const mockSendOssInviteExistingUserEmail = jest.mocked(sendOssInviteExistingUserEmail);

const repoName = `oss-${randomUUID()}`;
const csvRow = {
  githubUrl: `https://github.com/example/${repoName}`,
  email: `${repoName}@example.com`,
  creditsDollars: 100,
  tier: 2 as const,
};

async function createStaffAdmin(canManageCredits: boolean) {
  const staff = await insertTestUser({ is_admin: true, can_manage_credits: canManageCredits });
  const caller = (await createSessionCallerForUser(staff.id)).admin.ossSponsorship;
  return { staff, caller };
}

async function createStaffCaller(canManageCredits: boolean) {
  return (await createStaffAdmin(canManageCredits)).caller;
}

function existingOrgInput(organizationId: string) {
  return { organizationId, tier: 2 as const, monthlyTopUpDollars: 100, addInitialGrant: true };
}

async function deleteOssTestOrgs(orgIds: string[]) {
  if (orgIds.length === 0) return;
  await db
    .delete(admin_action_audit_logs)
    .where(inArray(admin_action_audit_logs.target_id, orgIds));
  await db.delete(credit_transactions).where(inArray(credit_transactions.organization_id, orgIds));
  await db
    .delete(cloud_agent_code_reviews)
    .where(inArray(cloud_agent_code_reviews.owned_by_organization_id, orgIds));
  await db.delete(agent_configs).where(inArray(agent_configs.owned_by_organization_id, orgIds));
  await db
    .delete(platform_integrations)
    .where(inArray(platform_integrations.owned_by_organization_id, orgIds));
  await db.delete(kiloclaw_instances).where(inArray(kiloclaw_instances.organization_id, orgIds));
  await db
    .delete(organization_invitations)
    .where(inArray(organization_invitations.organization_id, orgIds));
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.organization_id, orgIds));
  await db.delete(organizations).where(inArray(organizations.id, orgIds));
}

describe('OSS sponsorship router', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSendOssInviteNewUserEmail.mockReset().mockResolvedValue({ sent: true });
    mockSendOssInviteExistingUserEmail.mockReset().mockResolvedValue({ sent: true });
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

  it('enrolls and grants credits through both mutations for a credit manager', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const existingOrg = await createTestOrganization('Existing OSS candidate', owner.id, 0);

    try {
      const [imported] = await caller.processOssCsv([csvRow]);
      expect(imported).toMatchObject({ success: true, orgId: expect.any(String) });
      if (!imported?.orgId) throw new Error(imported.error);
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
      await deleteOssTestOrgs(organizationIds);
    }
  });

  it('lists OSS sponsorships with batched narrow queries and preserves status fields', async () => {
    const { staff, caller } = await createStaffAdmin(true);
    const invitedOwner = await insertTestUser();
    const memberOwner = await insertTestUser();
    const namePrefix = `oss-list-${randomUUID()}`;
    const resetAt = '2026-01-02T03:04:05.000Z';
    const completedAt = '2026-02-03T04:05:06.000Z';
    const missingInviteEmail = `${namePrefix}-missing@example.com`;
    const orgIds: string[] = [];

    try {
      const [invitedOrg, memberOrg, unclaimedOrg] = await db
        .insert(organizations)
        .values([
          {
            name: `${namePrefix}-invited`,
            plan: 'enterprise',
            total_microdollars_acquired: 50_000_000,
            microdollars_used: 8_000_000,
            settings: {
              oss_sponsorship_tier: 2,
              oss_monthly_credit_amount_microdollars: 100_000_000,
              oss_credits_last_reset_at: resetAt,
              oss_github_url: 'https://github.com/example/oss-repo',
            },
          },
          {
            name: `${namePrefix}-member`,
            plan: 'enterprise',
            total_microdollars_acquired: 12_000_000,
            microdollars_used: 0,
            settings: {
              oss_sponsorship_tier: 1,
              oss_monthly_credit_amount_microdollars: 25_000_000,
            },
          },
          {
            name: `${namePrefix}-invite-only`,
            plan: 'enterprise',
            settings: { oss_sponsorship_tier: 3 },
          },
        ])
        .returning();
      if (!invitedOrg || !memberOrg || !unclaimedOrg) throw new Error('Expected organizations');
      orgIds.push(invitedOrg.id, memberOrg.id, unclaimedOrg.id);

      await db.insert(organization_invitations).values([
        {
          organization_id: invitedOrg.id,
          email: invitedOwner.google_user_email,
          role: 'owner',
          invited_by: staff.id,
          token: randomUUID(),
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
        {
          organization_id: unclaimedOrg.id,
          email: missingInviteEmail,
          role: 'owner',
          invited_by: staff.id,
          token: randomUUID(),
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
      ]);
      await db.insert(organization_memberships).values({
        organization_id: memberOrg.id,
        kilo_user_id: memberOwner.id,
        role: 'owner',
        invited_by: staff.id,
      });
      await db.insert(platform_integrations).values({
        owned_by_organization_id: invitedOrg.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `inst-${randomUUID()}`,
        github_connection_role: 'workflow',
        integration_status: 'active',
      });
      await db.insert(agent_configs).values({
        owned_by_organization_id: invitedOrg.id,
        agent_type: 'code_review',
        platform: 'github',
        is_enabled: true,
        created_by: staff.id,
      });
      const insertedReviewRows = await db
        .insert(cloud_agent_code_reviews)
        .values([
          {
            owned_by_organization_id: invitedOrg.id,
            repo_full_name: 'example/oss-repo',
            pr_number: 1,
            pr_url: 'https://github.com/example/oss-repo/pull/1',
            pr_title: 'OSS review with missing completion time',
            pr_author: 'author',
            base_ref: 'main',
            head_ref: 'feature',
            head_sha: 'a'.repeat(40),
            status: 'completed',
            completed_at: null,
          },
          {
            owned_by_organization_id: invitedOrg.id,
            repo_full_name: 'example/oss-repo',
            pr_number: 2,
            pr_url: 'https://github.com/example/oss-repo/pull/2',
            pr_title: 'OSS review',
            pr_author: 'author',
            base_ref: 'main',
            head_ref: 'feature',
            head_sha: 'b'.repeat(40),
            status: 'completed',
            completed_at: completedAt,
          },
        ])
        .returning({ completed_at: cloud_agent_code_reviews.completed_at });
      const completedReview = insertedReviewRows.find(row => row.completed_at !== null);
      await db.insert(kiloclaw_instances).values({
        user_id: invitedOwner.id,
        sandbox_id: `sandbox-${randomUUID()}`,
      });

      const selectSpy = jest.spyOn(db, 'select');
      const selectDistinctSpy = jest.spyOn(db, 'selectDistinct');
      const selectDistinctOnSpy = jest.spyOn(db, 'selectDistinctOn');
      let result: Awaited<ReturnType<typeof caller.listOssSponsorships>>;
      let queryCount = 0;
      let selectsWithoutFields = 0;
      try {
        result = await caller.listOssSponsorships();
        queryCount =
          selectSpy.mock.calls.length +
          selectDistinctSpy.mock.calls.length +
          selectDistinctOnSpy.mock.calls.length;
        selectsWithoutFields = selectSpy.mock.calls.filter(call => !call[0]).length;
      } finally {
        selectSpy.mockRestore();
        selectDistinctSpy.mockRestore();
        selectDistinctOnSpy.mockRestore();
      }

      // One bounded query per relation, independent of the number of OSS organizations.
      expect(queryCount).toBeLessThanOrEqual(9);
      expect(selectsWithoutFields).toBe(0);

      expect(result.find(org => org.organizationId === invitedOrg.id)).toMatchObject({
        email: invitedOwner.google_user_email,
        hasKiloAccount: true,
        kiloUserId: invitedOwner.id,
        organizationId: invitedOrg.id,
        organizationName: invitedOrg.name,
        githubUrl: 'https://github.com/example/oss-repo',
        tier: 2,
        monthlyCreditsUsd: 100,
        lastResetAt: resetAt,
        currentBalanceUsd: 42,
        hasGitHubIntegration: true,
        hasCodeReviewsEnabled: true,
        isOnboardingComplete: true,
        hasCompletedCodeReview: true,
        lastCodeReviewDate: completedReview?.completed_at ?? null,
        hasKiloClawInstance: true,
      });
      expect(result.find(org => org.organizationId === memberOrg.id)).toMatchObject({
        email: memberOwner.google_user_email,
        hasKiloAccount: true,
        kiloUserId: memberOwner.id,
        organizationId: memberOrg.id,
        organizationName: memberOrg.name,
        githubUrl: null,
        tier: 1,
        monthlyCreditsUsd: 25,
        lastResetAt: null,
        currentBalanceUsd: 12,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        lastCodeReviewDate: null,
        hasKiloClawInstance: false,
      });
      expect(result.find(org => org.organizationId === unclaimedOrg.id)).toMatchObject({
        email: missingInviteEmail,
        hasKiloAccount: false,
        kiloUserId: null,
        organizationId: unclaimedOrg.id,
        organizationName: unclaimedOrg.name,
        githubUrl: null,
        tier: 3,
        monthlyCreditsUsd: null,
        lastResetAt: null,
        currentBalanceUsd: 0,
        hasGitHubIntegration: false,
        hasCodeReviewsEnabled: false,
        isOnboardingComplete: false,
        hasCompletedCodeReview: false,
        lastCodeReviewDate: null,
        hasKiloClawInstance: false,
      });
    } finally {
      await db.delete(kiloclaw_instances).where(eq(kiloclaw_instances.user_id, invitedOwner.id));
      await deleteOssTestOrgs(orgIds);
    }
  });

  it.each([false, true])(
    'sends invite emails after the writer transaction commits (existing user: %s)',
    async existingUserExists => {
      const caller = await createStaffCaller(true);
      const existingUser = existingUserExists ? await insertTestUser() : null;
      const name = `oss-commit-${randomUUID()}`;
      const email = existingUser?.google_user_email ?? `${name}@example.com`;
      const sendMock = existingUserExists
        ? mockSendOssInviteExistingUserEmail
        : mockSendOssInviteNewUserEmail;
      const originalTransaction = db.transaction.bind(db);
      let inTransaction = false;
      let sentInsideTransaction: boolean | undefined;
      (sendMock as jest.Mock).mockImplementationOnce(async () => {
        sentInsideTransaction = inTransaction;
        return { sent: true };
      });
      const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async run => {
        inTransaction = true;
        try {
          return await originalTransaction(run);
        } finally {
          inTransaction = false;
        }
      });
      let orgId: string | null = null;
      try {
        const [result] = await caller.processOssCsv([
          {
            githubUrl: `https://github.com/example/${name}`,
            email,
            creditsDollars: 100,
            tier: 2,
          },
        ]);
        expect(result).toMatchObject({ email, success: true, orgId: expect.any(String) });
        orgId = result?.orgId ?? null;
        expect(sentInsideTransaction).toBe(false);
        expect(sendMock).toHaveBeenCalledTimes(1);
        expect(sendMock).toHaveBeenCalledWith(
          expect.objectContaining({ to: email, organizationName: name, organizationId: orgId })
        );
      } finally {
        transactionSpy.mockRestore();
        const createdOrgs = await db
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.name, name));
        await deleteOssTestOrgs(createdOrgs.map(org => org.id));
      }
    }
  );

  it('sends no invite email when the writer transaction rolls back', async () => {
    const caller = await createStaffCaller(true);
    const name = `oss-rollback-${randomUUID()}`;
    const email = `${name}@example.com`;
    const originalTransaction = db.transaction.bind(db);
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementationOnce(async run => {
      return originalTransaction(async tx => {
        await run(tx);
        throw new Error('forced rollback');
      });
    });
    try {
      const [result] = await caller.processOssCsv([
        {
          githubUrl: `https://github.com/example/${name}`,
          email,
          creditsDollars: 100,
          tier: 2,
        },
      ]);
      expect(result).toMatchObject({
        email,
        orgId: null,
        success: false,
        error: 'forced rollback',
      });
      expect(mockSendOssInviteNewUserEmail).not.toHaveBeenCalled();
      expect(mockSendOssInviteExistingUserEmail).not.toHaveBeenCalled();
      const rows = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.name, name));
      expect(rows).toEqual([]);
    } finally {
      transactionSpy.mockRestore();
      const createdOrgs = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.name, name));
      await deleteOssTestOrgs(createdOrgs.map(org => org.id));
    }
  });

  it('aligns the latest completed review query with the partial index predicate', () => {
    const dialect = new PgDialect();
    const orgIds = [randomUUID()];
    const query = dialect.sqlToQuery(completedOrganizationCodeReviewPredicate(orgIds));

    expect(query.sql).toContain(
      '"cloud_agent_code_reviews"."owned_by_organization_id" is not null'
    );
    expect(query.sql).toContain(`"cloud_agent_code_reviews"."status" = 'completed'`);
    expect(query.params).toEqual(orgIds);
  });

  it.each([false, true])(
    'treats an unsent invite email result as a post-commit failure (existing user: %s)',
    async existingUserExists => {
      const { staff, caller } = await createStaffAdmin(true);
      const existingUser = existingUserExists ? await insertTestUser() : null;
      const name = `oss-email-unsent-${randomUUID()}`;
      const email = existingUser?.google_user_email ?? `${name}@example.com`;
      const sendMock = existingUserExists
        ? mockSendOssInviteExistingUserEmail
        : mockSendOssInviteNewUserEmail;
      sendMock.mockResolvedValueOnce({ sent: false, reason: 'provider_not_configured' });
      let orgId: string | null = null;
      try {
        const [result] = await caller.processOssCsv([
          {
            githubUrl: `https://github.com/example/${name}`,
            email,
            creditsDollars: 100,
            tier: 2,
          },
        ]);
        expect(result).toMatchObject({
          email,
          orgId: expect.any(String),
          success: false,
          error: expect.stringContaining('provider_not_configured'),
        });
        orgId = result?.orgId ?? null;
        if (!orgId) throw new Error('Expected committed organization id');
        expect(sendMock).toHaveBeenCalledTimes(1);

        const [storedOrg] = await db
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, orgId));
        expect(storedOrg?.id).toBe(orgId);

        const audits = await db
          .select({
            actor_id: admin_action_audit_logs.actor_id,
            target_type: admin_action_audit_logs.target_type,
            target_id: admin_action_audit_logs.target_id,
            message: admin_action_audit_logs.message,
            metadata: admin_action_audit_logs.metadata,
          })
          .from(admin_action_audit_logs)
          .where(eq(admin_action_audit_logs.target_id, orgId));
        expect(audits).toContainEqual(
          expect.objectContaining({
            actor_id: staff.id,
            target_type: 'organization',
            target_id: orgId,
            message: expect.stringContaining('invite email failed'),
            metadata: expect.objectContaining({
              inviteEmailError: expect.stringContaining('provider_not_configured'),
            }),
          })
        );
      } finally {
        const createdOrgs = await db
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.name, name));
        await deleteOssTestOrgs(createdOrgs.map(org => org.id));
      }
    }
  );

  it('keeps the committed org and audits it when post-commit email throws', async () => {
    const { staff, caller } = await createStaffAdmin(true);
    const name = `oss-email-fail-${randomUUID()}`;
    const email = `${name}@example.com`;
    mockSendOssInviteNewUserEmail.mockRejectedValueOnce(new Error('mailgun unavailable'));
    let orgId: string | null = null;
    try {
      const [result] = await caller.processOssCsv([
        {
          githubUrl: `https://github.com/example/${name}`,
          email,
          creditsDollars: 100,
          tier: 2,
        },
      ]);
      expect(result).toMatchObject({
        email,
        orgId: expect.any(String),
        success: false,
        error: expect.stringContaining('mailgun unavailable'),
      });
      orgId = result?.orgId ?? null;
      if (!orgId) throw new Error('Expected committed organization id');

      const [storedOrg] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, orgId));
      expect(storedOrg?.id).toBe(orgId);

      const audits = await db
        .select({
          actor_id: admin_action_audit_logs.actor_id,
          target_type: admin_action_audit_logs.target_type,
          target_id: admin_action_audit_logs.target_id,
          message: admin_action_audit_logs.message,
          metadata: admin_action_audit_logs.metadata,
        })
        .from(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.target_id, orgId));
      expect(audits).toContainEqual(
        expect.objectContaining({
          actor_id: staff.id,
          target_type: 'organization',
          target_id: orgId,
          message: expect.stringContaining('invite email failed'),
          metadata: expect.objectContaining({
            inviteEmailError: expect.stringContaining('mailgun unavailable'),
          }),
        })
      );
    } finally {
      const createdOrgs = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.name, name));
      await deleteOssTestOrgs(createdOrgs.map(org => org.id));
    }
  });
});
