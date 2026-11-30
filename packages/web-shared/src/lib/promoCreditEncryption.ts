import 'server-only';
import {
  decryptWithSymmetricKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
} from '@kilocode/web-shared/lib/encryption';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';

const activeKeyName = 'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2';
const legacyKeyName = 'CREDIT_CATEGORIES_ENCRYPTION_KEY';
const placeholderCodes = new Map<string, string>();
const keyUnavailableMessage = 'Promo credit category encryption key is unavailable';

function placeholderPromoCode(encrypted: string): string {
  const previous = placeholderCodes.get(encrypted);
  if (previous !== undefined) return previous;
  const code = `TEST-PROMO-${Math.random().toString(36).substring(2, 8).toUpperCase()}`;
  placeholderCodes.set(encrypted, code);
  return code;
}

/** Resolve the key once for each catalogue load, before attempting to decrypt any entries. */
export async function getPromoCodeDecryptor(): Promise<(encrypted: string) => string> {
  const activeKeySelected = serverSecretFromSts(activeKeyName);
  const legacyKeySelected = serverSecretFromSts(legacyKeyName);
  if (!activeKeySelected && !legacyKeySelected && process.env.NODE_ENV === 'test') {
    return placeholderPromoCode;
  }

  let key: string;
  let selected: boolean;
  try {
    const activeKey = await readServerSecret(activeKeyName);
    if (activeKey) {
      key = activeKey;
      selected = activeKeySelected;
    } else {
      key = await readServerSecret(legacyKeyName);
      selected = legacyKeySelected;
    }
  } catch {
    throw new Error(keyUnavailableMessage);
  }
  if (!key) return placeholderPromoCode;

  // Local development keys may be valid but not match the committed ciphertexts.
  const allowPlaceholder = !selected && process.env.NODE_ENV !== 'production';
  return encrypted => {
    try {
      return decryptWithSymmetricKey(encrypted, key);
    } catch (error) {
      if (
        !allowPlaceholder ||
        error instanceof EncryptionFormatError ||
        error instanceof EncryptionConfigurationError
      ) {
        throw error;
      }
      if (!placeholderCodes.has(encrypted)) {
        console.warn(
          '[promo-credits] CREDIT_CATEGORIES_ENCRYPTION_KEY cannot decrypt a stored promo code; using a placeholder outside production'
        );
      }
      return placeholderPromoCode(encrypted);
    }
  };
}
