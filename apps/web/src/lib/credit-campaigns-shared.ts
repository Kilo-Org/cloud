import type { CreditCampaign } from '@kilocode/db/schema';
import * as z from 'zod';

/**
 * Pure client- and server-safe helpers for admin-managed credit
 * campaigns. Split from `credit-campaigns.ts` (which imports the DB
 * via `'server-only'`) so client components can pull the slug format
 * and callback parser without Turbopack tracing through the
 * server-only chain.
 */

export const CREDIT_CAMPAIGN_CATEGORY_PREFIX = 'c-';

export const CREDIT_CAMPAIGN_LIMITS = {
  slugMin: 5,
  slugMax: 40,
  amountUsdMin: 0.01,
  amountUsdMax: 1000,
  expiryHoursMax: 87_600,
  totalRedemptionsAllowedMax: 1_000_000,
  descriptionMax: 1000,
} as const;

export const CREDIT_CAMPAIGN_SLUG_FORMAT = new RegExp(
  `^[a-z0-9-]{${CREDIT_CAMPAIGN_LIMITS.slugMin},${CREDIT_CAMPAIGN_LIMITS.slugMax}}$`
);

export const CREDIT_CAMPAIGN_END_DATE_FUTURE_MESSAGE = 'Campaign end date must be in the future';

export function isCampaignEndDateInFuture(value: string | null | undefined): boolean {
  return value == null || new Date(value).getTime() > Date.now();
}

type CreditCampaignValidationMessages = {
  amountRequired?: string;
  amountMin?: string;
  amountMax?: string;
  expiryMax?: string;
  redemptionsRequired?: string;
  redemptionsMin?: string;
  redemptionsMax?: string;
  descriptionRequired?: string;
  descriptionBlank?: string;
};

export function createCreditCampaignFieldSchemas(messages: CreditCampaignValidationMessages = {}) {
  const numberOptions = (message?: string) => (message ? { message } : undefined);
  return {
    slug: z
      .string()
      .regex(
        CREDIT_CAMPAIGN_SLUG_FORMAT,
        `Slug must be ${CREDIT_CAMPAIGN_LIMITS.slugMin}-${CREDIT_CAMPAIGN_LIMITS.slugMax} lowercase alphanumerics or hyphens`
      ),
    amount_usd: z
      .number(numberOptions(messages.amountRequired))
      .min(CREDIT_CAMPAIGN_LIMITS.amountUsdMin, messages.amountMin)
      .max(CREDIT_CAMPAIGN_LIMITS.amountUsdMax, messages.amountMax),
    credit_expiry_hours: z
      .number()
      .int()
      .positive()
      .max(CREDIT_CAMPAIGN_LIMITS.expiryHoursMax, messages.expiryMax)
      .nullable(),
    // Base campaign_ends_at shape without the future-only refine. Create mode
    // adds the refine on top; edit mode preserves existing past values so
    // admins can touch other fields on a naturally-expired campaign.
    campaign_ends_at: z.string().datetime({ offset: true }).nullable(),
    total_redemptions_allowed: z
      .number(numberOptions(messages.redemptionsRequired))
      .int()
      .positive(messages.redemptionsMin)
      .max(CREDIT_CAMPAIGN_LIMITS.totalRedemptionsAllowedMax, messages.redemptionsMax),
    active: z.boolean(),
    description: z
      .string()
      .min(1, messages.descriptionRequired)
      .max(CREDIT_CAMPAIGN_LIMITS.descriptionMax)
      .refine(
        v => v.trim().length > 0,
        messages.descriptionBlank ?? 'Notes cannot be empty or whitespace-only'
      ),
  };
}

const serverCampaignFields = createCreditCampaignFieldSchemas();

/**
 * Shared input schema for create/update. Money is transported as dollars to
 * match the admin-facing mental model; we convert to microdollars at the
 * storage boundary.
 */
export const createCampaignInputSchema = z.object({
  slug: serverCampaignFields.slug,
  amount_usd: serverCampaignFields.amount_usd,
  credit_expiry_hours: serverCampaignFields.credit_expiry_hours.optional(),
  campaign_ends_at: serverCampaignFields.campaign_ends_at
    .optional()
    .refine(isCampaignEndDateInFuture, { message: CREDIT_CAMPAIGN_END_DATE_FUTURE_MESSAGE })
    .transform(v => v ?? null),
  total_redemptions_allowed: serverCampaignFields.total_redemptions_allowed,
  active: serverCampaignFields.active.default(true),
  description: serverCampaignFields.description,
});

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
export const updateCampaignInputSchema = z.object({
  id: z.number().int().positive(),
  amount_usd: serverCampaignFields.amount_usd,
  credit_expiry_hours: serverCampaignFields.credit_expiry_hours.optional(),
  campaign_ends_at: serverCampaignFields.campaign_ends_at.optional().transform(v => v ?? null),
  total_redemptions_allowed: serverCampaignFields.total_redemptions_allowed,
  active: serverCampaignFields.active.default(true),
  description: serverCampaignFields.description,
});

export type CreateCampaignInput = z.infer<typeof createCampaignInputSchema>;
export type UpdateCampaignInput = z.infer<typeof updateCampaignInputSchema>;

export function credit_categoryForSlug(slug: string): string {
  return CREDIT_CAMPAIGN_CATEGORY_PREFIX + slug;
}

const CREDIT_CAMPAIGN_PATH_RE = /^\/c\/([a-z0-9-]+)\/?(?:[?#]|$)/;

export function isCreditCampaignCallback(
  callbackPath: string | null | undefined
): { slug: string } | null {
  if (typeof callbackPath !== 'string' || callbackPath.length === 0) return null;
  const match = CREDIT_CAMPAIGN_PATH_RE.exec(callbackPath);
  if (!match) return null;
  const slug = match[1];
  if (!CREDIT_CAMPAIGN_SLUG_FORMAT.test(slug)) return null;
  return { slug };
}

export type CampaignEligibility =
  | { ok: true }
  | { ok: false; reason: 'inactive' | 'ended' | 'capped' };

export function isCampaignEligible(
  campaign: Pick<CreditCampaign, 'active' | 'campaign_ends_at' | 'total_redemptions_allowed'>,
  redemptionCount: number | null,
  now: Date = new Date()
): CampaignEligibility {
  if (!campaign.active) return { ok: false, reason: 'inactive' };
  if (campaign.campaign_ends_at && new Date(campaign.campaign_ends_at) <= now) {
    return { ok: false, reason: 'ended' };
  }
  if (redemptionCount !== null && redemptionCount >= campaign.total_redemptions_allowed) {
    return { ok: false, reason: 'capped' };
  }
  return { ok: true };
}
