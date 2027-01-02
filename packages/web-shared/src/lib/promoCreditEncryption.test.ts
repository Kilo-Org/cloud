import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { encryptWithSymmetricKey } from '@kilocode/web-shared/lib/encryption';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { installStsSecretRead } from '@kilocode/web-shared/lib/sts-secret-reader';
import {
  decryptPromoCode,
  PromoCreditKeyUnavailableError,
  readPromoCodeKey,
} from './promoCreditEncryption';

// A valid 32-byte AES key that is not the one the promo codes in source were
// encrypted with — the state a development worktree gets when its generated or
// pulled key does not match the committed ciphertexts.
const MISMATCHED_KEY = Buffer.alloc(32, 7).toString('base64');
// Not the iv:authTag:encrypted shape at all — a data-entry mistake in the
// stored code, not the expected key/ciphertext mismatch.
const MALFORMED_CIPHERTEXT = 'not-an-encrypted-value';
// A key that is not 256 bits; `decryptWithSymmetricKey` rejects it before it
// can even attempt decryption.
const WRONG_LENGTH_KEY = Buffer.alloc(16, 3).toString('base64');

const ACTIVE_KEY_NAME = 'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2';
const LEGACY_KEY_NAME = 'CREDIT_CATEGORIES_ENCRYPTION_KEY';
const FIXTURE_KEY = Buffer.alloc(32, 9).toString('base64');
const FIXTURE_PROMO = 'fixture-promo';
const FIXTURE_CIPHERTEXT = encryptWithSymmetricKey(FIXTURE_PROMO, FIXTURE_KEY);

function setEnvironment(
  nodeEnv: 'development' | 'production',
  legacyKey = MISMATCHED_KEY,
  activeKey = ''
): void {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    NODE_ENV: nodeEnv,
    [ACTIVE_KEY_NAME]: activeKey,
    [LEGACY_KEY_NAME]: legacyKey,
  });
}

describe('promo credit encryption', () => {
  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    jest.restoreAllMocks();
  });

  test('falls back to a stable placeholder when the dev key does not match', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    setEnvironment('development');
    const promo = decryptPromoCode(FIXTURE_CIPHERTEXT, await readPromoCodeKey());
    expect(promo).toMatch(/^TEST-PROMO-/);
    expect(decryptPromoCode(FIXTURE_CIPHERTEXT, await readPromoCodeKey())).toBe(promo);
    expect(warn).toHaveBeenCalled();
  });

  test('assigns distinct stable placeholder codes to distinct ciphertexts', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    setEnvironment('development');
    const decryption = await readPromoCodeKey();
    const ciphertext = encryptWithSymmetricKey('placeholder-stability', FIXTURE_KEY);
    const code = decryptPromoCode(ciphertext, decryption);
    expect(code).toMatch(/^TEST-PROMO-[0-9A-F]{12}$/);
    expect(decryptPromoCode(ciphertext, decryption)).toBe(code);

    const otherCodes = Array.from({ length: 20 }, (_, index) =>
      decryptPromoCode(encryptWithSymmetricKey(`placeholder-${index}`, FIXTURE_KEY), decryption)
    );
    expect(new Set([code, ...otherCodes]).size).toBe(21);
  });

  test('still fails loudly on a key mismatch in production', async () => {
    setEnvironment('production');
    const decryption = await readPromoCodeKey();

    expect(() => decryptPromoCode(FIXTURE_CIPHERTEXT, decryption)).toThrow();
  });

  test('surfaces a malformed stored ciphertext outside production', async () => {
    setEnvironment('development');
    const decryption = await readPromoCodeKey();

    expect(() => decryptPromoCode(MALFORMED_CIPHERTEXT, decryption)).toThrow();
  });

  test('surfaces an invalid key length outside production', async () => {
    setEnvironment('development', WRONG_LENGTH_KEY);
    const decryption = await readPromoCodeKey();

    expect(() => decryptPromoCode(FIXTURE_CIPHERTEXT, decryption)).toThrow();
  });

  test('uses the legacy environment key only when the active environment key is unset', async () => {
    setEnvironment('production', FIXTURE_KEY);
    expect(decryptPromoCode(FIXTURE_CIPHERTEXT, await readPromoCodeKey())).toBe(FIXTURE_PROMO);

    process.env[ACTIVE_KEY_NAME] = MISMATCHED_KEY;
    const decryption = await readPromoCodeKey();
    expect(() => decryptPromoCode(FIXTURE_CIPHERTEXT, decryption)).toThrow();
  });

  test('preserves the bytes of a nonempty legacy environment key', async () => {
    const legacyKey = ` ${FIXTURE_KEY}\n`;
    setEnvironment('production', legacyKey);
    const decryption = await readPromoCodeKey();

    expect(decryption.key).toBe(legacyKey);
    expect(decryptPromoCode(FIXTURE_CIPHERTEXT, decryption)).toBe(FIXTURE_PROMO);
  });

  test('keeps a staging preview on its environment key', async () => {
    setEnvironment('production', MISMATCHED_KEY, FIXTURE_KEY);
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'staging';
    installStsSecretRead([ACTIVE_KEY_NAME, LEGACY_KEY_NAME]);

    expect(decryptPromoCode(FIXTURE_CIPHERTEXT, await readPromoCodeKey())).toBe(FIXTURE_PROMO);
  });

  test('reads the selected active key once without reading either environment value or the legacy key', async () => {
    setEnvironment('production', MISMATCHED_KEY, MISMATCHED_KEY);
    const read = jest.fn(async (_name: string, _fallback: string) => FIXTURE_KEY);
    installServerSecretRead(Object.assign(read, { fromSts: () => true }));

    const decryption = await readPromoCodeKey();
    expect(decryptPromoCode(FIXTURE_CIPHERTEXT, decryption)).toBe(FIXTURE_PROMO);
    expect(decryptPromoCode(FIXTURE_CIPHERTEXT, decryption)).toBe(FIXTURE_PROMO);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(ACTIVE_KEY_NAME, '');
  });

  test('reads the selected legacy key when the unselected active key is unset', async () => {
    setEnvironment('production', MISMATCHED_KEY);
    const read = jest.fn(async (name: string, envValue: string) =>
      name === LEGACY_KEY_NAME ? FIXTURE_KEY : envValue
    );
    installServerSecretRead(
      Object.assign(read, { fromSts: (name: string) => name === LEGACY_KEY_NAME })
    );

    expect(decryptPromoCode(FIXTURE_CIPHERTEXT, await readPromoCodeKey())).toBe(FIXTURE_PROMO);
    expect(read.mock.calls).toEqual([
      [ACTIVE_KEY_NAME, ''],
      [LEGACY_KEY_NAME, ''],
    ]);
  });

  test.each(['denied', 'blank'])(
    'does not fall back when the selected active key is %s',
    async failure => {
      setEnvironment('development', FIXTURE_KEY, FIXTURE_KEY);
      const read = jest.fn(async (_name: string, _fallback: string) => {
        if (failure === 'denied') throw new Error('provider diagnostics must not escape');
        return ' \t';
      });
      installServerSecretRead(Object.assign(read, { fromSts: () => true }));

      const decryption = readPromoCodeKey();
      await expect(decryption).rejects.toBeInstanceOf(PromoCreditKeyUnavailableError);
      await expect(decryption).rejects.toThrow(
        /^Promo credit category encryption key is unavailable$/
      );
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith(ACTIVE_KEY_NAME, '');
    }
  );
});
