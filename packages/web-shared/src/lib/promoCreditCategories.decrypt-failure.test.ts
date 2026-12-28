import { afterEach, describe, expect, jest, test } from '@jest/globals';

import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import type * as EncryptionModule from '@kilocode/web-shared/lib/encryption';
import type { PromoCreditCategoryConfig } from './PromoCreditCategoryConfig';

const ACTIVE_KEY_NAME = 'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2';
const INITIAL_KEY = 'fixture-key-a';
const ROTATED_KEY = 'fixture-key-b';
const originalRead = globalThis.__kilocodeServerSecretRead;

function installPromoKeyRead() {
  const read = jest.fn(async (_name: string, _envValue: string): Promise<string> => INITIAL_KEY);
  installServerSecretRead(
    Object.assign(read, { fromSts: (name: string) => name === ACTIVE_KEY_NAME })
  );
  return read;
}

const mockDecryptPromoCode = jest.fn((encrypted: string, key: string) => `${key}:${encrypted}`);
jest.mock('@kilocode/web-shared/lib/encryption', () => ({
  ...jest.requireActual<typeof EncryptionModule>('@kilocode/web-shared/lib/encryption'),
  decryptWithSymmetricKey: (encrypted: string, key: string) => mockDecryptPromoCode(encrypted, key),
}));

const FAILURE_LOG =
  'Failed to decrypt a self-service promo credit category; skipping it. Check CREDIT_CATEGORIES_ENCRYPTION_KEY_V2 / CREDIT_CATEGORIES_ENCRYPTION_KEY.';

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = originalRead;
  mockDecryptPromoCode.mockClear();
});

// Isolate catalogue imports to test import-time reads and start with an empty cache in each case.
describe('promoCreditCategories decryption failures', () => {
  test('defers the key on import and requires it for strict but not display lookups', async () => {
    const read = installPromoKeyRead();
    await jest.isolateModulesAsync(async () => {
      const { createPromoCreditCategoryDisplayLookup, getPromoCreditCategory } =
        await import('./promoCreditCategories');
      expect(read).not.toHaveBeenCalled();
      await expect(createPromoCreditCategoryDisplayLookup()('custom')).resolves.toMatchObject({
        credit_category: 'custom',
      });
      expect(read).not.toHaveBeenCalled();
      read.mockRejectedValueOnce(new Error('denied'));
      await expect(getPromoCreditCategory('custom')).rejects.toThrow(
        /^Promo credit category encryption key is unavailable$/
      );
      expect(read.mock.calls).toEqual([[ACTIVE_KEY_NAME, '']]);
      expect(mockDecryptPromoCode).not.toHaveBeenCalled();
    });
  });

  test('does not treat a secret read failure as a bad ciphertext', async () => {
    const read = installPromoKeyRead();
    read.mockRejectedValueOnce(new Error('provider diagnostics must not escape'));
    await jest.isolateModulesAsync(async () => {
      const { getPromoCreditCategories } = await import('./promoCreditCategories');
      await expect(getPromoCreditCategories()).rejects.toThrow(
        /^Promo credit category encryption key is unavailable$/
      );
      expect(mockDecryptPromoCode).not.toHaveBeenCalled();
    });
  });

  test('keeps the entries that did decrypt and skips only the undecryptable one', async () => {
    installPromoKeyRead();
    mockDecryptPromoCode.mockImplementationOnce(() => {
      throw new Error('Unsupported state or unable to authenticate data');
    });
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let categories: readonly PromoCreditCategoryConfig[] = [];
      await jest.isolateModulesAsync(async () => {
        const { getPromoCreditCategories } = await import('./promoCreditCategories');
        categories = await getPromoCreditCategories();
      });

      // More than one entry exists, so the positive assertions below can only
      // pass if the non-failing entries were actually decrypted and kept.
      const decryptCalls = mockDecryptPromoCode.mock.calls.map(([ciphertext]) => ciphertext);
      const [failingCiphertext] = decryptCalls;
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
        category.startsWith(`${INITIAL_KEY}:`)
      );
      expect(decryptedCategories).toHaveLength(decryptCalls.length - 1);
      for (const ciphertext of decryptCalls) {
        if (ciphertext === failingCiphertext) {
          expect(creditCategories).not.toContain(`${INITIAL_KEY}:${ciphertext}`);
        } else {
          expect(creditCategories).toContain(`${INITIAL_KEY}:${ciphertext}`);
        }
      }
    } finally {
      errorSpy.mockRestore();
    }
  });

  test('derives both revenue KPI multiplier lists from one catalogue load', async () => {
    const read = installPromoKeyRead();
    await jest.isolateModulesAsync(async () => {
      const { getRevenueKpiMultiplierCategoryLists } = await import('./promoCreditCategories');
      const lists = await getRevenueKpiMultiplierCategoryLists(false);

      expect(lists.multiplierCategories).toContain('multiplier-promo');
      expect(lists.firstTopupMultiplierCategories).toEqual([
        '20-usd-after-first-top-up',
        'first-topup-bonus',
      ]);
      expect(read).toHaveBeenCalledTimes(1);
      expect(mockDecryptPromoCode.mock.calls.length).toBeGreaterThan(1);
    });
  });

  test('uses cached codes only for the current available key', async () => {
    const read = installPromoKeyRead();
    await jest.isolateModulesAsync(async () => {
      const {
        createPromoCreditCategoryDisplayLookup,
        getPromoCreditCategories,
        getPromoCreditCategory,
      } = await import('./promoCreditCategories');
      const initial = await getPromoCreditCategories();
      const initialCode = initial.find(category =>
        category.credit_category.startsWith(`${INITIAL_KEY}:`)
      );
      if (!initialCode) throw new Error('Expected a decrypted promo fixture');
      const firstBatchSize = mockDecryptPromoCode.mock.calls.length;
      expect(firstBatchSize).toBeGreaterThan(1);

      await expect(getPromoCreditCategory(initialCode.credit_category)).resolves.toBe(initialCode);
      await expect(getPromoCreditCategories()).resolves.toEqual(initial);
      expect(mockDecryptPromoCode).toHaveBeenCalledTimes(firstBatchSize);
      expect(read.mock.calls).toEqual(Array.from({ length: 3 }, () => [ACTIVE_KEY_NAME, '']));

      read.mockRejectedValueOnce(new Error('denied'));
      await expect(getPromoCreditCategory(initialCode.credit_category)).rejects.toThrow(
        /^Promo credit category encryption key is unavailable$/
      );
      read.mockRejectedValueOnce(new Error('denied'));
      const lookupForDisplay = createPromoCreditCategoryDisplayLookup();
      await expect(lookupForDisplay(initialCode.credit_category)).resolves.toBeUndefined();
      expect(mockDecryptPromoCode).toHaveBeenCalledTimes(firstBatchSize);

      read.mockResolvedValue(ROTATED_KEY);
      await expect(getPromoCreditCategory(initialCode.credit_category)).resolves.toBeUndefined();
      const rotatedCode = initialCode.credit_category.replace(INITIAL_KEY, ROTATED_KEY);
      await expect(getPromoCreditCategory(rotatedCode)).resolves.toMatchObject({
        credit_category: rotatedCode,
      });
      expect(mockDecryptPromoCode).toHaveBeenCalledTimes(2 * firstBatchSize);

      read.mockResolvedValue(INITIAL_KEY);
      await expect(getPromoCreditCategories()).resolves.toEqual(initial);
      expect(mockDecryptPromoCode).toHaveBeenCalledTimes(3 * firstBatchSize);
    });
  });
});
