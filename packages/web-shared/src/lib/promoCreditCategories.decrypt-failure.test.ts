import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import type * as PromoCreditCategories from './promoCreditCategories';

/**
 * Decrypts every encrypted self-service entry except one chosen ciphertext,
 * which throws. Failing exactly one value is what lets the test distinguish
 * "skip only the undecryptable entry" from "drop every encrypted entry on the
 * first failure"; a mock that throws for every ciphertext leaves
 * `selfServicePromos` empty and cannot tell the two apart.
 */
const decryptCalls: string[] = [];
const decryptKeys: string[] = [];
let failingCiphertext: string | undefined;

const mockDecryptPromoCode = jest.fn((encrypted: string, key: string): string => {
  decryptCalls.push(encrypted);
  decryptKeys.push(key);
  failingCiphertext ??= encrypted;
  if (encrypted === failingCiphertext) {
    throw new Error('Unsupported state or unable to authenticate data');
  }
  return `decrypted:${encrypted}`;
});
const mockReadPromoCreditEncryptionKey = jest.fn(async () => 'promo-key-fixture');

let getPromoCreditCategories: typeof PromoCreditCategories.getPromoCreditCategories;
let callsAtModuleLoad: { keyReads: number; decrypts: number };

// `jest.mock` from `@jest/globals` is not hoisted here, so the encryption mock is registered first
// and the catalogue is loaded in a fresh registry afterwards; it never binds the real key reader
// or decryptor. The same instance serves every test, including the cache assertion.
beforeAll(async () => {
  jest.doMock('@kilocode/web-shared/lib/promoCreditEncryption', () => ({
    decryptPromoCode: (encrypted: string, key: string) => mockDecryptPromoCode(encrypted, key),
    readPromoCreditEncryptionKey: () => mockReadPromoCreditEncryptionKey(),
  }));
  await jest.isolateModulesAsync(async () => {
    ({ getPromoCreditCategories } = await import('./promoCreditCategories'));
  });
  callsAtModuleLoad = {
    keyReads: mockReadPromoCreditEncryptionKey.mock.calls.length,
    decrypts: decryptCalls.length,
  };
});

const FAILURE_LOG =
  'Failed to decrypt a self-service promo credit category; skipping it. Check CREDIT_CATEGORIES_ENCRYPTION_KEY_V2 / CREDIT_CATEGORIES_ENCRYPTION_KEY.';

/**
 * Sign-in reads the self-service promo catalogue, so a single undecryptable
 * value once made every native auth route return 500. An undecryptable entry
 * must instead be skipped and reported, while the entries that did decrypt stay
 * in the catalogue.
 */
describe('promoCreditCategories decryption failures', () => {
  test('reads the key and decrypts nothing when the module loads', () => {
    expect(callsAtModuleLoad).toEqual({ keyReads: 0, decrypts: 0 });
  });

  test('keeps the entries that did decrypt and skips only the undecryptable one', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const categories = await getPromoCreditCategories();

      // More than one entry exists, so the positive assertions below can only
      // pass if the non-failing entries were actually decrypted and kept.
      expect(decryptCalls.length).toBeGreaterThan(1);
      expect(failingCiphertext).toBeDefined();
      // Every entry is decrypted with the key read for this call.
      expect(new Set(decryptKeys)).toEqual(new Set(['promo-key-fixture']));

      // The single failure is reported exactly once, not once per entry.
      const failureLogs = errorSpy.mock.calls.filter(
        call => typeof call[0] === 'string' && call[0].includes(FAILURE_LOG)
      );
      expect(failureLogs).toHaveLength(1);
      expect(failureLogs[0]?.[1]).toBeInstanceOf(Error);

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

  test('reuses the decrypted catalogue while the key is unchanged', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const first = await getPromoCreditCategories();
      const decryptsAfterFirst = decryptCalls.length;
      const readsAfterFirst = mockReadPromoCreditEncryptionKey.mock.calls.length;

      expect(await getPromoCreditCategories()).toBe(first);
      // The key is still read per call; only the decryption is reused.
      expect(mockReadPromoCreditEncryptionKey).toHaveBeenCalledTimes(readsAfterFirst + 1);
      expect(decryptCalls).toHaveLength(decryptsAfterFirst);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
