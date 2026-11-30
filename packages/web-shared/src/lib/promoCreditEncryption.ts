import 'server-only';
import {
  decryptWithSymmetricKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
} from '@kilocode/web-shared/lib/encryption';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

/**
 * The key the promo codes in source are decrypted with: `CREDIT_CATEGORIES_ENCRYPTION_KEY_V2`, or
 * the legacy `CREDIT_CATEGORIES_ENCRYPTION_KEY` when V2 is unset. Read per call, so never at module
 * load. Both unset is the existing "not configured" state, in which promo codes decrypt to
 * placeholders (`decryptPromoCode`); a failed STS read rejects.
 */
export async function readPromoCreditEncryptionKey(): Promise<string> {
  return (
    (await readServerSecret(
      'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2',
      getEnvVariable('CREDIT_CATEGORIES_ENCRYPTION_KEY_V2')
    )) ||
    (await readServerSecret(
      'CREDIT_CATEGORIES_ENCRYPTION_KEY',
      getEnvVariable('CREDIT_CATEGORIES_ENCRYPTION_KEY')
    ))
  );
}

function placeholderPromoCode(): string {
  return `TEST-PROMO-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
}

/**
 * Decrypts an encrypted promo code with `encryptionKey` (`readPromoCreditEncryptionKey`).
 * Used at runtime to decrypt promo codes stored in source.
 *
 * The promo codes committed in source are encrypted with the deployment key.
 * A development environment only ever has the key it pulled from Vercel, and
 * `.env.local.example` tells developers to generate one when it is missing, so
 * a configured key that cannot decrypt these ciphertexts is expected outside
 * production. `promoCreditCategories` decrypts the whole catalogue at once, so
 * letting one undecryptable entry throw takes down every route that reads the
 * catalogue. Fall back to a placeholder outside production for that expected
 * mismatch; production still fails loudly.
 *
 * A malformed stored value (`EncryptionFormatError`) or an invalid key
 * (`EncryptionConfigurationError`) is a data-entry or configuration mistake
 * rather than the expected key/ciphertext mismatch, so it is thrown everywhere
 * instead of being replaced by a placeholder.
 *
 * @param encrypted - Encrypted string in format iv:authTag:encrypted
 * @param encryptionKey - The promo key; empty when none is configured
 * @returns The original plaintext promo code
 */
export function decryptPromoCode(encrypted: string, encryptionKey: string): string {
  if (process.env.NODE_ENV === 'test' || !encryptionKey) {
    return placeholderPromoCode();
  }

  try {
    return decryptWithSymmetricKey(encrypted, encryptionKey);
  } catch (error) {
    if (
      error instanceof EncryptionFormatError ||
      error instanceof EncryptionConfigurationError ||
      process.env.NODE_ENV === 'production'
    ) {
      throw error;
    }
    console.warn(
      '[promo-credits] CREDIT_CATEGORIES_ENCRYPTION_KEY cannot decrypt a stored promo code; using a placeholder outside production',
      error
    );
    return placeholderPromoCode();
  }
}
