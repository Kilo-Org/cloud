import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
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
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import * as z from 'zod';
import { eq, isNull, and, or, ilike, desc, inArray } from 'drizzle-orm';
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
import { PLATFORM } from '@/lib/integrations/core/constants';
import { platformIntegrationHealthSql } from '@/lib/integrations/core/health';
import { creditManagerProcedure } from '@/lib/trpc/admin-procedures';
import { MAX_OSS_MONTHLY_CREDITS_DOLLARS } from '@/lib/oss-sponsorship/constants';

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
  emailError?: string;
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

      let sendInviteEmail: () => Promise<unknown>;
      if (existingUser) {
        await tx.insert(organization_memberships).values({
          organization_id: organization.id,
          kilo_user_id: existingUser.id,
          role: 'owner',
          invited_by: adminUser.id,
        });

        sendInviteEmail = () =>
          sendOssInviteExistingUserEmail({
            to: normalizedEmail,
            organizationName: orgName,
            organizationId: organization.id,
            tier,
            monthlyCreditsUsd: creditsDollars,
          });
      } else {
        const inviteToken = randomUUID();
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

        const acceptInviteUrl = getAcceptInviteUrl(inviteToken);
        sendInviteEmail = () =>
          sendOssInviteNewUserEmail({
            to: normalizedEmail,
            organizationName: orgName,
            organizationId: organization.id,
            acceptInviteUrl,
            tier,
            monthlyCreditsUsd: creditsDollars,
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

      return { organization, sendInviteEmail };
    });

    let emailError: string | undefined;
    try {
      await result.sendInviteEmail();
    } catch (error) {
      emailError = error instanceof Error ? error.message : 'Unknown error';
      console.error(
        `[oss-sponsorship] Failed to send invite email for committed organization ${result.organization.id}:`,
        error
      );
    }

    return {
      email,
      orgId: result.organization.id,
      success: true,
      ...(emailError ? { emailError } : {}),
    };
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
        if (result.success && result.orgId) {
          await recordAdminAction(ctx, {
            action: 'oss_sponsorship.enroll',
            target: organizationActionTarget(result.orgId),
            message: `Created OSS sponsorship organization (tier ${row.tier})`,
            metadata: {
              source: 'csv',
              githubUrl: row.githubUrl,
              tier: row.tier,
              initialCreditsUsd: row.creditsDollars,
            },
          });
        }
      }

      if (!results.some(result => result.success && result.orgId)) {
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

    const [
      ownerInvitations,
      ownerMemberships,
      githubIntegrationOrgs,
      codeReviewConfigOrgs,
      latestCodeReviews,
    ] = await Promise.all([
      db
        .selectDistinctOn([organization_invitations.organization_id], {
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
        .orderBy(organization_invitations.organization_id),
      db
        .selectDistinctOn([organization_memberships.organization_id], {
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
        .orderBy(organization_memberships.organization_id),
      db
        .selectDistinct({
          organization_id: platform_integrations.owned_by_organization_id,
        })
        .from(platform_integrations)
        .where(
          and(
            inArray(platform_integrations.owned_by_organization_id, orgIds),
            eq(platform_integrations.platform, PLATFORM.GITHUB),
            organizationWorkflowGitHubConnectionSql(),
            platformIntegrationHealthSql()
          )
        ),
      db
        .selectDistinct({
          organization_id: agent_configs.owned_by_organization_id,
        })
        .from(agent_configs)
        .where(
          and(
            inArray(agent_configs.owned_by_organization_id, orgIds),
            eq(agent_configs.agent_type, 'code_review'),
            eq(agent_configs.platform, 'github'),
            eq(agent_configs.is_enabled, true)
          )
        ),
      db
        .selectDistinctOn([cloud_agent_code_reviews.owned_by_organization_id], {
          organization_id: cloud_agent_code_reviews.owned_by_organization_id,
          completed_at: cloud_agent_code_reviews.completed_at,
        })
        .from(cloud_agent_code_reviews)
        .where(
          and(
            inArray(cloud_agent_code_reviews.owned_by_organization_id, orgIds),
            eq(cloud_agent_code_reviews.status, 'completed')
          )
        )
        .orderBy(
          cloud_agent_code_reviews.owned_by_organization_id,
          desc(cloud_agent_code_reviews.completed_at)
        ),
    ]);
    const ownerInvitationByOrg = new Map(
      ownerInvitations.map(invitation => [invitation.organization_id, invitation])
    );
    const ownerMembershipByOrg = new Map(
      ownerMemberships.map(membership => [membership.organization_id, membership])
    );

    const invitationEmails = [...new Set(ownerInvitations.map(invitation => invitation.email))];
    const membershipUserIds = [
      ...new Set(
        ossOrgs.flatMap(org => {
          if (ownerInvitationByOrg.has(org.id)) return [];
          const kiloUserId = ownerMembershipByOrg.get(org.id)?.kilo_user_id;
          return kiloUserId ? [kiloUserId] : [];
        })
      ),
    ];

    const [invitedUsers, membershipUsers] = await Promise.all([
      invitationEmails.length > 0
        ? db
            .select({
              id: kilocode_users.id,
              google_user_email: kilocode_users.google_user_email,
            })
            .from(kilocode_users)
            .where(inArray(kilocode_users.google_user_email, invitationEmails))
        : Promise.resolve([]),
      membershipUserIds.length > 0
        ? db
            .select({
              id: kilocode_users.id,
              google_user_email: kilocode_users.google_user_email,
            })
            .from(kilocode_users)
            .where(inArray(kilocode_users.id, membershipUserIds))
        : Promise.resolve([]),
    ]);
    const invitedUserByEmail = new Map(invitedUsers.map(user => [user.google_user_email, user.id]));
    const membershipUserById = new Map(
      membershipUsers.map(user => [user.id, user.google_user_email])
    );

    const githubIntegrationOrgIds = new Set(
      githubIntegrationOrgs.flatMap(row => (row.organization_id ? [row.organization_id] : []))
    );
    const codeReviewsEnabledOrgIds = new Set(
      codeReviewConfigOrgs.flatMap(row => (row.organization_id ? [row.organization_id] : []))
    );
    const latestCodeReviewByOrg = new Map(
      latestCodeReviews.flatMap(row =>
        row.organization_id ? [[row.organization_id, row.completed_at] as const] : []
      )
    );

    const resolvedOwners = ossOrgs.map(org => {
      const ownerInvitation = ownerInvitationByOrg.get(org.id);
      if (ownerInvitation) {
        const email = ownerInvitation.email;
        const kiloUserId = invitedUserByEmail.get(email) ?? null;
        return { email, hasKiloAccount: kiloUserId !== null, kiloUserId };
      }
      const membershipKiloUserId = ownerMembershipByOrg.get(org.id)?.kilo_user_id;
      if (membershipKiloUserId) {
        const email = membershipUserById.get(membershipKiloUserId) || null;
        return { email, hasKiloAccount: true, kiloUserId: membershipKiloUserId };
      }
      return { email: null, hasKiloAccount: false, kiloUserId: null };
    });

    const kiloUserIds = [
      ...new Set(resolvedOwners.flatMap(owner => (owner.kiloUserId ? [owner.kiloUserId] : []))),
    ];
    const kiloclawInstanceUserIds =
      kiloUserIds.length > 0
        ? new Set(
            (
              await db
                .selectDistinct({ user_id: kiloclaw_instances.user_id })
                .from(kiloclaw_instances)
                .where(
                  and(
                    inArray(kiloclaw_instances.user_id, kiloUserIds),
                    isNull(kiloclaw_instances.destroyed_at)
                  )
                )
            ).map(row => row.user_id)
          )
        : new Set<string>();

    return ossOrgs.map((org, index) => {
      const { email, hasKiloAccount, kiloUserId } = resolvedOwners[index] ?? {
        email: null,
        hasKiloAccount: false,
        kiloUserId: null,
      };
      const monthlyCredits = org.settings.oss_monthly_credit_amount_microdollars;

      const hasGitHubIntegration = githubIntegrationOrgIds.has(org.id);
      const hasCodeReviewsEnabled = codeReviewsEnabledOrgIds.has(org.id);
      const isOnboardingComplete = hasGitHubIntegration && hasCodeReviewsEnabled;

      const hasCompletedCodeReview = latestCodeReviewByOrg.has(org.id);
      const lastCodeReviewDate = latestCodeReviewByOrg.get(org.id) ?? null;
      const hasKiloClawInstance = kiloUserId ? kiloclawInstanceUserIds.has(kiloUserId) : false;

      return {
        email,
        hasKiloAccount,
        kiloUserId,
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
