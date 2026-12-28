/**
 * Unit tests for the helpers in credit-campaigns.ts. Pins the
 * monetary attribution decision for admin-managed URL campaigns:
 * which `/c/<slug>` callback paths qualify, which campaigns are
 * eligible to grant at signup, and which fields grant failures report.
 * DB-integrated lookup helpers are exercised in integration tests
 * elsewhere.
 */

import {
  CREDIT_CAMPAIGN_LIMITS,
  CREDIT_CAMPAIGN_SLUG_FORMAT,
  createCampaignInputSchema,
  createCreditCampaignFieldSchemas,
  credit_categoryForSlug,
  grantCreditCampaignBonus,
  isCampaignEligible,
  isCampaignEndDateInFuture,
  isCreditCampaignCallback,
  updateCampaignInputSchema,
} from './credit-campaigns';

const mockLimit = jest.fn();
const mockWhere = jest.fn();
const mockFrom = jest.fn();
const mockSelect = jest.fn();
const mockGrant = jest.fn();
const mockCapture = jest.fn();

jest.mock('server-only', () => ({}));
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCapture(...args),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: (...args: unknown[]) => mockSelect(...args) },
}));
jest.mock('@kilocode/web-shared/lib/promotionalCredits', () => ({
  GRANT_MSG_ALREADY_APPLIED: 'already applied',
  GRANT_MSG_CAP_REACHED: 'cap reached',
  grantCreditForCategoryConfig: (...args: unknown[]) => mockGrant(...args),
}));
jest.mock('@kilocode/web-shared/lib/promoCreditCategories', () => ({
  getPromoCreditCategory: jest.fn(),
}));

describe('CREDIT_CAMPAIGN_SLUG_FORMAT', () => {
  it('accepts 5-40 chars of lowercase alphanumerics and hyphens', () => {
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('summit')).toBe(true);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('podcast-q1')).toBe(true);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('abc12')).toBe(true);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('a'.repeat(40))).toBe(true);
  });

  it('rejects under 5 chars (modest brute-force deterrent)', () => {
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('abcd')).toBe(false);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('a')).toBe(false);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('')).toBe(false);
  });

  it('rejects over 40 chars', () => {
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('a'.repeat(41))).toBe(false);
  });

  it('rejects uppercase, underscores, and other punctuation', () => {
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('Summit')).toBe(false);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('my_slug')).toBe(false);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('my.slug')).toBe(false);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('my slug')).toBe(false);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('my/slug')).toBe(false);
  });

  it('derives its bounds from CREDIT_CAMPAIGN_LIMITS', () => {
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('a'.repeat(CREDIT_CAMPAIGN_LIMITS.slugMin - 1))).toBe(
      false
    );
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('a'.repeat(CREDIT_CAMPAIGN_LIMITS.slugMin))).toBe(true);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('a'.repeat(CREDIT_CAMPAIGN_LIMITS.slugMax))).toBe(true);
    expect(CREDIT_CAMPAIGN_SLUG_FORMAT.test('a'.repeat(CREDIT_CAMPAIGN_LIMITS.slugMax + 1))).toBe(
      false
    );

    const result = createCreditCampaignFieldSchemas().slug.safeParse(
      'a'.repeat(CREDIT_CAMPAIGN_LIMITS.slugMax + 1)
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toContain(
        `${CREDIT_CAMPAIGN_LIMITS.slugMin}-${CREDIT_CAMPAIGN_LIMITS.slugMax}`
      );
    }
  });
});

describe('credit_categoryForSlug', () => {
  it('prefixes with c- to segregate DB-managed campaigns from TS categories', () => {
    expect(credit_categoryForSlug('summit')).toBe('c-summit');
    expect(credit_categoryForSlug('podcast-q1')).toBe('c-podcast-q1');
  });
});

describe('isCreditCampaignCallback', () => {
  describe('positive cases — attributes to a credit campaign', () => {
    it('matches /c/<slug> with a simple slug', () => {
      expect(isCreditCampaignCallback('/c/summit')).toEqual({ slug: 'summit' });
    });

    it('matches slugs with internal hyphens and digits', () => {
      expect(isCreditCampaignCallback('/c/podcast-q1-2026')).toEqual({ slug: 'podcast-q1-2026' });
    });

    it('matches with a trailing slash', () => {
      expect(isCreditCampaignCallback('/c/summit/')).toEqual({ slug: 'summit' });
    });

    it('matches when a query string follows', () => {
      expect(isCreditCampaignCallback('/c/summit?utm_source=newsletter')).toEqual({
        slug: 'summit',
      });
    });

    it('matches when a fragment follows', () => {
      expect(isCreditCampaignCallback('/c/summit#anchor')).toEqual({ slug: 'summit' });
    });
  });

  describe('negative cases — must not attribute', () => {
    it('rejects null, undefined, and empty string', () => {
      expect(isCreditCampaignCallback(null)).toBeNull();
      expect(isCreditCampaignCallback(undefined)).toBeNull();
      expect(isCreditCampaignCallback('')).toBeNull();
    });

    it('rejects a bare /c/ with no slug', () => {
      expect(isCreditCampaignCallback('/c/')).toBeNull();
      expect(isCreditCampaignCallback('/c')).toBeNull();
    });

    it('rejects slugs shorter than 5 chars', () => {
      expect(isCreditCampaignCallback('/c/abc')).toBeNull();
      expect(isCreditCampaignCallback('/c/a')).toBeNull();
    });

    it('rejects /c-fake/<slug> (prefix-match sibling attack)', () => {
      // Defense against the same naive-prefix-match bug class the
      // openclaw-advisor bonus-guard fix addresses. A sibling path
      // that shares the `/c` prefix must not qualify.
      expect(isCreditCampaignCallback('/c-fake/summit')).toBeNull();
      expect(isCreditCampaignCallback('/campaign/summit')).toBeNull();
      expect(isCreditCampaignCallback('/cc/summit')).toBeNull();
    });

    it('rejects /c/<slug> followed by extra path segments', () => {
      // `/c/summit/extra` is not one of our canonical URLs. We only
      // ever generate `/c/<slug>` (optionally with trailing slash or
      // query). Rejecting residual segments keeps the attribution
      // surface tight: no "/c/summit/anything-else" variants can
      // sneak into bonus eligibility.
      expect(isCreditCampaignCallback('/c/summit/extra')).toBeNull();
      expect(isCreditCampaignCallback('/c/summit/extra/more')).toBeNull();
    });

    it('rejects slugs with invalid characters', () => {
      expect(isCreditCampaignCallback('/c/Summit')).toBeNull();
      expect(isCreditCampaignCallback('/c/my_slug')).toBeNull();
      expect(isCreditCampaignCallback('/c/my.slug')).toBeNull();
    });

    it('rejects other product entry points', () => {
      expect(isCreditCampaignCallback('/openclaw-advisor?code=ABCD')).toBeNull();
      expect(isCreditCampaignCallback('/claw')).toBeNull();
      expect(isCreditCampaignCallback('/install')).toBeNull();
    });
  });
});

describe('isCampaignEligible', () => {
  // Sentinel "effectively uncapped" value so tests of the active/ended
  // branches don't accidentally trip the cap branch. The column is NOT
  // NULL in the DB, so tests must pass a number — this matches the real
  // runtime type of CreditCampaign.total_redemptions_allowed.
  const baseCampaign = {
    active: true,
    campaign_ends_at: null,
    total_redemptions_allowed: 1_000_000,
  };

  describe('ok', () => {
    it('is eligible when active, no end date, redemptions well below cap', () => {
      expect(isCampaignEligible(baseCampaign, 0)).toEqual({ ok: true });
    });

    it('is eligible when campaign_ends_at is in the future', () => {
      const future = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      expect(isCampaignEligible({ ...baseCampaign, campaign_ends_at: future }, 0)).toEqual({
        ok: true,
      });
    });

    it('is eligible when redemptions are below the cap', () => {
      expect(isCampaignEligible({ ...baseCampaign, total_redemptions_allowed: 10 }, 9)).toEqual({
        ok: true,
      });
    });

    it('skips only the cap check when redemptionCount is null', () => {
      expect(isCampaignEligible({ ...baseCampaign, total_redemptions_allowed: 0 }, null)).toEqual({
        ok: true,
      });
    });
  });

  describe('not ok', () => {
    it('returns inactive when active=false', () => {
      expect(isCampaignEligible({ ...baseCampaign, active: false }, 0)).toEqual({
        ok: false,
        reason: 'inactive',
      });
    });

    it('returns ended when campaign_ends_at is in the past', () => {
      const past = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      expect(isCampaignEligible({ ...baseCampaign, campaign_ends_at: past }, 0)).toEqual({
        ok: false,
        reason: 'ended',
      });
    });

    it('returns ended when campaign_ends_at equals now (boundary is inclusive-past)', () => {
      const now = new Date();
      expect(
        isCampaignEligible({ ...baseCampaign, campaign_ends_at: now.toISOString() }, 0, now)
      ).toEqual({ ok: false, reason: 'ended' });
    });

    it('still returns inactive and ended when redemptionCount is null', () => {
      const past = new Date(Date.now() - 1000).toISOString();
      expect(
        isCampaignEligible(
          { active: false, campaign_ends_at: past, total_redemptions_allowed: 1 },
          null
        )
      ).toEqual({ ok: false, reason: 'inactive' });
      expect(
        isCampaignEligible(
          { active: true, campaign_ends_at: past, total_redemptions_allowed: 1 },
          null
        )
      ).toEqual({ ok: false, reason: 'ended' });
    });

    it('returns capped when redemption count equals the cap', () => {
      expect(isCampaignEligible({ ...baseCampaign, total_redemptions_allowed: 10 }, 10)).toEqual({
        ok: false,
        reason: 'capped',
      });
    });

    it('returns capped when redemption count exceeds the cap', () => {
      expect(isCampaignEligible({ ...baseCampaign, total_redemptions_allowed: 10 }, 100)).toEqual({
        ok: false,
        reason: 'capped',
      });
    });

    it('inactive takes precedence over ended and capped', () => {
      // Stable ordering across reasons: caller shows the one reason
      // string back to the user. `inactive` wins because it's the most
      // specific admin action; `ended` / `capped` are passive.
      const past = new Date(Date.now() - 1000).toISOString();
      expect(
        isCampaignEligible(
          {
            active: false,
            campaign_ends_at: past,
            total_redemptions_allowed: 1,
          },
          100
        )
      ).toEqual({ ok: false, reason: 'inactive' });
    });
  });
});

describe('grantCreditCampaignBonus error reporting', () => {
  const CANARY_EMAIL = 'canary-pii-leak@example.invalid';
  const user = {
    id: 'user-canary-1',
    google_user_email: CANARY_EMAIL,
  } as Parameters<typeof grantCreditCampaignBonus>[0];
  const campaign = {
    slug: 'summit',
    credit_category: 'c-summit',
    amount_microdollars: 5_000_000,
    credit_expiry_hours: null,
    total_redemptions_allowed: 100,
    campaign_ends_at: null,
    active: true,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSelect.mockReturnValue({ from: mockFrom });
    mockFrom.mockReturnValue({ where: mockWhere });
    mockWhere.mockReturnValue({ limit: mockLimit });
  });

  it('does not attach the user email when a grant fails unexpectedly', async () => {
    mockLimit.mockResolvedValue([campaign]);
    mockGrant.mockResolvedValue({ success: false, message: 'unexpected grant failure' });

    const result = await grantCreditCampaignBonus(user, campaign.slug);

    expect(result).toEqual({ granted: false, reason: 'error' });
    expect(mockCapture).toHaveBeenCalledTimes(1);
    const [error, options] = mockCapture.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(options)).not.toContain(CANARY_EMAIL);
    expect(options).toMatchObject({
      tags: { source: 'credit_campaign_grant_fail', slug: campaign.slug },
      extra: { userId: user.id },
    });
  });

  it('does not attach the user email when the grant path throws', async () => {
    mockLimit.mockRejectedValue(new Error('database unavailable'));

    const result = await grantCreditCampaignBonus(user, campaign.slug);

    expect(result).toEqual({ granted: false, reason: 'error' });
    expect(mockCapture).toHaveBeenCalledTimes(1);
    const [error, options] = mockCapture.mock.calls[0];
    expect(error).toBeInstanceOf(Error);
    expect(JSON.stringify(options)).not.toContain(CANARY_EMAIL);
    expect(options).toMatchObject({
      tags: { source: 'credit_campaign_grant', slug: campaign.slug },
      extra: { userId: user.id },
    });
  });
});

describe('credit campaign validation schemas', () => {
  const validCreate = {
    slug: 'summit-2026',
    amount_usd: 5,
    credit_expiry_hours: 48,
    campaign_ends_at: '2099-01-01T00:00:00.000Z',
    total_redemptions_allowed: 100,
    active: true,
    description: 'Signup bonus for the summit',
  };

  it('isCampaignEndDateInFuture accepts nullish and future dates and rejects past dates', () => {
    expect(isCampaignEndDateInFuture(null)).toBe(true);
    expect(isCampaignEndDateInFuture(undefined)).toBe(true);
    expect(isCampaignEndDateInFuture('2099-01-01T00:00:00.000Z')).toBe(true);
    expect(isCampaignEndDateInFuture('2000-01-01T00:00:00.000Z')).toBe(false);
  });

  it('create schema defaults active to true and preserves nullable field omission/null semantics', () => {
    const parsed = createCampaignInputSchema.parse({
      slug: 'summit-2026',
      amount_usd: 5,
      total_redemptions_allowed: 100,
      description: 'Signup bonus for the summit',
    });
    expect(parsed).toEqual({
      slug: 'summit-2026',
      amount_usd: 5,
      campaign_ends_at: null,
      total_redemptions_allowed: 100,
      active: true,
      description: 'Signup bonus for the summit',
    });
    expect(parsed.credit_expiry_hours).toBeUndefined();
    expect(
      createCampaignInputSchema.parse({ ...validCreate, credit_expiry_hours: null })
        .credit_expiry_hours
    ).toBeNull();
  });

  it('create schema rejects past end dates while update schema accepts them', () => {
    const pastCreate = { ...validCreate, campaign_ends_at: '2000-01-01T00:00:00.000Z' };
    expect(createCampaignInputSchema.safeParse(pastCreate).success).toBe(false);
    expect(updateCampaignInputSchema.safeParse({ id: 1, ...pastCreate }).success).toBe(true);
  });

  it('update schema omits slug, normalizes campaign end date, and defaults active to true', () => {
    const parsed = updateCampaignInputSchema.parse({
      id: 1,
      slug: 'ignored-slug',
      amount_usd: 5,
      total_redemptions_allowed: 100,
      description: 'Signup bonus for the summit',
    });
    expect(parsed).toEqual({
      id: 1,
      amount_usd: 5,
      campaign_ends_at: null,
      total_redemptions_allowed: 100,
      active: true,
      description: 'Signup bonus for the summit',
    });
    expect(parsed.credit_expiry_hours).toBeUndefined();
    expect(parsed).not.toHaveProperty('slug');
  });

  it('enforces canonical field bounds and non-whitespace description', () => {
    const parse = (overrides: Partial<typeof validCreate>) =>
      createCampaignInputSchema.safeParse({ ...validCreate, ...overrides }).success;

    expect(parse({ slug: 'abcd' })).toBe(false);
    expect(parse({ slug: 'abcde' })).toBe(true);

    expect(parse({ amount_usd: 0.01 })).toBe(true);
    expect(parse({ amount_usd: 0.009 })).toBe(false);
    expect(parse({ amount_usd: 1000 })).toBe(true);
    expect(parse({ amount_usd: 1000.01 })).toBe(false);

    expect(parse({ credit_expiry_hours: 87_600 })).toBe(true);
    expect(parse({ credit_expiry_hours: 87_601 })).toBe(false);
    expect(parse({ credit_expiry_hours: 0 })).toBe(false);

    expect(parse({ total_redemptions_allowed: 1 })).toBe(true);
    expect(parse({ total_redemptions_allowed: 1_000_000 })).toBe(true);
    expect(parse({ total_redemptions_allowed: 1_000_001 })).toBe(false);

    expect(parse({ description: 'x'.repeat(1000) })).toBe(true);
    expect(parse({ description: 'x'.repeat(1001) })).toBe(false);
    expect(parse({ description: '   ' })).toBe(false);
  });
});
