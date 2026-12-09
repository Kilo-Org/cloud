import { describe, expect, it } from '@jest/globals';
import {
  defaultOrganizationByokKiloCreditsFallback,
  resolveByokKiloCreditsFallback,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kilo-credits-fallback';
import { KILO_ORGANIZATION_ID } from '@kilocode/web-shared/lib/organizations/constants';

const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

describe('defaultOrganizationByokKiloCreditsFallback', () => {
  it('is on for the Kilo organization only', () => {
    expect(defaultOrganizationByokKiloCreditsFallback(KILO_ORGANIZATION_ID)).toBe(true);
    expect(defaultOrganizationByokKiloCreditsFallback(OTHER_ORGANIZATION_ID)).toBe(false);
  });
});

describe('resolveByokKiloCreditsFallback', () => {
  describe('for an organization', () => {
    it.each([
      ['unset settings', undefined],
      ['settings without the value', {}],
      ['settings with the value unset', { byok_kilo_credits_fallback: undefined }],
    ])('defaults to off for another organization with %s', (_label, settings) => {
      expect(
        resolveByokKiloCreditsFallback({
          kind: 'organization',
          organizationId: OTHER_ORGANIZATION_ID,
          settings,
        })
      ).toBe(false);
    });

    it.each([
      ['unset settings', undefined],
      ['settings without the value', {}],
    ])('defaults to on for the Kilo organization with %s', (_label, settings) => {
      expect(
        resolveByokKiloCreditsFallback({
          kind: 'organization',
          organizationId: KILO_ORGANIZATION_ID,
          settings,
        })
      ).toBe(true);
    });

    it.each([KILO_ORGANIZATION_ID, OTHER_ORGANIZATION_ID])(
      'lets an explicit value win for %s',
      organizationId => {
        const resolve = (value: boolean) =>
          resolveByokKiloCreditsFallback({
            kind: 'organization',
            organizationId,
            settings: { byok_kilo_credits_fallback: value },
          });

        expect(resolve(true)).toBe(true);
        expect(resolve(false)).toBe(false);
      }
    );
  });

  describe('for a user', () => {
    it.each([true, false])('uses the user value %s', value => {
      expect(
        resolveByokKiloCreditsFallback({
          kind: 'user',
          user: { byok_kilo_credits_fallback: value },
        })
      ).toBe(value);
    });
  });
});
