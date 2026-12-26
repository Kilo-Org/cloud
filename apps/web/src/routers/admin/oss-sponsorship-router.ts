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
import * as z from 'zod';
import pLimit from 'p-limit';
import { asc, eq, isNull, and, or, ilike, inArray, max, desc, type SQL } from 'drizzle-orm';
import { organizationWorkflowGitHubConnectionSql } from '@kilocode/db';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { platformIntegrationHealthSql } from '@/lib/integrations/core/health';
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
import { grantEntityCreditForCategory } from '@kilocode/web-shared/lib/promotionalCredits';
import {
  organizationActionTarget,
  recordAdminAction,
  recordAdminActions,
  setAdminAuditTarget,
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

const ossTierSchema = z.custom<OssTier>(isOssTier, { message: 'Invalid OSS tier' });

const OssCsvRowSchema = z.object({
  githubUrl: z.string().url().refine(isSafeOssGitHubUrl, {
    message: 'GitHub URL must be an https://github.com URL',
  }),
  email: z.string().email(),
  creditsDollars: z.number().nonnegative().max(MAX_OSS_MONTHLY_CREDITS_DOLLARS),
  tier: ossTierSchema,
});

function escapeIlikePattern(str: string): string {
  return str.replace(/[%_\\]/g, match => `\\${match}`);
}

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

const OSS_SPONSORSHIP_SORT_FIELDS = [
  'organizationName',
  'email',
  'hasKiloAccount',
  'hasGitHubIntegration',
  'hasCodeReviewsEnabled',
  'isOnboardingComplete',
  'hasCompletedCodeReview',
  'hasKiloClawInstance',
  'lastCodeReviewDate',
  'tier',
  'monthlyCreditsUsd',
  'createdAt',
] as const;

type OssSponsorshipSortField = (typeof OSS_SPONSORSHIP_SORT_FIELDS)[number];

const ProcessOssCsvInputSchema = z.array(OssCsvRowSchema).max(1000);

type ProcessOssCsvResult = {
  email: string;
  orgId: string | null;
  success: boolean;
  error?: string;
};

const CSV_ENROLLMENT_CONCURRENCY = 5;
const CSV_EMAIL_CONCURRENCY = 8;

type PreparedOssCsvRow = {
  row: z.infer<typeof OssCsvRowSchema>;
  orgName: string | null;
  repositoryKey: string | null;
  duplicateInBatch: boolean;
  normalizedEmail: string;
};

type PendingOssInviteEmail =
  | {
      kind: 'existing-user';
      to: string;
      organizationName: string;
      organizationId: string;
      tier: OssTier;
      monthlyCreditsUsd: number;
    }
  | {
      kind: 'new-user';
      to: string;
      organizationName: string;
      organizationId: string;
      inviteToken: string;
      tier: OssTier;
      monthlyCreditsUsd: number;
    };

type ProcessOssRowOutcome = {
  result: ProcessOssCsvResult;
  email?: PendingOssInviteEmail;
};

async function processOssRow(
  adminUser: User,
  preparedRow: PreparedOssCsvRow,
  existingUserIdByEmail: ReadonlyMap<string, string>,
  activeOssRepositoryKeys: ReadonlySet<string>
): Promise<ProcessOssRowOutcome> {
  const { row, orgName, repositoryKey, normalizedEmail } = preparedRow;
  const { githubUrl, email, creditsDollars, tier } = row;
  const normalizedCreditsDollars = normalizeOssCreditsForTier(tier, creditsDollars);

  try {
    if (!orgName || !repositoryKey) {
      return {
        result: {
          email,
          orgId: null,
          success: false,
          error: 'Invalid GitHub URL - could not extract repository name',
        },
      };
    }

    if (preparedRow.duplicateInBatch || activeOssRepositoryKeys.has(repositoryKey)) {
      return {
        result: {
          email,
          orgId: null,
          success: false,
          error: `Organization "${orgName}" already exists in OSS program`,
        },
      };
    }

    const existingUserId = existingUserIdByEmail.get(normalizedEmail);
    const now = new Date();
    const oneYearFromNow = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);
    const creditsMicrodollars =
      normalizedCreditsDollars > 0 ? normalizedCreditsDollars * 1_000_000 : null;

    const result = await withWebAuthorityWriter(async (tx: DrizzleTransaction) => {
      // Two uploads naming the same repository must not both create and fund an organization.
      // GitHub names ignore case, so the lock and the lookup do too.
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

    const emailPayload: PendingOssInviteEmail | undefined = existingUserId
      ? {
          kind: 'existing-user',
          to: normalizedEmail,
          organizationName: orgName,
          organizationId: organization.id,
          tier,
          monthlyCreditsUsd: normalizedCreditsDollars,
        }
      : inviteToken
        ? {
            kind: 'new-user',
            to: normalizedEmail,
            organizationName: orgName,
            organizationId: organization.id,
            inviteToken,
            tier,
            monthlyCreditsUsd: normalizedCreditsDollars,
          }
        : undefined;

    return {
      result: { email, orgId: organization.id, success: true },
      email: emailPayload,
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
      const seenRepositoryKeys = new Set<string>();
      const preparedRows: PreparedOssCsvRow[] = input.map(row => {
        const orgName = extractRepoNameFromUrl(row.githubUrl);
        const repositoryKey = orgName?.toLowerCase() ?? null;
        // Duplicate repository rows within one upload are resolved in input order
        // before concurrent transactions are dispatched, so the first row always wins.
        const duplicateInBatch = repositoryKey !== null && seenRepositoryKeys.has(repositoryKey);
        if (repositoryKey !== null) {
          seenRepositoryKeys.add(repositoryKey);
        }
        return {
          row,
          orgName,
          repositoryKey,
          duplicateInBatch,
          normalizedEmail: row.email.toLowerCase(),
        };
      });

      const normalizedEmails = [
        ...new Set(
          preparedRows
            .filter(preparedRow => preparedRow.orgName !== null)
            .map(preparedRow => preparedRow.normalizedEmail)
        ),
      ];
      const repositoryKeys = [
        ...new Set(
          preparedRows
            .map(preparedRow => preparedRow.repositoryKey)
            .filter((key): key is string => key !== null)
        ),
      ];

      const [existingUsers, activeOssOrganizations] = await Promise.all([
        normalizedEmails.length > 0
          ? db
              .select({ id: kilocode_users.id, email: kilocode_users.google_user_email })
              .from(kilocode_users)
              .where(inArray(kilocode_users.google_user_email, normalizedEmails))
          : Promise.resolve([]),
        repositoryKeys.length > 0
          ? db
              .select({ name: organizations.name })
              .from(organizations)
              .where(
                and(
                  inArray(sql`lower(${organizations.name})`, repositoryKeys),
                  sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`,
                  isNull(organizations.deleted_at)
                )
              )
          : Promise.resolve([]),
      ]);

      const existingUserIdByEmail = new Map(
        existingUsers.map(user => [user.email.toLowerCase(), user.id])
      );
      const activeOssRepositoryKeys = new Set(
        activeOssOrganizations.map(organization => organization.name.toLowerCase())
      );

      const limitEnrollments = pLimit(CSV_ENROLLMENT_CONCURRENCY);
      const outcomes = await Promise.all(
        preparedRows.map(preparedRow =>
          limitEnrollments(() =>
            processOssRow(ctx.user, preparedRow, existingUserIdByEmail, activeOssRepositoryKeys)
          )
        )
      );
      const results = outcomes.map(outcome => outcome.result);

      const pendingEmails = outcomes.flatMap(outcome => (outcome.email ? [outcome.email] : []));
      if (pendingEmails.length > 0) {
        const limitEmails = pLimit(CSV_EMAIL_CONCURRENCY);
        await Promise.all(
          pendingEmails.map(pendingEmail =>
            limitEmails(async () => {
              try {
                if (pendingEmail.kind === 'existing-user') {
                  await sendOssInviteExistingUserEmail({
                    to: pendingEmail.to,
                    organizationName: pendingEmail.organizationName,
                    organizationId: pendingEmail.organizationId,
                    tier: pendingEmail.tier,
                    monthlyCreditsUsd: pendingEmail.monthlyCreditsUsd,
                  });
                } else {
                  await sendOssInviteNewUserEmail({
                    to: pendingEmail.to,
                    organizationName: pendingEmail.organizationName,
                    organizationId: pendingEmail.organizationId,
                    acceptInviteUrl: getAcceptInviteUrl(pendingEmail.inviteToken),
                    tier: pendingEmail.tier,
                    monthlyCreditsUsd: pendingEmail.monthlyCreditsUsd,
                  });
                }
              } catch (emailError) {
                console.error(
                  `[oss-sponsorship] Failed to send invite email for organization ${pendingEmail.organizationId}:`,
                  emailError
                );
              }
            })
          )
        );
      }

      const auditEntries = outcomes.flatMap((outcome, index) => {
        const { result } = outcome;
        if (!result.success || !result.orgId) return [];
        const row = preparedRows[index]?.row;
        if (!row) return [];
        return [
          {
            action: 'oss_sponsorship.enroll' as const,
            target: organizationActionTarget(result.orgId),
            message: `Created OSS sponsorship organization (tier ${row.tier})`,
            metadata: {
              source: 'csv',
              githubUrl: row.githubUrl,
              tier: row.tier,
              initialCreditsUsd: normalizeOssCreditsForTier(row.tier, row.creditsDollars),
            },
          },
        ];
      });

      await recordAdminActions(
        ctx,
        auditEntries.length > 0
          ? auditEntries
          : [
              {
                action: 'oss_sponsorship.enroll' as const,
                target: null,
                message: 'Enrolled no OSS sponsorship organizations from CSV',
                metadata: { source: 'csv', rowCount: input.length },
              },
            ]
      );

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
      const search = input?.search;
      const tier = input?.tier;
      const sortField = input?.sortField ?? 'createdAt';
      const sortDirection = input?.sortDirection ?? 'desc';

      const ownerInvitationEmailSql = sql<string | null>`(
        SELECT oi.email
        FROM organization_invitations oi
        WHERE oi.organization_id = ${organizations.id}
          AND oi.role = 'owner'
          AND oi.email <> ''
        ORDER BY oi.created_at ASC, oi.id ASC
        LIMIT 1
      )`;
      const ownerMembershipEmailSql = sql<string | null>`(
        SELECT ku.google_user_email
        FROM organization_memberships om
        JOIN kilocode_users ku ON ku.id = om.kilo_user_id
        WHERE om.organization_id = ${organizations.id}
          AND om.role = 'owner'
          AND om.kilo_user_id <> ''
        ORDER BY om.created_at ASC, om.id ASC
        LIMIT 1
      )`;
      const ownerMembershipUserIdSql = sql<string | null>`(
        SELECT om.kilo_user_id
        FROM organization_memberships om
        WHERE om.organization_id = ${organizations.id}
          AND om.role = 'owner'
          AND om.kilo_user_id <> ''
        ORDER BY om.created_at ASC, om.id ASC
        LIMIT 1
      )`;
      const invitationUserIdSql = sql<string | null>`(
        SELECT ku.id
        FROM kilocode_users ku
        WHERE ku.google_user_email = ${ownerInvitationEmailSql}
        ORDER BY ku.id ASC
        LIMIT 1
      )`;
      const ownerEmailSql = sql<
        string | null
      >`COALESCE(${ownerInvitationEmailSql}, ${ownerMembershipEmailSql})`;
      const ownerUserIdSql = sql<string | null>`CASE
        WHEN ${ownerInvitationEmailSql} IS NOT NULL THEN ${invitationUserIdSql}
        ELSE ${ownerMembershipUserIdSql}
      END`;
      const hasKiloAccountSql = sql<boolean>`CASE
        WHEN ${ownerInvitationEmailSql} IS NOT NULL THEN EXISTS (
          SELECT 1
          FROM kilocode_users ku
          WHERE ku.google_user_email = ${ownerInvitationEmailSql}
        )
        ELSE ${ownerMembershipUserIdSql} IS NOT NULL
      END`;
      const hasGitHubIntegrationSql = sql<boolean>`EXISTS (
        SELECT 1
        FROM platform_integrations
        WHERE platform_integrations.owned_by_organization_id = ${organizations.id}
          AND platform_integrations.platform = 'github'
          AND ${organizationWorkflowGitHubConnectionSql()}
          AND ${platformIntegrationHealthSql()}
      )`;
      const hasCodeReviewsEnabledSql = sql<boolean>`EXISTS (
        SELECT 1
        FROM agent_configs ac
        WHERE ac.owned_by_organization_id = ${organizations.id}
          AND ac.agent_type = 'code_review'
          AND ac.platform = 'github'
          AND ac.is_enabled = true
      )`;
      const isOnboardingCompleteSql = sql<boolean>`(${hasGitHubIntegrationSql} AND ${hasCodeReviewsEnabledSql})`;
      const hasCompletedCodeReviewSql = sql<boolean>`EXISTS (
        SELECT 1
        FROM cloud_agent_code_reviews car
        WHERE car.owned_by_organization_id = ${organizations.id}
          AND car.status = 'completed'
      )`;
      const lastCodeReviewDateSql = sql<string | null>`(
        SELECT max(car.completed_at)
        FROM cloud_agent_code_reviews car
        WHERE car.owned_by_organization_id = ${organizations.id}
          AND car.status = 'completed'
      )`;
      const hasKiloClawInstanceSql = sql<boolean>`(
        ${ownerUserIdSql} IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM kiloclaw_instances ki
          WHERE ki.user_id = ${ownerUserIdSql}
            AND ki.destroyed_at IS NULL
        )
      )`;

      const conditions: SQL[] = [
        sql`${organizations.settings}->>'oss_sponsorship_tier' IS NOT NULL`,
        isNull(organizations.deleted_at),
      ];
      if (search) {
        const pattern = `%${escapeIlikePattern(search)}%`;
        const searchCondition = or(
          ilike(organizations.name, pattern),
          sql`${organizations.id}::text ILIKE ${pattern}`,
          sql`EXISTS (SELECT 1 FROM organization_invitations oi WHERE oi.organization_id = ${organizations.id} AND oi.role = 'owner' AND oi.email ILIKE ${pattern})`,
          sql`EXISTS (SELECT 1 FROM organization_memberships om JOIN kilocode_users ku ON ku.id = om.kilo_user_id WHERE om.organization_id = ${organizations.id} AND om.role = 'owner' AND ku.google_user_email ILIKE ${pattern})`
        );
        if (searchCondition) {
          conditions.push(searchCondition);
        }
      }
      if (tier) {
        conditions.push(sql`${organizations.settings}->>'oss_sponsorship_tier' = ${String(tier)}`);
      }
      const addBooleanFilter = (value: 'yes' | 'no' | undefined, expression: SQL) => {
        if (!value) return;
        conditions.push(value === 'yes' ? sql`${expression}` : sql`NOT (${expression})`);
      };
      addBooleanFilter(input?.hasKiloAccount, hasKiloAccountSql);
      addBooleanFilter(input?.hasGitHubIntegration, hasGitHubIntegrationSql);
      addBooleanFilter(input?.hasCodeReviewsEnabled, hasCodeReviewsEnabledSql);
      addBooleanFilter(input?.isOnboardingComplete, isOnboardingCompleteSql);

      const sortExpressionByField: Record<OssSponsorshipSortField, SQL> = {
        organizationName: sql`${organizations.name}`,
        email: sql`COALESCE(${ownerEmailSql}, '')`,
        hasKiloAccount: sql`CASE WHEN ${hasKiloAccountSql} THEN 1 ELSE 0 END`,
        hasGitHubIntegration: sql`CASE WHEN ${hasGitHubIntegrationSql} THEN 1 ELSE 0 END`,
        hasCodeReviewsEnabled: sql`CASE WHEN ${hasCodeReviewsEnabledSql} THEN 1 ELSE 0 END`,
        isOnboardingComplete: sql`CASE WHEN ${isOnboardingCompleteSql} THEN 1 ELSE 0 END`,
        hasCompletedCodeReview: sql`CASE WHEN ${hasCompletedCodeReviewSql} THEN 1 ELSE 0 END`,
        hasKiloClawInstance: sql`CASE WHEN ${hasKiloClawInstanceSql} THEN 1 ELSE 0 END`,
        lastCodeReviewDate: sql`COALESCE(${lastCodeReviewDateSql}, to_timestamp(0))`,
        tier: sql`COALESCE((${organizations.settings}->>'oss_sponsorship_tier')::numeric, 0)`,
        monthlyCreditsUsd: sql`COALESCE((${organizations.settings}->>'oss_monthly_credit_amount_microdollars')::numeric, 0)`,
        createdAt: sql`${organizations.created_at}`,
      };
      const sortExpression = sortExpressionByField[sortField];
      const sortOrder = sortDirection === 'asc' ? asc(sortExpression) : desc(sortExpression);
      const where = and(...conditions);

      const ossOrgs = await db
        .select({
          id: organizations.id,
          name: organizations.name,
          settings: organizations.settings,
          total_microdollars_acquired: organizations.total_microdollars_acquired,
          microdollars_used: organizations.microdollars_used,
          created_at: organizations.created_at,
          owner_email: ownerEmailSql,
          owner_user_id: ownerUserIdSql,
          has_kilo_account: hasKiloAccountSql,
          total_count: sql<number>`count(*) over()`,
        })
        .from(organizations)
        .where(where)
        .orderBy(sortOrder, desc(organizations.created_at), desc(organizations.id))
        .limit(limit)
        .offset(offset);

      if (ossOrgs.length === 0) {
        let total = 0;
        if (offset > 0) {
          const [countRow] = await db
            .select({ total: sql<number>`count(*)` })
            .from(organizations)
            .where(where);
          total = Number(countRow?.total ?? 0);
        }
        return { items: [], total, limit, offset };
      }

      const total = Number(ossOrgs[0].total_count);
      const orgIds = ossOrgs.map(org => org.id);
      const kiloclawUserIds = [
        ...new Set(
          ossOrgs
            .map(org => org.owner_user_id)
            .filter((id): id is string => typeof id === 'string' && id.length > 0)
        ),
      ];

      const [workflowIntegrations, codeReviewConfigs, latestReviews, kiloclawRows] =
        await Promise.all([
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
            .select({
              organization_id: agent_configs.owned_by_organization_id,
              is_enabled: agent_configs.is_enabled,
            })
            .from(agent_configs)
            .where(
              and(
                inArray(agent_configs.owned_by_organization_id, orgIds),
                eq(agent_configs.agent_type, 'code_review'),
                eq(agent_configs.platform, 'github')
              )
            ),
          db
            .select({
              organization_id: cloud_agent_code_reviews.owned_by_organization_id,
              last_completed_at: max(cloud_agent_code_reviews.completed_at),
            })
            .from(cloud_agent_code_reviews)
            .where(
              and(
                inArray(cloud_agent_code_reviews.owned_by_organization_id, orgIds),
                eq(cloud_agent_code_reviews.status, 'completed')
              )
            )
            .groupBy(cloud_agent_code_reviews.owned_by_organization_id),
          kiloclawUserIds.length > 0
            ? db
                .selectDistinct({ user_id: kiloclaw_instances.user_id })
                .from(kiloclaw_instances)
                .where(
                  and(
                    inArray(kiloclaw_instances.user_id, kiloclawUserIds),
                    isNull(kiloclaw_instances.destroyed_at)
                  )
                )
            : Promise.resolve([]),
        ]);

      const latestReviewByOrg = new Map<string, string | null>();
      for (const review of latestReviews) {
        if (review.organization_id) {
          latestReviewByOrg.set(review.organization_id, review.last_completed_at ?? null);
        }
      }
      const usersWithKiloClawInstance = new Set(
        kiloclawRows.map(row => row.user_id).filter((id): id is string => !!id)
      );
      const hasGitHubIntegrationOrgs = new Set(
        workflowIntegrations.map(row => row.organization_id).filter((id): id is string => !!id)
      );
      const hasCodeReviewsEnabledOrgs = new Set(
        codeReviewConfigs
          .filter(row => row.organization_id && row.is_enabled === true)
          .map(row => row.organization_id as string)
      );

      const items = ossOrgs.map(org => {
        const email = org.owner_email ?? null;
        const hasKiloAccount = Boolean(org.has_kilo_account);
        const kiloUserId = org.owner_user_id ?? null;
        const monthlyCredits = org.settings.oss_monthly_credit_amount_microdollars;
        const hasGitHubIntegration = hasGitHubIntegrationOrgs.has(org.id);
        const hasCodeReviewsEnabled = hasCodeReviewsEnabledOrgs.has(org.id);
        const isOnboardingComplete = hasGitHubIntegration && hasCodeReviewsEnabled;
        const hasCompletedCodeReview = latestReviewByOrg.has(org.id);
        const lastCodeReviewDate = latestReviewByOrg.get(org.id) ?? null;
        const hasKiloClawInstance = kiloUserId ? usersWithKiloClawInstance.has(kiloUserId) : false;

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

      return { items, total, limit, offset };
    }),

  searchOrganizations: adminProcedure
    .input(z.object({ query: z.string().min(1) }))
    .query(async ({ input }) => {
      const query = input.query.trim();
      if (!query) {
        return [];
      }

      const isUuid = z.string().uuid().safeParse(query).success;
      const nameCondition = isUuid
        ? eq(organizations.id, query)
        : ilike(organizations.name, `%${escapeIlikePattern(query)}%`);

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
            nameCondition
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
