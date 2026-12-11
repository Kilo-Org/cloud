import { describe, expect, it } from '@jest/globals';
import { resolveByokKiloCreditsFallback } from '@kilocode/web-shared/lib/ai-gateway/byok/kilo-credits-fallback';

describe('resolveByokKiloCreditsFallback', () => {
  describe('for an organization', () => {
    it.each([
      ['unset settings', undefined],
      ['settings without the value', {}],
      ['settings with the value unset', { byok_kilo_credits_fallback: undefined }],
    ])('defaults to off with %s', (_label, settings) => {
      expect(resolveByokKiloCreditsFallback({ kind: 'organization', settings })).toBe(false);
    });

    it.each([true, false])('uses the stored value %s', value => {
      expect(
        resolveByokKiloCreditsFallback({
          kind: 'organization',
          settings: { byok_kilo_credits_fallback: value },
        })
      ).toBe(value);
    });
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
