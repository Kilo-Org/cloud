import type { CreditCampaign } from '@kilocode/db/schema';
import * as z from 'zod';

/**
 * Pure client- and server-safe helpers for admin-managed credit
 * campaigns. Split from `credit-campaigns.ts` (which imports the DB
 * via `'server-only'`) so client components can pull the slug format
 * and callback parser without Turbopack tracing through the
 * server-only chain.
 */

export const CREDIT_CAMPAIGN_SLUG_FORMAT = /^[a-z0-9-]{5,40}$/;

export const CREDIT_CAMPAIGN_CATEGORY_PREFIX = 'c-';

export function credit_categoryForSlug(slug: string): string {
  return CREDIT_CAMPAIGN_CATEGORY_PREFIX + slug;
}

const CREDIT_CAMPAIGN_PATH_RE = /^\/c\/([a-z0-9-]+)\/?(?:[?#]|$)/;

/**
 * Canonical credit campaign validation fields shared by the tRPC router
 * and the admin form. Keeping the bounds, slug regex, whitespace check,
 * and end-date rules here prevents client and server validation from
 * drifting apart.
 */
const creditCampaignBaseFields = {
  slug: z
    .string()
    .regex(CREDIT_CAMPAIGN_SLUG_FORMAT, 'Slug must be 5-40 lowercase alphanumerics or hyphens'),
  amount_usd: z
    .number({ message: 'Enter an amount' })
    .min(0.01, 'Amount must be at least $0.01')
    .max(1000, 'Amount capped at $1000 to prevent typo disasters'),
  credit_expiry_hours: z
    .number()
    .int()
    .positive()
    .max(87_600, 'Credit expiry capped at 87,600 hours (~10 years)')
    .nullable(),
  // Base end-date shape without the future-only rule. Create adds the
  // refine on top; update preserves existing past values so admins can
  // touch other fields on a naturally-expired campaign.
  campaign_ends_at: z.string().datetime({ offset: true }).nullable(),
  total_redemptions_allowed: z
    .number({ message: 'Max redemptions is required' })
    .int()
    .positive('Must be at least 1')
    .max(1_000_000, 'Max redemptions capped at 1,000,000'),
  active: z.boolean(),
  description: z
    .string()
    .min(1, 'Notes are required')
    .max(1000)
    .refine(v => v.trim().length > 0, 'Notes cannot be whitespace-only'),
};

/**
 * Shared server input schema for creating a campaign. Matches the admin
 * form so client + server validation can't drift. Money is transported as
 * dollars to match the admin-facing mental model; the router converts to
 * microdollars at the storage boundary.
 */
export const createCampaignInputSchema = z.object({
  ...creditCampaignBaseFields,
  credit_expiry_hours: creditCampaignBaseFields.credit_expiry_hours
    .optional()
    .transform(v => v ?? null),
  campaign_ends_at: creditCampaignBaseFields.campaign_ends_at
    .optional()
    .refine(v => v == null || new Date(v).getTime() > Date.now(), {
      message: 'Campaign end date must be in the future',
    })
    .transform(v => v ?? null),
  active: creditCampaignBaseFields.active.default(true),
});

/**
 * Update schema omits `slug` (and therefore `credit_category`) because a
 * campaign's category is written into `credit_transactions` at grant
 * time. Changing it after redemptions exist orphans those rows from the cap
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
  amount_usd: creditCampaignBaseFields.amount_usd,
  credit_expiry_hours: creditCampaignBaseFields.credit_expiry_hours
    .optional()
    .transform(v => v ?? null),
  campaign_ends_at: creditCampaignBaseFields.campaign_ends_at.optional().transform(v => v ?? null),
  total_redemptions_allowed: creditCampaignBaseFields.total_redemptions_allowed,
  active: creditCampaignBaseFields.active.default(true),
  description: creditCampaignBaseFields.description,
});

/**
 * Form-side update schema: includes `slug` so the disabled input still
 * validates in the UI (callers drop it from the update payload), and keeps
 * past end dates valid for edits to expired campaigns.
 */
export const updateCampaignFormSchema = z.object(creditCampaignBaseFields);

export type CreateCampaignInput = z.infer<typeof createCampaignInputSchema>;
export type UpdateCampaignInput = z.infer<typeof updateCampaignInputSchema>;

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
