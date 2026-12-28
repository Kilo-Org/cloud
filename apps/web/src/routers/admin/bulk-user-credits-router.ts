import { creditManagerProcedure } from '@/lib/trpc/admin-procedures';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { kilocode_users } from '@kilocode/db/schema';
import * as z from 'zod';
import { inArray } from 'drizzle-orm';
import { grantBulkPersonalCreditsForCategoryConfig } from '@kilocode/web-shared/lib/promotionalCredits';
import { getPromoCreditCategory } from '@kilocode/web-shared/lib/promoCreditCategories';
import { invalidateCreditCategoryStatsCache } from '@/lib/admin/credit-category-stats';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import type { PromoCreditCategoryConfig } from '@kilocode/web-shared/lib/PromoCreditCategoryConfig';
import {
  adminAuditErrorCode,
  recordAdminActions,
  userActionTarget,
  type AdminActionEntry,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

const BulkUserCreditsInputSchema = z.object({
  emails: z.array(z.string().email()).max(1000),
  amountUsd: z.number().positive(),
  expirationDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be in YYYY-MM-DD format')
    .refine(
      dateStr => {
        const date = new Date(dateStr);
        return !isNaN(date.getTime());
      },
      { message: 'Invalid date' }
    )
    .refine(
      dateStr => {
        const time = new Date(dateStr).getTime();
        // An unparseable value is already reported as an invalid date above.
        if (isNaN(time)) return true;
        // A YYYY-MM-DD date is interpreted as midnight UTC, so a same-day
        // expiry is still an instant in the past and must be refused.
        return time > Date.now();
      },
      { message: 'Expiration date must be in the future' }
    )
    .optional(),
  description: z.string().optional(),
});

type MatchedUser = {
  email: string;
  userId: string;
  userName: string | null;
};

type UnmatchedEmail = {
  email: string;
};

type MatchUsersResult = {
  matched: MatchedUser[];
  unmatched: UnmatchedEmail[];
};

type BulkCreditResult = {
  email: string;
  userId: string;
  success: boolean;
  error?: string;
};

const BULK_GRANT_CATEGORY = 'admin-bulk-grant';

type BulkGrantOutcome = {
  result: BulkCreditResult;
  audit: AdminActionEntry;
};

export const bulkUserCreditsRouter = createTRPCRouter({
  /**
   * Match a list of emails to existing Kilo user accounts.
   * Returns matched users and unmatched emails.
   */
  matchUsers: adminProcedure
    .meta({
      adminAudit: {
        kind: 'exempt',
        reason: 'mutation-typed read: matches emails to user accounts and writes nothing',
      },
    })
    .input(z.object({ emails: z.array(z.string().email()).max(1000) }))
    .mutation(async ({ input }): Promise<MatchUsersResult> => {
      const { emails } = input;

      if (emails.length === 0) {
        return { matched: [], unmatched: [] };
      }

      // Normalize emails to lowercase and deduplicate
      const normalizedEmails = [...new Set(emails.map(e => e.toLowerCase()))];

      // Find all users with matching emails
      const users = await db
        .select({
          id: kilocode_users.id,
          email: kilocode_users.google_user_email,
          name: kilocode_users.google_user_name,
        })
        .from(kilocode_users)
        .where(inArray(kilocode_users.google_user_email, normalizedEmails));

      // Create a map of email -> user for quick lookup
      const usersByEmail = new Map(users.map(u => [u.email.toLowerCase(), u]));

      const matched: MatchedUser[] = [];
      const unmatched: UnmatchedEmail[] = [];

      for (const email of normalizedEmails) {
        const user = usersByEmail.get(email);
        if (user) {
          matched.push({
            email: user.email,
            userId: user.id,
            userName: user.name,
          });
        } else {
          unmatched.push({ email });
        }
      }

      return { matched, unmatched };
    }),

  /**
   * Grant credits to multiple users at once.
   * Uses the standard credit granting function for each user.
   */
  grantBulkCredits: creditManagerProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['credits.bulk_grant'] } })
    .input(BulkUserCreditsInputSchema)
    .mutation(async ({ input, ctx }): Promise<BulkCreditResult[]> => {
      const { emails, amountUsd, expirationDate, description } = input;
      const metadata = { amountUsd, expirationDate: expirationDate ?? null };
      // One row per requested address, in request order. A failed row names the
      // account when one matched and a stable code; never the address or the
      // error message.
      function failureOutcome(result: BulkCreditResult, errorCode: string): BulkGrantOutcome {
        return {
          result,
          audit: {
            action: 'credits.bulk_grant',
            outcome: 'failure',
            errorCode,
            target: result.userId ? userActionTarget(result.userId) : null,
            message: 'Failed to grant credits in bulk',
            metadata,
          },
        };
      }

      // Normalize emails and deduplicate to prevent double-crediting
      const normalizedEmails = [...new Set(emails.map(e => e.toLowerCase()))];

      // Fetch all users at once, skipping the query when there are no addresses.
      const users =
        normalizedEmails.length === 0
          ? []
          : await db
              .select({
                id: kilocode_users.id,
                google_user_email: kilocode_users.google_user_email,
                blocked_at: kilocode_users.blocked_at,
                blocked_reason: kilocode_users.blocked_reason,
              })
              .from(kilocode_users)
              .where(inArray(kilocode_users.google_user_email, normalizedEmails));

      const usersByEmail = new Map(users.map(u => [u.google_user_email.toLowerCase(), u]));

      const outcomes: (BulkGrantOutcome | undefined)[] = new Array(normalizedEmails.length);
      const eligible: { index: number; email: string; user: (typeof users)[number] }[] = [];

      for (const [index, email] of normalizedEmails.entries()) {
        const user = usersByEmail.get(email);

        if (!user) {
          outcomes[index] = failureOutcome(
            { email, userId: '', success: false, error: 'User not found' },
            'user_not_found'
          );
          continue;
        }

        if (isBlockedAccount(user)) {
          outcomes[index] = failureOutcome(
            { email, userId: user.id, success: false, error: 'User is blocked' },
            'user_blocked'
          );
          continue;
        }

        eligible.push({ index, email, user });
      }

      if (eligible.length > 0) {
        let resolvedPromotion: PromoCreditCategoryConfig | undefined = undefined;
        let lookupError: unknown;
        try {
          resolvedPromotion = await getPromoCreditCategory(BULK_GRANT_CATEGORY);
        } catch (error) {
          lookupError = error;
        }

        if (!resolvedPromotion) {
          for (const { index, email, user } of eligible) {
            outcomes[index] = lookupError
              ? failureOutcome(
                  {
                    email,
                    userId: user.id,
                    success: false,
                    error: lookupError instanceof Error ? lookupError.message : 'Unknown error',
                  },
                  adminAuditErrorCode(lookupError)
                )
              : failureOutcome(
                  {
                    email,
                    userId: user.id,
                    success: false,
                    error: `Category ${BULK_GRANT_CATEGORY} not found`,
                  },
                  'grant_refused'
                );
          }
        } else {
          const promotion = resolvedPromotion;
          const options = {
            credit_category: BULK_GRANT_CATEGORY,
            counts_as_selfservice: false,
            amount_usd: amountUsd,
            description: description || undefined,
            credit_expiry_date: expirationDate ? new Date(expirationDate) : undefined,
            created_by_kilo_user_id: ctx.user.id,
          };
          let creditResults: Awaited<ReturnType<typeof grantBulkPersonalCreditsForCategoryConfig>>;
          try {
            creditResults = await grantBulkPersonalCreditsForCategoryConfig(
              eligible.map(({ user }) => user),
              options,
              promotion
            );
          } catch (error) {
            creditResults = eligible.map(() => ({
              success: false as const,
              message: error instanceof Error ? error.message : 'Unknown error',
              errorCode: adminAuditErrorCode(error),
            }));
          }

          if (creditResults.some(result => result.success)) {
            invalidateCreditCategoryStatsCache(BULK_GRANT_CATEGORY);
          }

          for (const [position, { index, email, user }] of eligible.entries()) {
            const creditResult = creditResults[position];
            if (!creditResult) {
              outcomes[index] = failureOutcome(
                {
                  email,
                  userId: user.id,
                  success: false,
                  error: 'Unknown error',
                },
                'grant_refused'
              );
            } else if (creditResult.success) {
              outcomes[index] = {
                result: { email, userId: user.id, success: true },
                audit: {
                  action: 'credits.bulk_grant',
                  target: userActionTarget(user.id),
                  message: 'Granted credits in bulk',
                  metadata,
                },
              };
            } else {
              outcomes[index] = failureOutcome(
                { email, userId: user.id, success: false, error: creditResult.message },
                creditResult.errorCode ?? 'grant_refused'
              );
            }
          }
        }
      }

      const completed = outcomes.filter(
        (outcome): outcome is BulkGrantOutcome => outcome !== undefined
      );
      const results = completed.map(outcome => outcome.result);
      const auditEntries = completed.map(outcome => outcome.audit);

      await recordAdminActions(
        ctx,
        auditEntries.length > 0
          ? auditEntries
          : [
              {
                action: 'credits.bulk_grant',
                target: null,
                message: 'Granted no credits in bulk',
                metadata: { ...metadata, requestedCount: 0 },
              },
            ]
      );

      return results;
    }),
});
