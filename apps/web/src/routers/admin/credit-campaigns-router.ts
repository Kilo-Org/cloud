import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isUniqueViolation } from '@/lib/db-errors';
import { creditManagerProcedure } from '@/lib/trpc/admin-procedures';
import { invalidatePromoCapCache } from '@kilocode/web-shared/lib/promotionalCredits';
import {
  recordAdminAction,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  credit_campaigns,
  credit_transactions,
  kilocode_users,
  type CreditCampaign,
} from '@kilocode/db/schema';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { and, count, desc, eq } from 'drizzle-orm';
import {
  CREDIT_CAMPAIGN_SLUG_FORMAT,
  credit_categoryForSlug,
  getCampaignStats,
  isCreditCategoryCollision,
} from '@/lib/credit-campaigns';

/**
 * Shared input schema for create/update. Matches the form on the admin
 * UI (which imports these schemas via `z.infer`) so client + server
 * validation can't drift. Money is transported as dollars to match the
 * admin-facing mental model; we convert to microdollars at the
 * storage boundary.
 */
const campaignInputShape = {
  slug: z
    .string()
    .regex(CREDIT_CAMPAIGN_SLUG_FORMAT, 'Slug must be 5-40 lowercase alphanumerics or hyphens'),
  amount_usd: z.number().min(0.01).max(1000),
  credit_expiry_hours: z.number().int().positive().max(87_600).nullable().optional(),
  campaign_ends_at: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .optional()
    .refine(v => v == null || new Date(v).getTime() > Date.now(), {
      message: 'Campaign end date must be in the future',
    })
    .transform(v => v ?? null),
  total_redemptions_allowed: z.number().int().positive().max(1_000_000),
  active: z.boolean().default(true),
  description: z
    .string()
    .min(1)
    .max(1000)
    .refine(v => v.trim().length > 0, 'Notes cannot be empty or whitespace-only'),
};

export const createCampaignInputSchema = z.object(campaignInputShape);

/**
 * Update schema omits `slug` (and therefore `credit_category`) because a
 * campaign's category is written into `credit_transactions` at grant time.
 * Changing it after redemptions exist orphans those rows from the cap
 * counter and the admin stats, which would allow over-granting and hide
 * real spend. We make slug immutable rather than trying to migrate
 * historical `credit_transactions` rows to a new category.
 *
 * Also drops the future-only refine on `campaign_ends_at` — on update the
 * current value may already be in the past (a naturally-expired campaign)
 * and blocking edits would force admins to clear the date before touching
 * anything else.
 */
const campaignUpdateShape = {
  amount_usd: campaignInputShape.amount_usd,
  credit_expiry_hours: campaignInputShape.credit_expiry_hours,
  campaign_ends_at: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .optional()
    .transform(v => v ?? null),
  total_redemptions_allowed: campaignInputShape.total_redemptions_allowed,
  active: campaignInputShape.active,
  description: campaignInputShape.description,
};

export const updateCampaignInputSchema = z.object({
  id: z.number().int().positive(),
  ...campaignUpdateShape,
});

export type CreateCampaignInput = z.infer<typeof createCampaignInputSchema>;
export type UpdateCampaignInput = z.infer<typeof updateCampaignInputSchema>;

export type CampaignWithStats = CreditCampaign & {
  redemption_count: number;
  total_dollars: number;
  last_redemption_at: string | null;
};

function toMicrodollars(amount_usd: number): number {
  return Math.round(amount_usd * 1_000_000);
}

/**
 * Audit metadata for a campaign write. Campaigns are not users or
 * organizations, so the audit entry carries no typed target and keeps the
 * identifying fields here instead — the same shape create, update and
 * setActive record, so the audit log reads consistently regardless of which
 * mutation changed the row.
 */
function campaignAuditMetadata(campaign: CreditCampaign): Record<string, unknown> {
  return {
    campaignId: campaign.id,
    slug: campaign.slug,
    amountUsd: Number(campaign.amount_microdollars) / 1_000_000,
    totalRedemptionsAllowed: campaign.total_redemptions_allowed,
    creditExpiryHours: campaign.credit_expiry_hours,
    campaignEndsAt: campaign.campaign_ends_at,
    active: campaign.active,
  };
}

/**
 * Billing-relevant fields an update can change, in the order the audit log
 * lists them. `description` is an operator note rather than a credit-amount
 * field, and the audit table stores metadata verbatim, so note text stays out
 * of the delta; the entry itself still records that the campaign was updated.
 */
const mutableCampaignFields = [
  'amount_microdollars',
  'credit_expiry_hours',
  'campaign_ends_at',
  'total_redemptions_allowed',
  'active',
] as const;

function changedCampaignFields(previous: CreditCampaign, next: CreditCampaign): string[] {
  return mutableCampaignFields.filter(field => previous[field] !== next[field]);
}

export const creditCampaignsRouter = createTRPCRouter({
  /**
   * List all campaigns alongside per-campaign stats. Stats query is
   * scoped to the known campaign credit_categories (IN-list) so it
   * stays fast even as credit_transactions grows — the slow firehose
   * on /admin/credit-categories groups the whole table, which this
   * view intentionally avoids.
   */
  list: adminProcedure.query(async (): Promise<CampaignWithStats[]> => {
    const campaigns = await db
      .select()
      .from(credit_campaigns)
      .orderBy(desc(credit_campaigns.created_at));

    const categories = campaigns.map(c => c.credit_category);
    const stats = await getCampaignStats(categories);

    return campaigns.map(c => {
      const s = stats.get(c.credit_category);
      return {
        ...c,
        redemption_count: s?.redemption_count ?? 0,
        total_dollars: s?.total_dollars ?? 0,
        last_redemption_at: s?.last_redemption_at ?? null,
      };
    });
  }),

  /**
   * Single-campaign lookup for the edit view.
   */
  get: adminProcedure
    .input(z.object({ id: z.number().int().positive() }))
    .query(async ({ input }): Promise<CreditCampaign> => {
      const rows = await db
        .select()
        .from(credit_campaigns)
        .where(eq(credit_campaigns.id, input.id))
        .limit(1);
      const row = rows[0];
      if (!row) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found' });
      }
      return row;
    }),

  create: creditManagerProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['credit_campaign.create'] } })
    .input(createCampaignInputSchema)
    .mutation(async ({ input, ctx }): Promise<CreditCampaign> => {
      const credit_category = credit_categoryForSlug(input.slug);

      // Keep the DB-managed and TS-defined category namespaces
      // disjoint. A collision here would mean existing TS-driven grant
      // paths and our new DB-driven path both fire on the same
      // `credit_category`, which the per-user unique index is not
      // designed to arbitrate.
      if (await isCreditCategoryCollision(credit_category)) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `Slug collides with an existing built-in category: ${credit_category}`,
        });
      }

      try {
        const [row] = await db
          .insert(credit_campaigns)
          .values({
            slug: input.slug,
            credit_category,
            amount_microdollars: toMicrodollars(input.amount_usd),
            credit_expiry_hours: input.credit_expiry_hours ?? null,
            campaign_ends_at: input.campaign_ends_at ?? null,
            total_redemptions_allowed: input.total_redemptions_allowed,
            active: input.active,
            description: input.description,
            created_by_kilo_user_id: ctx.user.id,
          })
          .returning();
        await recordAdminAction(ctx, {
          action: 'credit_campaign.create',
          target: null,
          message: `Created credit campaign ${row.slug}`,
          metadata: campaignAuditMetadata(row),
        });
        return row;
      } catch (error) {
        // Drizzle wraps the pg error in a `DrizzleQueryError`; the
        // original pg error (with code 23505 for unique violations)
        // lives on the `.cause` property. Check both the wrapper and
        // the cause.
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A campaign with this slug already exists',
          });
        }
        throw error;
      }
    }),

  update: creditManagerProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['credit_campaign.update'] } })
    .input(updateCampaignInputSchema)
    .mutation(async ({ input, ctx }): Promise<CreditCampaign> => {
      setAdminAuditTarget({ type: 'credit_campaign', id: String(input.id) });
      // slug + credit_category are deliberately excluded from the SET —
      // they're immutable after create to keep historical credit_transactions
      // rows tied to a stable category. See updateCampaignInputSchema.
      //
      // The previous row is read under a row lock so the audit entry can
      // list which fields changed; the UPDATE then writes the single targeted
      // row and RETURNING gives the authoritative post-update state. A missing
      // row means the campaign was deleted concurrently — treat as NOT_FOUND
      // rather than silently inserting.
      const { previous, row } = await db.transaction(async tx => {
        const [existing] = await tx
          .select()
          .from(credit_campaigns)
          .where(eq(credit_campaigns.id, input.id))
          .limit(1)
          .for('update');
        if (!existing) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found' });
        }

        const [updated] = await tx
          .update(credit_campaigns)
          .set({
            amount_microdollars: toMicrodollars(input.amount_usd),
            credit_expiry_hours: input.credit_expiry_hours ?? null,
            campaign_ends_at: input.campaign_ends_at ?? null,
            total_redemptions_allowed: input.total_redemptions_allowed,
            active: input.active,
            description: input.description,
            updated_at: new Date().toISOString(),
          })
          .where(eq(credit_campaigns.id, existing.id))
          .returning();
        if (!updated) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found' });
        }
        return { previous: existing, row: updated };
      });
      invalidatePromoCapCache(row.credit_category);
      await recordAdminAction(ctx, {
        action: 'credit_campaign.update',
        target: null,
        message: `Updated credit campaign ${row.slug}`,
        metadata: {
          ...campaignAuditMetadata(row),
          changedFields: changedCampaignFields(previous, row),
          previous: campaignAuditMetadata(previous),
        },
      });
      return row;
    }),

  setActive: creditManagerProcedure
    .meta({ adminAudit: { kind: 'handler', actions: ['credit_campaign.set_active'] } })
    .input(z.object({ id: z.number().int().positive(), active: z.boolean() }))
    .mutation(async ({ input, ctx }): Promise<CreditCampaign> => {
      setAdminAuditTarget({ type: 'credit_campaign', id: String(input.id) });
      const [row] = await db
        .update(credit_campaigns)
        .set({ active: input.active, updated_at: new Date().toISOString() })
        .where(eq(credit_campaigns.id, input.id))
        .returning();
      if (!row) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found' });
      }
      await recordAdminAction(ctx, {
        action: 'credit_campaign.set_active',
        target: null,
        message: row.active
          ? `Activated credit campaign ${row.slug}`
          : `Deactivated credit campaign ${row.slug}`,
        metadata: campaignAuditMetadata(row),
      });
      return row;
    }),

  /**
   * Paginated list of users who redeemed a specific campaign. Scoped
   * to the campaign's `credit_category` so the query uses the existing
   * index on `credit_transactions(credit_category)`.
   */
  getRedemptions: adminProcedure
    .input(
      z.object({
        id: z.number().int().positive(),
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
      })
    )
    .query(async ({ input }) => {
      const [campaign] = await db
        .select({ credit_category: credit_campaigns.credit_category })
        .from(credit_campaigns)
        .where(eq(credit_campaigns.id, input.id))
        .limit(1);
      if (!campaign) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found' });
      }

      // Only expose fields the admin UI renders. Email is included
      // intentionally (admins need a way to identify who redeemed);
      // no full user row — minimal API responses rule.
      const rows = await db
        .select({
          transaction_id: credit_transactions.id,
          kilo_user_id: credit_transactions.kilo_user_id,
          user_email: kilocode_users.google_user_email,
          amount_microdollars: credit_transactions.amount_microdollars,
          created_at: credit_transactions.created_at,
          expiry_date: credit_transactions.expiry_date,
        })
        .from(credit_transactions)
        .innerJoin(kilocode_users, eq(credit_transactions.kilo_user_id, kilocode_users.id))
        .where(
          and(
            eq(credit_transactions.credit_category, campaign.credit_category),
            // Exclude expiration "negative transaction" rows that share
            // the same credit_category but represent a debit, not a
            // user-facing redemption. The original row is what admins
            // expect to see in the redemption list.
            eq(credit_transactions.is_free, true)
          )
        )
        .orderBy(desc(credit_transactions.created_at))
        .limit(input.limit)
        .offset(input.offset);

      // Return `total` alongside `rows` so the UI can render page
      // navigation ("showing X of Y") without a second round-trip. A
      // separate COUNT(*) query is cleaner than a window function here:
      // the index scan is identical and drizzle's type inference stays
      // simple.
      const [totalRow] = await db
        .select({ n: count() })
        .from(credit_transactions)
        .where(
          and(
            eq(credit_transactions.credit_category, campaign.credit_category),
            eq(credit_transactions.is_free, true)
          )
        );

      return { rows, total: totalRow?.n ?? 0 };
    }),
});
