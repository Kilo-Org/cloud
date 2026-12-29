import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db, sql } from '@kilocode/web-shared/lib/drizzle';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  organizations,
  organization_invitations,
  organization_memberships,
  kilocode_users,
} from '@kilocode/db/schema';
import type { User } from '@kilocode/db/schema';
import * as z from 'zod';
import { eq, isNull, and, ilike, inArray } from 'drizzle-orm';
import { sanitizedErrorDiagnostics } from '@kilocode/web-shared/lib/r2/error-diagnostics';
import { randomUUID } from 'crypto';
import {
  sendOssInviteNewUserEmail,
  sendOssInviteExistingUserEmail,
  sendOssExistingOrgProvisionedEmail,
} from '@kilocode/web-shared/lib/email';
import {
  defaultOrganizationSettings,
  getAcceptInviteUrl,
  hashOrganizationInviteToken,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { invalidateProfileRedirectPathCache } from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { grantEntityCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import {
  organizationActionTarget,
  recordAdminAction,
  recordAdminActions,
  setAdminAuditTarget,
  type AdminActionEntry,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { TRPCError } from '@trpc/server';
import { creditManagerProcedure } from '@/lib/trpc/admin-procedures';
import {
  isSafeOssGitHubUrl,
  isOssTier,
  MAX_OSS_MONTHLY_CREDITS_DOLLARS,
  normalizeOssCreditsForTier,
  type OssTier,
} from '@/lib/oss-sponsorship/constants';
import {
  runOssCsvEnrollment,
  type OssCsvEnrollmentTask,
} from '@/lib/oss-sponsorship/batch-enrollment';
import { escapeLikePattern } from '@/lib/sql-like';
import {
  OSS_SPONSORSHIP_SORT_FIELDS,
  fetchOssSponsorshipListPage,
} from '@/lib/oss-sponsorship/list-query';

const ossTierSchema = z.custom<OssTier>(isOssTier, { message: 'Invalid OSS tier' });

const OssCsvRowSchema = z.object({
  githubUrl: z.string().url().refine(isSafeOssGitHubUrl, {
    message: 'GitHub URL must be an https://github.com URL',
  }),
  email: z.string().email(),
  creditsDollars: z.number().nonnegative().max(MAX_OSS_MONTHLY_CREDITS_DOLLARS),
  tier: ossTierSchema,
});

export function extractRepoNameFromUrl(githubUrl: string): string | null {
  if (!isSafeOssGitHubUrl(githubUrl)) {
    return null;
  }
  try {
    const parsed = new URL(githubUrl);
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

const ProcessOssCsvInputSchema = z.array(OssCsvRowSchema).max(1000);

type ProcessOssCsvResult = {
  email: string;
  orgId: string | null;
  success: boolean;
  error?: string;
};

async function enrollOssRow(
  adminUser: User,
  row: z.infer<typeof OssCsvRowSchema>,
  orgName: string,
  existingUserId: string | null
): Promise<OssCsvEnrollmentTask<ProcessOssCsvResult>> {
  const { githubUrl, email, creditsDollars, tier } = row;
  const normalizedCreditsDollars = normalizeOssCreditsForTier(tier, creditsDollars);
  const normalizedEmail = email.toLowerCase();

  try {
    const now = new Date();
    const oneYearFromNow = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
    const creditsMicrodollars =
      normalizedCreditsDollars > 0 ? normalizedCreditsDollars * 1_000_000 : null;

    const result = await withWebAuthorityWriter(async (tx: DrizzleTransaction) => {
      // Two uploads naming the same repository must not both create and fund an organization.
      // GitHub names ignore case, so the lock and the lookup do too.
      const repositoryKey = orgName.toLowerCase();
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oss-sponsorship:${repositoryKey}`}, 0))`
      );
      const [existingOssOrg] = await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(
          and(
            sql`lower(${organizations.name}) = ${repositoryKey}`,
            sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`,
            isNull(organizations.deleted_at)
          )
        )
        .limit(1);
      if (existingOssOrg) return null;

      const [organization] = await tx
        .insert(organizations)
        .values({
          name: orgName,
          plan: 'enterprise',
          require_seats: false,
          free_trial_end_at: oneYearFromNow.toISOString(),
          settings: {
            ...defaultOrganizationSettings(),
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

      let inviteToken: string | null = null;
      if (existingUserId) {
        await tx.insert(organization_memberships).values({
          organization_id: organization.id,
          kilo_user_id: existingUserId,
          role: 'owner',
          invited_by: adminUser.id,
        });
      } else {
        inviteToken = randomUUID();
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

      if (normalizedCreditsDollars > 0) {
        const creditResult = await grantEntityCreditForCategory(
          { user: adminUser, organization: organization },
          {
            credit_category: 'oss-sponsorship',
            counts_as_selfservice: false,
            amount_usd: normalizedCreditsDollars,
            description: `OSS Sponsorship Tier ${tier} initial credits`,
            dbOrTx: tx,
          }
        );

        if (!creditResult.success) {
          throw new Error(`Failed to grant credits: ${creditResult.message}`);
        }
      }

      return { organization, inviteToken };
    });

    if (result === null) {
      return {
        result: {
          email,
          orgId: null,
          success: false,
          error: `Organization "${orgName}" already exists in OSS program`,
        },
      };
    }
    const { organization, inviteToken } = result;
    if (existingUserId) {
      invalidateProfileRedirectPathCache(existingUserId);
    }

    const emailTask = async () => {
      try {
        if (existingUserId) {
          await sendOssInviteExistingUserEmail({
            to: normalizedEmail,
            organizationName: orgName,
            organizationId: organization.id,
            tier,
            monthlyCreditsUsd: normalizedCreditsDollars,
          });
        } else if (inviteToken) {
          const acceptInviteUrl = getAcceptInviteUrl(inviteToken);
          await sendOssInviteNewUserEmail({
            to: normalizedEmail,
            organizationName: orgName,
            organizationId: organization.id,
            acceptInviteUrl,
            tier,
            monthlyCreditsUsd: normalizedCreditsDollars,
          });
        }
      } catch (emailError) {
        console.error(
          `[oss-sponsorship] Failed to send invite email for organization ${organization.id}`,
          sanitizedErrorDiagnostics(emailError)
        );
      }
    };

    return {
      result: { email, orgId: organization.id, success: true },
      emailTask,
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    return { result: { email, orgId: null, success: false, error: errorMessage } };
  }
}

export const ossSponsorshipRouter = createTRPCRouter({
  processOssCsv: creditManagerProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['oss_sponsorship.enroll'] } })
    .input(ProcessOssCsvInputSchema)
    .mutation(async ({ input, ctx }): Promise<ProcessOssCsvResult[]> => {
      const parsedRows = input.map(row => ({
        row,
        orgName: extractRepoNameFromUrl(row.githubUrl),
      }));
      const results = await runOssCsvEnrollment<(typeof parsedRows)[number], ProcessOssCsvResult>({
        rows: parsedRows,
        getRepositoryKey: parsed => parsed.orgName?.toLowerCase() ?? null,
        getNormalizedEmail: parsed => parsed.row.email.toLowerCase(),
        createInvalidRowResult: parsed => ({
          email: parsed.row.email,
          orgId: null,
          success: false,
          error: 'Invalid GitHub URL - could not extract repository name',
        }),
        createErrorRowResult: (parsed, error) => ({
          email: parsed.row.email,
          orgId: null,
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        }),
        prefetchExistingUserIds: async emails => {
          const users = await db
            .select({ id: kilocode_users.id, email: kilocode_users.google_user_email })
            .from(kilocode_users)
            .where(inArray(sql`lower(${kilocode_users.google_user_email})`, emails));
          return new Map(users.map(user => [user.email.toLowerCase(), user.id]));
        },
        enrollValidRow: async (parsed, existingUserId) => {
          const orgName = parsed.orgName;
          if (!orgName) {
            return {
              result: {
                email: parsed.row.email,
                orgId: null,
                success: false,
                error: 'Invalid GitHub URL - could not extract repository name',
              },
            };
          }
          return enrollOssRow(ctx.user, parsed.row, orgName, existingUserId);
        },
      });

      const auditEntries: AdminActionEntry[] = [];
      input.forEach((row, index) => {
        const result = results[index];
        if (result?.success && result.orgId) {
          auditEntries.push({
            action: 'oss_sponsorship.enroll',
            target: organizationActionTarget(result.orgId),
            message: `Created OSS sponsorship organization (tier ${row.tier})`,
            metadata: {
              source: 'csv',
              githubUrl: row.githubUrl,
              tier: row.tier,
              initialCreditsUsd: normalizeOssCreditsForTier(row.tier, row.creditsDollars),
            },
          });
        }
      });

      if (auditEntries.length === 0) {
        auditEntries.push({
          action: 'oss_sponsorship.enroll',
          target: null,
          message: 'Enrolled no OSS sponsorship organizations from CSV',
          metadata: { source: 'csv', rowCount: input.length },
        });
      }

      await recordAdminActions(ctx, auditEntries);

      return results;
    }),

  listOssSponsorships: adminProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(200).default(50),
          offset: z.number().int().min(0).default(0),
          search: z.string().trim().optional(),
          tier: ossTierSchema.optional(),
          hasKiloAccount: z.enum(['yes', 'no']).optional(),
          hasGitHubIntegration: z.enum(['yes', 'no']).optional(),
          hasCodeReviewsEnabled: z.enum(['yes', 'no']).optional(),
          isOnboardingComplete: z.enum(['yes', 'no']).optional(),
          sortField: z.enum(OSS_SPONSORSHIP_SORT_FIELDS).default('createdAt'),
          sortDirection: z.enum(['asc', 'desc']).default('desc'),
        })
        .optional()
    )
    .query(async ({ input }) => {
      const limit = input?.limit ?? 50;
      const offset = input?.offset ?? 0;
      return fetchOssSponsorshipListPage({
        limit,
        offset,
        filters: {
          search: input?.search,
          tier: input?.tier,
          hasKiloAccount: input?.hasKiloAccount,
          hasGitHubIntegration: input?.hasGitHubIntegration,
          hasCodeReviewsEnabled: input?.hasCodeReviewsEnabled,
          isOnboardingComplete: input?.isOnboardingComplete,
          sortField: input?.sortField,
          sortDirection: input?.sortDirection,
        },
      });
    }),

  searchOrganizations: adminProcedure
    .input(z.object({ query: z.string().min(1) }))
    .query(async ({ input }) => {
      const searchTerm = input.query.trim();
      if (!searchTerm) {
        return [];
      }

      const baseConditions = [
        isNull(organizations.deleted_at),
        sql`${organizations.settings}->>'oss_sponsorship_tier' IS NULL`,
      ];
      const parsedOrganizationId = z.string().uuid().safeParse(searchTerm);
      const results = parsedOrganizationId.success
        ? await db
            .select({
              id: organizations.id,
              name: organizations.name,
              plan: organizations.plan,
              require_seats: organizations.require_seats,
              settings: organizations.settings,
            })
            .from(organizations)
            .where(and(...baseConditions, eq(organizations.id, parsedOrganizationId.data)))
            .limit(1)
        : await db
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
                ...baseConditions,
                ilike(organizations.name, `%${escapeLikePattern(searchTerm)}%`)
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
        tier: ossTierSchema,
        monthlyTopUpDollars: z.number().nonnegative().max(MAX_OSS_MONTHLY_CREDITS_DOLLARS),
        addInitialGrant: z.boolean(),
        sendEmail: z.boolean().default(false),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const { organizationId, tier, monthlyTopUpDollars, addInitialGrant, sendEmail } = input;
      const effectiveMonthlyTopUpDollars = normalizeOssCreditsForTier(tier, monthlyTopUpDollars);
      const effectiveAddInitialGrant = effectiveMonthlyTopUpDollars > 0 && addInitialGrant;
      setAdminAuditTarget(organizationActionTarget(organizationId));
      const creditsMicrodollars =
        effectiveMonthlyTopUpDollars > 0 ? effectiveMonthlyTopUpDollars * 1_000_000 : null;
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

        if (effectiveAddInitialGrant) {
          const creditResult = await grantEntityCreditForCategory(
            { user: ctx.user, organization },
            {
              credit_category: 'oss-sponsorship',
              counts_as_selfservice: false,
              amount_usd: effectiveMonthlyTopUpDollars,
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
          monthlyTopUpUsd: effectiveMonthlyTopUpDollars,
          initialCreditsUsd: effectiveAddInitialGrant ? effectiveMonthlyTopUpDollars : 0,
          ownerEmailRequested: sendEmail,
        },
      });

      if (sendEmail) {
        const ownerMemberships = await db
          .select({
            email: kilocode_users.google_user_email,
          })
          .from(organization_memberships)
          .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
          .where(
            and(
              eq(organization_memberships.organization_id, organizationId),
              eq(organization_memberships.role, 'owner')
            )
          );

        const ownerEmails = ownerMemberships
          .map(membership => membership.email)
          .filter((email): email is string => Boolean(email));

        if (ownerEmails.length > 0) {
          await sendOssExistingOrgProvisionedEmail({
            to: ownerEmails,
            organizationName: existingOrg.name,
            organizationId,
            tier,
            monthlyCreditsUsd: effectiveMonthlyTopUpDollars,
          });
        }
      }

      return {
        success: true,
        organizationId,
        tier,
        monthlyTopUpDollars: effectiveMonthlyTopUpDollars,
        addInitialGrant: effectiveAddInitialGrant,
        sendEmail,
      };
    }),
});
