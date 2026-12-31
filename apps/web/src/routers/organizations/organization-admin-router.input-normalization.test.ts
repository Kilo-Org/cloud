import {
  GrantCreditInputSchema,
  OrganizationCreateInputSchema,
  OrganizationListInputSchema,
  SetParentOrganizationInputSchema,
  UpdateCreditExpiryInputSchema,
  UpdateFreeTrialEndAtInputSchema,
} from './organization-admin-router';

// UUIDs include hex letters a-f so case-insensitive normalization is observable.
const ORGANIZATION_ID = '00000000-0000-4000-8000-0000000000ab';
const PARENT_ORGANIZATION_ID = '00000000-0000-4000-8000-0000000000cd';
const MIXED_CASE_ORGANIZATION_ID = '00000000-0000-4000-8000-0000000000aB';
const MIXED_CASE_PARENT_ORGANIZATION_ID = '00000000-0000-4000-8000-0000000000cD';

describe('organization admin router input normalization', () => {
  it('normalizes uppercase organization UUIDs to lowercase', () => {
    expect(
      UpdateFreeTrialEndAtInputSchema.parse({
        organizationId: ORGANIZATION_ID.toUpperCase(),
        free_trial_end_at: null,
      })
    ).toEqual({
      organizationId: ORGANIZATION_ID,
      free_trial_end_at: null,
    });

    expect(
      GrantCreditInputSchema.parse({
        organizationId: ORGANIZATION_ID.toUpperCase(),
        amount_usd: 10,
      })
    ).toMatchObject({ organizationId: ORGANIZATION_ID });
  });

  it('normalizes mixed-case organization UUIDs to lowercase', () => {
    expect(
      UpdateFreeTrialEndAtInputSchema.parse({
        organizationId: MIXED_CASE_ORGANIZATION_ID,
        free_trial_end_at: null,
      })
    ).toEqual({
      organizationId: ORGANIZATION_ID,
      free_trial_end_at: null,
    });

    expect(
      GrantCreditInputSchema.parse({
        organizationId: MIXED_CASE_ORGANIZATION_ID,
        amount_usd: 10,
      })
    ).toMatchObject({ organizationId: ORGANIZATION_ID });
  });

  it('normalizes organization creation parent UUIDs to lowercase', () => {
    expect(
      OrganizationCreateInputSchema.parse({
        name: 'Acme',
        parentOrganizationId: MIXED_CASE_PARENT_ORGANIZATION_ID,
      })
    ).toEqual({
      name: 'Acme',
      parentOrganizationId: PARENT_ORGANIZATION_ID,
    });
  });

  it('normalizes mixed-case organization and parent organization UUIDs to lowercase', () => {
    expect(
      SetParentOrganizationInputSchema.parse({
        organizationId: MIXED_CASE_ORGANIZATION_ID,
        parentOrganizationId: MIXED_CASE_PARENT_ORGANIZATION_ID,
      })
    ).toEqual({
      organizationId: ORGANIZATION_ID,
      parentOrganizationId: PARENT_ORGANIZATION_ID,
    });
  });

  it('rejects non-UUID organization identifiers', () => {
    expect(() =>
      SetParentOrganizationInputSchema.parse({
        organizationId: 'not-a-uuid',
        parentOrganizationId: PARENT_ORGANIZATION_ID,
      })
    ).toThrow();
    expect(() =>
      GrantCreditInputSchema.parse({
        organizationId: 'not-a-uuid',
        amount_usd: 10,
      })
    ).toThrow();
    expect(() =>
      OrganizationCreateInputSchema.parse({
        name: 'Acme',
        parentOrganizationId: 'not-a-uuid',
      })
    ).toThrow();
  });

  it('accepts every organization sort field and rejects unknown sort fields', () => {
    for (const sortBy of [
      'name',
      'microdollars_used',
      'balance',
      'member_count',
      'plan',
      'kilo_pass_tier',
      'latest_stripe_status',
      'subscription_amount_usd',
    ]) {
      expect(OrganizationListInputSchema.parse({ sortBy }).sortBy).toBe(sortBy);
    }
    expect(() => OrganizationListInputSchema.parse({ sortBy: 'unknown_field' })).toThrow();
  });

  it('accepts canonical organization plans and clears the plan filter with an empty string', () => {
    for (const plan of ['enterprise', 'teams', '']) {
      expect(OrganizationListInputSchema.parse({ plan }).plan).toBe(plan);
    }
    expect(() => OrganizationListInputSchema.parse({ plan: 'free' })).toThrow();
  });

  it('normalizes UUIDs and validates expiry_date for UpdateCreditExpiryInputSchema', () => {
    const futureExpiry = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    expect(
      UpdateCreditExpiryInputSchema.parse({
        organizationId: MIXED_CASE_ORGANIZATION_ID,
        transactionId: MIXED_CASE_PARENT_ORGANIZATION_ID,
        expiry_date: futureExpiry,
        reason: '  Fix typo  ',
      })
    ).toEqual({
      organizationId: ORGANIZATION_ID,
      transactionId: PARENT_ORGANIZATION_ID,
      expiry_date: futureExpiry,
      reason: 'Fix typo',
    });

    expect(
      UpdateCreditExpiryInputSchema.parse({
        organizationId: ORGANIZATION_ID,
        transactionId: PARENT_ORGANIZATION_ID,
        expiry_date: null,
      })
    ).toEqual({
      organizationId: ORGANIZATION_ID,
      transactionId: PARENT_ORGANIZATION_ID,
      expiry_date: null,
    });

    expect(() =>
      UpdateCreditExpiryInputSchema.parse({
        organizationId: ORGANIZATION_ID,
        transactionId: PARENT_ORGANIZATION_ID,
        expiry_date: '2024-01-01T00:00:00.000Z',
      })
    ).toThrow('Expiry date must be in the future');

    expect(() =>
      UpdateCreditExpiryInputSchema.parse({
        organizationId: ORGANIZATION_ID,
        transactionId: 'not-a-uuid',
        expiry_date: null,
      })
    ).toThrow();
  });
});
