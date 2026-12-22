import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import {
  organizations,
  organization_invitations,
  organization_memberships,
  kilocode_users,
  cloud_agent_code_reviews,
  kiloclaw_instances,
  platform_integrations,
  agent_configs,
} from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import * as z from 'zod';
import { eq, isNull, and, or, ilike, asc, inArray } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import {
  sendOssInviteNewUserEmail,
  sendOssInviteExistingUserEmail,
  sendOssExistingOrgProvisionedEmail,
} from '@kilocode/web-shared/lib/email';
import {
  getAcceptInviteUrl,
  hashOrganizationInviteToken,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { grantEntityCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import {
  organizationActionTarget,
  recordAdminAction,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { TRPCError } from '@trpc/server';
import { platformIntegrationHealthSql } from '@/lib/integrations/core/health';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { creditManagerProcedure } from '@/lib/trpc/admin-procedures';
import { MAX_OSS_MONTHLY_CREDITS_DOLLARS } from '@/lib/oss-sponsorship/constants';
import { completedOrganizationCodeReviewPredicate } from '@/lib/oss-sponsorship/completed-review-predicate';

const OssCsvRowSchema = z.object({
  githubUrl: z.string().url(),
  email: z.string().email(),
  creditsDollars: z.number().nonnegative().max(MAX_OSS_MONTHLY_CREDITS_DOLLARS),
  tier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
});

function escapeIlikePattern(str: string): string {
  return str.replace(/[%_\\]/g, match => `\\${match}`);
}

function extractRepoNameFromUrl(githubUrl: string): string | null {
  try {
    const parsed = new URL(githubUrl);
    if (parsed.hostname !== 'github.com' && parsed.hostname !== 'www.github.com') {
      return null;
    }
    const pathParts = parsed.pathname.split('/').filter(Boolean);
    if (pathParts.length < 2) {
      return null;
    }
    const repoName = pathParts[1].replace(/\.git$/, '');
    return repoName || null;
  } catch {
    return null;
  }
}

const ProcessOssCsvInputSchema = z.array(OssCsvRowSchema);

type ProcessOssCsvResult = {
  email: string;
  orgId: string | null;
  success: boolean;
  error?: string;
};

async function processOssRow(
  adminUser: User,
  row: z.infer<typeof OssCsvRowSchema>
): Promise<ProcessOssCsvResult> {
  const { githubUrl, email, creditsDollars, tier } = row;
  const normalizedEmail = email.toLowerCase();

  try {
    const orgName = extractRepoNameFromUrl(githubUrl);
    if (!orgName) {
      return {
        email,
        orgId: null,
        success: false,
        error: 'Invalid GitHub URL - could not extract repository name',
      };
    }

    const [existingOssOrg] = await db
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(
        and(
          eq(organizations.name, orgName),
          sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`,
          isNull(organizations.deleted_at)
        )
      )
      .limit(1);

    if (existingOssOrg) {
      return {
        email,
        orgId: null,
        success: false,
        error: `Organization "${orgName}" already exists in OSS program`,
      };
    }

    const [existingUser] = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.google_user_email, normalizedEmail))
      .limit(1);

    const now = new Date();
    const oneYearFromNow = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
    const creditsMicrodollars = creditsDollars > 0 ? creditsDollars * 1_000_000 : null;
    const inviteToken = randomUUID();

    const result = await withWebAuthorityWriter(async (tx: DrizzleTransaction) => {
      const [organization] = await tx
        .insert(organizations)
        .values({
          name: orgName,
          plan: 'enterprise',
          require_seats: false,
          free_trial_end_at: oneYearFromNow.toISOString(),
          settings: {
            enable_usage_limits: false,
            code_indexing_enabled: true,
            suppress_trial_messaging: true,
            oss_sponsorship_tier: tier,
            oss_monthly_credit_amount_microdollars: creditsMicrodollars,
            oss_credits_last_reset_at: creditsMicrodollars ? now.toISOString() : null,
            oss_github_url: githubUrl,
          },
        })
        .returning();

      if (!organization) {
        throw new Error('Failed to create organization');
      }

      if (existingUser) {
        await tx.insert(organization_memberships).values({
          organization_id: organization.id,
          kilo_user_id: existingUser.id,
          role: 'owner',
          invited_by: adminUser.id,
        });
      } else {
        const inviteExpiry = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

        await tx.insert(organization_invitations).values({
          organization_id: organization.id,
          email: normalizedEmail,
          role: 'owner',
          invited_by: adminUser.id,
          token: inviteToken,
          token_hash: hashOrganizationInviteToken(inviteToken),
          expires_at: inviteExpiry.toISOString(),
        });
      }

      if (creditsDollars > 0) {
        const creditResult = await grantEntityCreditForCategory(
          { user: adminUser, organization: organization },
          {
            credit_category: 'oss-sponsorship',
            counts_as_selfservice: false,
            amount_usd: creditsDollars,
            description: `OSS Sponsorship Tier ${tier} initial credits`,
            dbOrTx: tx,
          }
        );

        if (!creditResult.success) {
          throw new Error(`Failed to grant credits: ${creditResult.message}`);
        }
      }

      return organization;
    });

    try {
      const sendResult = existingUser
        ? await sendOssInviteExistingUserEmail({
            to: normalizedEmail,
            organizationName: orgName,
            organizationId: result.id,
            tier,
            monthlyCreditsUsd: creditsDollars,
          })
        : await sendOssInviteNewUserEmail({
            to: normalizedEmail,
            organizationName: orgName,
            organizationId: result.id,
            acceptInviteUrl: getAcceptInviteUrl(inviteToken),
            tier,
            monthlyCreditsUsd: creditsDollars,
          });

      if (!sendResult.sent) {
        return {
          email,
          orgId: result.id,
          success: false,
          error: `Organization was created, but sending the invite email failed: ${sendResult.reason}`,
        };
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      return {
        email,
        orgId: result.id,
        success: false,
        error: `Organization was created, but sending the invite email failed: ${errorMessage}`,
      };
    }

    return { email, orgId: result.id, success: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return { email, orgId: null, success: false, error: errorMessage };
  }
}

export const ossSponsorshipRouter = createTRPCRouter({
  processOssCsv: creditManagerProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['oss_sponsorship.enroll'] } })
    .input(ProcessOssCsvInputSchema)
    .mutation(async ({ input, ctx }): Promise<ProcessOssCsvResult[]> => {
      const results: ProcessOssCsvResult[] = [];

      for (const row of input) {
        const result = await processOssRow(ctx.user, row);
        results.push(result);
        if (result.orgId) {
          const emailFailed = !result.success;
          const createdMessage = `Created OSS sponsorship organization (tier ${row.tier})`;
          await recordAdminAction(ctx, {
            action: 'oss_sponsorship.enroll',
            target: organizationActionTarget(result.orgId),
            message: emailFailed
              ? `${createdMessage}, but the invite email failed`
              : createdMessage,
            metadata: {
              source: 'csv',
              githubUrl: row.githubUrl,
              tier: row.tier,
              initialCreditsUsd: row.creditsDollars,
              ...(emailFailed ? { inviteEmailError: result.error ?? 'Unknown error' } : {}),
            },
          });
        }
      }

      if (!results.some(result => result.orgId)) {
        await recordAdminAction(ctx, {
          action: 'oss_sponsorship.enroll',
          target: null,
          message: 'Enrolled no OSS sponsorship organizations from CSV',
          metadata: { source: 'csv', rowCount: input.length },
        });
      }

      return results;
    }),

  listOssSponsorships: adminProcedure.query(async () => {
    const ossOrgs = await db
      .select({
        id: organizations.id,
        name: organizations.name,
        settings: organizations.settings,
        total_microdollars_acquired: organizations.total_microdollars_acquired,
        microdollars_used: organizations.microdollars_used,
        created_at: organizations.created_at,
      })
      .from(organizations)
      .where(
        and(
          sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`,
          isNull(organizations.deleted_at)
        )
      );

    if (ossOrgs.length === 0) {
      return [];
    }

    const orgIds = ossOrgs.map(org => org.id);

    const ownerInvitationRows = await db
      .select({
        organization_id: organization_invitations.organization_id,
        email: organization_invitations.email,
      })
      .from(organization_invitations)
      .where(
        and(
          inArray(organization_invitations.organization_id, orgIds),
          eq(organization_invitations.role, 'owner')
        )
      )
      .orderBy(asc(organization_invitations.created_at), asc(organization_invitations.id));

    const ownerInvitationByOrg = new Map<string, (typeof ownerInvitationRows)[number]>();
    for (const invitation of ownerInvitationRows) {
      if (!ownerInvitationByOrg.has(invitation.organization_id)) {
        ownerInvitationByOrg.set(invitation.organization_id, invitation);
      }
    }

    const ownerMembershipRows = await db
      .select({
        organization_id: organization_memberships.organization_id,
        kilo_user_id: organization_memberships.kilo_user_id,
      })
      .from(organization_memberships)
      .where(
        and(
          inArray(organization_memberships.organization_id, orgIds),
          eq(organization_memberships.role, 'owner')
        )
      )
      .orderBy(asc(organization_memberships.created_at), asc(organization_memberships.id));

    const ownerMembershipByOrg = new Map<string, (typeof ownerMembershipRows)[number]>();
    for (const membership of ownerMembershipRows) {
      if (!ownerMembershipByOrg.has(membership.organization_id)) {
        ownerMembershipByOrg.set(membership.organization_id, membership);
      }
    }

    const invitationEmails = [
      ...new Set([...ownerInvitationByOrg.values()].map(invitation => invitation.email)),
    ];
    const invitationUserRows =
      invitationEmails.length > 0
        ? await db
            .select({ id: kilocode_users.id, email: kilocode_users.google_user_email })
            .from(kilocode_users)
            .where(inArray(kilocode_users.google_user_email, invitationEmails))
        : [];

    const userByEmail = new Map(invitationUserRows.map(user => [user.email, user] as const));

    const membershipUserIds = [
      ...new Set(
        [...ownerMembershipByOrg.values()]
          .filter(membership => !ownerInvitationByOrg.has(membership.organization_id))
          .map(membership => membership.kilo_user_id)
      ),
    ];
    const membershipUserRows =
      membershipUserIds.length > 0
        ? await db
            .select({ id: kilocode_users.id, google_user_email: kilocode_users.google_user_email })
            .from(kilocode_users)
            .where(inArray(kilocode_users.id, membershipUserIds))
        : [];

    const userById = new Map(membershipUserRows.map(user => [user.id, user] as const));

    const githubIntegrationRows = await db
      .selectDistinct({ organization_id: platform_integrations.owned_by_organization_id })
      .from(platform_integrations)
      .where(
        and(
          inArray(platform_integrations.owned_by_organization_id, orgIds),
          eq(platform_integrations.platform, PLATFORM.GITHUB),
          organizationWorkflowGitHubConnectionSql(),
          platformIntegrationHealthSql()
        )
      );

    const orgsWithGitHubIntegration = new Set(
      githubIntegrationRows
        .map(row => row.organization_id)
        .filter((organizationId): organizationId is string => organizationId !== null)
    );

    const enabledCodeReviewRows = await db
      .select({ owned_by_organization_id: agent_configs.owned_by_organization_id })
      .from(agent_configs)
      .where(
        and(
          inArray(agent_configs.owned_by_organization_id, orgIds),
          eq(agent_configs.agent_type, 'code_review'),
          eq(agent_configs.platform, PLATFORM.GITHUB),
          eq(agent_configs.is_enabled, true)
        )
      );

    const orgsWithCodeReviewsEnabled = new Set(
      enabledCodeReviewRows
        .map(row => row.owned_by_organization_id)
        .filter((organizationId): organizationId is string => organizationId !== null)
    );

    const latestReviewRows = await db
      .selectDistinctOn([cloud_agent_code_reviews.owned_by_organization_id], {
        organization_id: cloud_agent_code_reviews.owned_by_organization_id,
        completed_at: cloud_agent_code_reviews.completed_at,
      })
      .from(cloud_agent_code_reviews)
      .where(completedOrganizationCodeReviewPredicate(orgIds))
      .orderBy(
        cloud_agent_code_reviews.owned_by_organization_id,
        sql`${cloud_agent_code_reviews.completed_at} DESC NULLS LAST`
      );

    const latestReviewByOrg = new Map(
      latestReviewRows
        .filter(
          (row): row is typeof row & { organization_id: string } => row.organization_id !== null
        )
        .map(row => [row.organization_id, row] as const)
    );

    const resolvedUsers = new Map<
      string,
      { email: string | null; hasKiloAccount: boolean; kiloUserId: string | null }
    >();

    for (const org of ossOrgs) {
      const invitation = ownerInvitationByOrg.get(org.id);
      if (invitation) {
        const user = userByEmail.get(invitation.email);
        resolvedUsers.set(org.id, {
          email: invitation.email,
          hasKiloAccount: !!user,
          kiloUserId: user?.id ?? null,
        });
        continue;
      }

      const membership = ownerMembershipByOrg.get(org.id);
      if (membership?.kilo_user_id) {
        const user = userById.get(membership.kilo_user_id);
        resolvedUsers.set(org.id, {
          email: user?.google_user_email || null,
          hasKiloAccount: true,
          kiloUserId: membership.kilo_user_id,
        });
      } else {
        resolvedUsers.set(org.id, { email: null, hasKiloAccount: false, kiloUserId: null });
      }
    }

    const kiloUserIds = [
      ...new Set(
        [...resolvedUsers.values()]
          .map(user => user.kiloUserId)
          .filter((kiloUserId): kiloUserId is string => kiloUserId !== null)
      ),
    ];
    const kiloclawRows =
      kiloUserIds.length > 0
        ? await db
            .selectDistinct({ user_id: kiloclaw_instances.user_id })
            .from(kiloclaw_instances)
            .where(
              and(
                inArray(kiloclaw_instances.user_id, kiloUserIds),
                isNull(kiloclaw_instances.destroyed_at)
              )
            )
        : [];
    const usersWithKiloClaw = new Set(kiloclawRows.map(row => row.user_id));

    return ossOrgs.map(org => {
      const resolvedUser = resolvedUsers.get(org.id) ?? {
        email: null,
        hasKiloAccount: false,
        kiloUserId: null,
      };
      const monthlyCredits = org.settings.oss_monthly_credit_amount_microdollars;
      const hasGitHubIntegration = orgsWithGitHubIntegration.has(org.id);
      const hasCodeReviewsEnabled = orgsWithCodeReviewsEnabled.has(org.id);
      const isOnboardingComplete = hasGitHubIntegration && hasCodeReviewsEnabled;
      const latestCodeReview = latestReviewByOrg.get(org.id);
      const hasCompletedCodeReview = !!latestCodeReview;
      const lastCodeReviewDate = latestCodeReview?.completed_at ?? null;
      const hasKiloClawInstance = resolvedUser.kiloUserId
        ? usersWithKiloClaw.has(resolvedUser.kiloUserId)
        : false;

      return {
        email: resolvedUser.email,
        hasKiloAccount: resolvedUser.hasKiloAccount,
        kiloUserId: resolvedUser.kiloUserId,
        organizationId: org.id,
        organizationName: org.name,
        githubUrl: org.settings.oss_github_url ?? null,
        tier: org.settings.oss_sponsorship_tier ?? null,
        monthlyCreditsUsd: monthlyCredits ? monthlyCredits / 1_000_000 : null,
        lastResetAt: org.settings.oss_credits_last_reset_at ?? null,
        currentBalanceUsd: (org.total_microdollars_acquired - org.microdollars_used) / 1_000_000,
        createdAt: org.created_at,
        hasGitHubIntegration,
        hasCodeReviewsEnabled,
        isOnboardingComplete,
        hasCompletedCodeReview,
        lastCodeReviewDate,
        hasKiloClawInstance,
      };
    });
  }),

  searchOrganizations: adminProcedure
    .input(z.object({ query: z.string().min(1) }))
    .query(async ({ input }) => {
      const { query } = input;

      const results = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          plan: organizations.plan,
          require_seats: organizations.require_seats,
          settings: organizations.settings,
        })
        .from(organizations)
        .where(
          and(
            isNull(organizations.deleted_at),
            sql`${organizations.settings}->>'oss_sponsorship_tier' IS NULL`,
            or(
              ilike(organizations.name, `%${escapeIlikePattern(query)}%`),
              eq(organizations.id, query)
            )
          )
        )
        .limit(20);

      return results.map(org => ({
        id: org.id,
        name: org.name,
        plan: org.plan,
        requireSeats: org.require_seats,
        suppressTrialMessaging: org.settings.suppress_trial_messaging ?? false,
      }));
    }),

  addExistingOrgToOss: creditManagerProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['oss_sponsorship.enroll'] } })
    .input(
      z.object({
        organizationId: z.string().uuid(),
        tier: z.union([z.literal(1), z.literal(2), z.literal(3)]),
        monthlyTopUpDollars: z.number().nonnegative().max(MAX_OSS_MONTHLY_CREDITS_DOLLARS),
        addInitialGrant: z.boolean(),
        sendEmail: z.boolean().default(false),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, tier, monthlyTopUpDollars, addInitialGrant, sendEmail } = input;
      setAdminAuditTarget(organizationActionTarget(organizationId));
      const creditsMicrodollars = monthlyTopUpDollars > 0 ? monthlyTopUpDollars * 1_000_000 : null;
      const now = new Date();

      const existingOrg = await db.transaction(async tx => {
        const [organization] = await tx
          .select()
          .from(organizations)
          .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
          .for('update');
        if (!organization) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Organization not found',
          });
        }
        if (organization.settings.oss_sponsorship_tier != null) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Organization is already in the OSS program',
          });
        }

        const oneYearFromNow = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
        const sponsorshipSettings = {
          suppress_trial_messaging: true,
          oss_sponsorship_tier: tier,
          oss_monthly_credit_amount_microdollars: creditsMicrodollars,
          oss_credits_last_reset_at: creditsMicrodollars ? now.toISOString() : null,
        } satisfies Partial<typeof organization.settings>;

        await tx
          .update(organizations)
          .set({
            plan: 'enterprise',
            require_seats: false,
            free_trial_end_at: oneYearFromNow.toISOString(),
            settings: sql`${organizations.settings} || ${JSON.stringify(sponsorshipSettings)}::jsonb`,
          })
          .where(eq(organizations.id, organizationId));

        if (addInitialGrant && monthlyTopUpDollars > 0) {
          const creditResult = await grantEntityCreditForCategory(
            { user: ctx.user, organization },
            {
              credit_category: 'oss-sponsorship',
              counts_as_selfservice: false,
              amount_usd: monthlyTopUpDollars,
              description: `OSS Sponsorship Tier ${tier} initial credits (existing org enrollment)`,
              dbOrTx: tx,
            }
          );

          if (!creditResult.success) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: `Failed to grant credits: ${creditResult.message}`,
            });
          }
        }
        return organization;
      });
      invalidateOrganizationEntitlementCache(organizationId);

      await recordAdminAction(ctx, {
        action: 'oss_sponsorship.enroll',
        target: organizationActionTarget(organizationId),
        message: `Enrolled existing organization in OSS sponsorship (tier ${tier})`,
        metadata: {
          source: 'existing_organization',
          tier,
          previousPlan: existingOrg.plan,
          previousRequireSeats: existingOrg.require_seats,
          monthlyTopUpUsd: monthlyTopUpDollars,
          initialCreditsUsd: addInitialGrant ? monthlyTopUpDollars : 0,
          ownerEmailRequested: sendEmail,
        },
      });

      if (sendEmail) {
        const ownerMemberships = await db
          .select({
            kilo_user_id: organization_memberships.kilo_user_id,
          })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, organizationId),
              eq(organization_memberships.role, 'owner')
            )
          );

        const ownerEmails: string[] = [];
        for (const membership of ownerMemberships) {
          if (membership.kilo_user_id) {
            const [user] = await db
              .select({ email: kilocode_users.google_user_email })
              .from(kilocode_users)
              .where(eq(kilocode_users.id, membership.kilo_user_id))
              .limit(1);
            if (user?.email) {
              ownerEmails.push(user.email);
            }
          }
        }

        if (ownerEmails.length > 0) {
          await sendOssExistingOrgProvisionedEmail({
            to: ownerEmails,
            organizationName: existingOrg.name,
            organizationId,
            tier,
            monthlyCreditsUsd: monthlyTopUpDollars,
          });
        }
      }

      return {
        success: true,
        organizationId,
        tier,
        monthlyTopUpDollars,
        addInitialGrant,
        sendEmail,
      };
    }),
});
