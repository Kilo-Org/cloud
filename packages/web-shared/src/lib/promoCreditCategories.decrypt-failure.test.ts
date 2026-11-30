import { afterEach, describe, expect, jest, test } from '@jest/globals';

import type { PromoCreditCategoryConfig } from './PromoCreditCategoryConfig';

const decryptCalls: string[] = [];
let failingCiphertext: string | undefined;

const mockDecryptPromoCode = jest.fn((encrypted: string): string => {
  decryptCalls.push(encrypted);
  failingCiphertext ??= encrypted;
  if (encrypted === failingCiphertext) {
    throw new Error('Unsupported state or unable to authenticate data');
  }
  return `decrypted:${encrypted}`;
});

const mockGetPromoCodeDecryptor = jest.fn(async () => mockDecryptPromoCode);
jest.mock('@kilocode/web-shared/lib/promoCreditEncryption', () => ({
  getPromoCodeDecryptor: () => mockGetPromoCodeDecryptor(),
}));

const FAILURE_LOG =
  'Failed to decrypt a self-service promo credit category; skipping it. Check CREDIT_CATEGORIES_ENCRYPTION_KEY_V2 / CREDIT_CATEGORIES_ENCRYPTION_KEY.';

afterEach(() => {
  decryptCalls.length = 0;
  failingCiphertext = undefined;
  mockGetPromoCodeDecryptor.mockClear();
});

describe('promoCreditCategories decryption failures', () => {
  test('does not resolve the key on import or when looking up a fixed category', async () => {
    await jest.isolateModulesAsync(async () => {
      const { getPromoCreditCategory } = await import('./promoCreditCategories');
      expect(mockGetPromoCodeDecryptor).not.toHaveBeenCalled();
      await expect(getPromoCreditCategory('custom')).resolves.toMatchObject({
        credit_category: 'custom',
      });
      expect(mockGetPromoCodeDecryptor).not.toHaveBeenCalled();
    });
  });

  test('does not treat a secret read failure as a bad ciphertext', async () => {
    mockGetPromoCodeDecryptor.mockRejectedValueOnce(new Error('Promo key is unavailable'));
    await jest.isolateModulesAsync(async () => {
      const { getPromoCreditCategories } = await import('./promoCreditCategories');
      await expect(getPromoCreditCategories()).rejects.toThrow('Promo key is unavailable');
      expect(decryptCalls).toHaveLength(0);
    });
  });

  test('keeps the entries that did decrypt and skips only the undecryptable one', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let categories: readonly PromoCreditCategoryConfig[] = [];
      await jest.isolateModulesAsync(async () => {
        const { getPromoCreditCategories } = await import('./promoCreditCategories');
        categories = await getPromoCreditCategories();
      });

      // More than one entry exists, so the positive assertions below can only
      // pass if the non-failing entries were actually decrypted and kept.
      expect(decryptCalls.length).toBeGreaterThan(1);
      expect(failingCiphertext).toBeDefined();

      // The single failure is reported exactly once, not once per entry.
      const failureLogs = errorSpy.mock.calls.filter(
        call => typeof call[0] === 'string' && call[0].includes(FAILURE_LOG)
      );
      expect(failureLogs).toHaveLength(1);
      expect(failureLogs[0]).toEqual([FAILURE_LOG]);

      const creditCategories = categories.map(category => category.credit_category);
      // The offending ciphertext is the only one missing; every other encrypted
      // entry survives as its decrypted category.
      const decryptedCategories = creditCategories.filter(category =>
        category.startsWith('decrypted:')
      );
      expect(decryptedCategories).toHaveLength(decryptCalls.length - 1);
      for (const ciphertext of decryptCalls) {
        if (ciphertext === failingCiphertext) {
          expect(creditCategories).not.toContain(`decrypted:${ciphertext}`);
        } else {
          expect(creditCategories).toContain(`decrypted:${ciphertext}`);
        }
      }
    } finally {
      errorSpy.mockRestore();
    }
  });
});
