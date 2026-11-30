import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import type * as PromoEncryption from './promoCreditEncryption';
import { readPromoCreditEncryptionKey } from './promoCreditEncryption';

// A valid 32-byte AES key that is not the one the promo codes in source were
// encrypted with — the state a development worktree gets when its generated or
// pulled key does not match the committed ciphertexts.
const MISMATCHED_KEY = Buffer.alloc(32, 7).toString('base64');
const UNREADABLE_CIPHERTEXT = 'aXY=:dGFn:Y2lwaGVy';
// Not the iv:authTag:encrypted shape at all — a data-entry mistake in the
// stored code, not the expected key/ciphertext mismatch.
const MALFORMED_CIPHERTEXT = 'not-an-encrypted-value';
// A key that is not 256 bits; `decryptWithSymmetricKey` rejects it before it
// can even attempt decryption.
const WRONG_LENGTH_KEY = Buffer.alloc(16, 3).toString('base64');

type PromoEncryptionModule = typeof PromoEncryption;

function loadModule(nodeEnv: 'development' | 'production' | 'test'): PromoEncryptionModule {
  jest.resetModules();
  jest.replaceProperty(process, 'env', { ...process.env, NODE_ENV: nodeEnv });
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  return require('./promoCreditEncryption') as PromoEncryptionModule;
}

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.restoreAllMocks();
  jest.resetModules();
});

describe('decryptPromoCode', () => {
  test('falls back to a placeholder when the configured key cannot decrypt the stored code', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const { decryptPromoCode } = loadModule('development');

    expect(() => decryptPromoCode(UNREADABLE_CIPHERTEXT, MISMATCHED_KEY)).not.toThrow();
    expect(decryptPromoCode(UNREADABLE_CIPHERTEXT, MISMATCHED_KEY)).toMatch(/^TEST-PROMO-/);
    expect(warn).toHaveBeenCalled();
  });

  test('uses a placeholder when no key is configured', () => {
    const { decryptPromoCode } = loadModule('production');

    expect(decryptPromoCode(UNREADABLE_CIPHERTEXT, '')).toMatch(/^TEST-PROMO-/);
  });

  test('still fails loudly on a key mismatch in production', () => {
    const { decryptPromoCode } = loadModule('production');

    expect(() => decryptPromoCode(UNREADABLE_CIPHERTEXT, MISMATCHED_KEY)).toThrow();
  });

  test('surfaces a malformed stored ciphertext outside production', () => {
    const { decryptPromoCode } = loadModule('development');

    expect(() => decryptPromoCode(MALFORMED_CIPHERTEXT, MISMATCHED_KEY)).toThrow();
  });

  test('surfaces an invalid key length outside production', () => {
    const { decryptPromoCode } = loadModule('development');

    expect(() => decryptPromoCode(UNREADABLE_CIPHERTEXT, WRONG_LENGTH_KEY)).toThrow();
  });
});

describe('readPromoCreditEncryptionKey', () => {
  function environmentWith(v2: string, v1: string) {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      CREDIT_CATEGORIES_ENCRYPTION_KEY_V2: v2,
      CREDIT_CATEGORIES_ENCRYPTION_KEY: v1,
    });
  }

  test('prefers the V2 key', async () => {
    environmentWith('key-v2', 'key-v1');

    await expect(readPromoCreditEncryptionKey()).resolves.toBe('key-v2');
  });

  test('falls back to the legacy key when V2 is unset', async () => {
    environmentWith('', 'key-v1');

    await expect(readPromoCreditEncryptionKey()).resolves.toBe('key-v1');
  });

  test('is empty when neither key is set, the existing not-configured state', async () => {
    environmentWith('', '');

    await expect(readPromoCreditEncryptionKey()).resolves.toBe('');
  });

  test('reads both names through the installed read, V2 first', async () => {
    const read = jest.fn<ServerSecretRead>(async name =>
      name === 'CREDIT_CATEGORIES_ENCRYPTION_KEY' ? 'key-v1-from-sts' : ''
    );
    installServerSecretRead(read);

    await expect(readPromoCreditEncryptionKey()).resolves.toBe('key-v1-from-sts');
    expect(read).toHaveBeenNthCalledWith(
      1,
      'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
      expect.any(String)
    );
    expect(read).toHaveBeenNthCalledWith(2, 'CREDIT_CATEGORIES_ENCRYPTION_KEY', expect.any(String));
  });

  test('rejects when the installed read fails, without using the environment', async () => {
    environmentWith('key-v2', 'key-v1');
    installServerSecretRead(async () => {
      throw new Error('sts unavailable');
    });

    await expect(readPromoCreditEncryptionKey()).rejects.toThrow('sts unavailable');
  });
});
