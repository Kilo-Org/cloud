import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import type * as KiloPassEnumsModule from '@kilocode/web-shared/lib/kilo-pass/enums';
import type { getOrganizationKiloPassMetadata as GetOrganizationKiloPassMetadata } from './stripe-metadata';
import type { getKiloPassMetadataFromStripeMetadata as GetKiloPassMetadataFromStripeMetadata } from '@kilocode/web-shared/lib/kilo-pass/stripe-handlers-metadata';

jest.mock('@kilocode/web-shared/lib/kilo-pass/enums', () => {
  const actual = jest.requireActual(
    '@kilocode/web-shared/lib/kilo-pass/enums'
  ) as typeof KiloPassEnumsModule;
  return {
    ...actual,
    parseKiloPassTier: jest.fn(actual.parseKiloPassTier),
    parseKiloPassCadence: jest.fn(actual.parseKiloPassCadence),
  };
});

jest.mock('@kilocode/web-shared/lib/kilo-pass/stripe-price-ids.server', () => ({
  getKiloPassPriceMetadataForId: () => null,
}));

type KiloPassEnums = typeof KiloPassEnumsModule;

describe('organization Kilo Pass Stripe metadata', () => {
  let enums: KiloPassEnums;
  let getOrganizationKiloPassMetadata: typeof GetOrganizationKiloPassMetadata;
  let getKiloPassMetadataFromStripeMetadata: typeof GetKiloPassMetadataFromStripeMetadata;

  beforeAll(async () => {
    enums = await import('@kilocode/web-shared/lib/kilo-pass/enums');
    ({ getOrganizationKiloPassMetadata } = await import('./stripe-metadata'));
    ({ getKiloPassMetadataFromStripeMetadata } =
      await import('@kilocode/web-shared/lib/kilo-pass/stripe-handlers-metadata'));
  });

  test('rejects incomplete metadata so personal and seat-only dispatch remain available', () => {
    expect(getOrganizationKiloPassMetadata({ type: 'kilo-pass-org', tier: 'tier_49' })).toBeNull();
  });

  test('accepts every canonical tier and cadence value', () => {
    for (const tier of Object.values(enums.KiloPassTier)) {
      for (const cadence of Object.values(enums.KiloPassCadence)) {
        expect(
          getOrganizationKiloPassMetadata({
            type: 'kilo-pass-org',
            organizationId: 'org_123',
            kiloUserId: 'user_123',
            tier,
            cadence,
          })
        ).toEqual({
          type: 'kilo-pass-org',
          organizationId: 'org_123',
          kiloUserId: 'user_123',
          tier,
          cadence,
        });
      }
    }
  });

  test('parses organization metadata with the shared canonical parsers', () => {
    const mockedParseTier = jest.mocked(enums.parseKiloPassTier);
    const mockedParseCadence = jest.mocked(enums.parseKiloPassCadence);
    mockedParseTier.mockClear();
    mockedParseCadence.mockClear();

    expect(
      getOrganizationKiloPassMetadata({
        type: 'kilo-pass-org',
        organizationId: 'org_123',
        kiloUserId: 'user_123',
        tier: 'tier_49',
        cadence: 'yearly',
      })
    ).toEqual({
      type: 'kilo-pass-org',
      organizationId: 'org_123',
      kiloUserId: 'user_123',
      tier: enums.KiloPassTier.Tier49,
      cadence: enums.KiloPassCadence.Yearly,
    });
    expect(mockedParseTier).toHaveBeenCalledWith('tier_49');
    expect(mockedParseCadence).toHaveBeenCalledWith('yearly');
  });

  test('parses personal metadata with the shared canonical parsers', () => {
    const mockedParseTier = jest.mocked(enums.parseKiloPassTier);
    const mockedParseCadence = jest.mocked(enums.parseKiloPassCadence);
    mockedParseTier.mockClear();
    mockedParseCadence.mockClear();

    expect(
      getKiloPassMetadataFromStripeMetadata({
        type: 'kilo-pass',
        kiloUserId: 'user_123',
        tier: 'tier_199',
        cadence: 'monthly',
      })
    ).toEqual({
      type: 'kilo-pass',
      kiloUserId: 'user_123',
      tier: enums.KiloPassTier.Tier199,
      cadence: enums.KiloPassCadence.Monthly,
    });
    expect(mockedParseTier).toHaveBeenCalledWith('tier_199');
    expect(mockedParseCadence).toHaveBeenCalledWith('monthly');
  });

  test('rejects unknown tier and cadence values', () => {
    expect(
      getOrganizationKiloPassMetadata({
        type: 'kilo-pass-org',
        organizationId: 'org_123',
        kiloUserId: 'user_123',
        tier: 'tier_999',
        cadence: 'monthly',
      })
    ).toBeNull();
    expect(
      getOrganizationKiloPassMetadata({
        type: 'kilo-pass-org',
        organizationId: 'org_123',
        kiloUserId: 'user_123',
        tier: 'tier_19',
        cadence: 'weekly',
      })
    ).toBeNull();
  });
});
