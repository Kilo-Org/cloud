import 'server-only';
import {
  decryptWithSymmetricKey,
  EncryptionConfigurationError,
  EncryptionFormatError,
} from '@kilocode/web-shared/lib/encryption';
import { readServerSecret, serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';

type PromoCodeKey = Readonly<{ key: string; allowPlaceholder: boolean }>;

const activeKeyName = 'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2';
const legacyKeyName = 'CREDIT_CATEGORIES_ENCRYPTION_KEY';
const placeholderCodes = new Map<string, string>();
const placeholderKey: PromoCodeKey = { key: '', allowPlaceholder: true };
let nextPlaceholderSequence = 0;

function placeholderPromoCode(encrypted: string): string {
  const previous = placeholderCodes.get(encrypted);
  if (previous !== undefined) return previous;
  nextPlaceholderSequence += 1;
  const sequence = nextPlaceholderSequence.toString(36).toUpperCase().padStart(6, '0');
  const code = `TEST-PROMO-${sequence}`;
  placeholderCodes.set(encrypted, code);
  return code;
}

export class PromoCreditKeyUnavailableError extends Error {
  constructor() {
    super('Promo credit category encryption key is unavailable');
    this.name = 'PromoCreditKeyUnavailableError';
  }
}

/** Resolve the key once for each catalogue load, before attempting to decrypt any entries. */
export async function readPromoCodeKey(): Promise<PromoCodeKey> {
  const activeKeySelected = serverSecretFromSts(activeKeyName);
  const legacyKeySelected = serverSecretFromSts(legacyKeyName);
  if (!activeKeySelected && !legacyKeySelected && process.env.NODE_ENV === 'test') {
    return placeholderKey;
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
    throw new PromoCreditKeyUnavailableError();
  }
  if (!key) return placeholderKey;

  // Local development keys may be valid but not match the committed ciphertexts.
  return { key, allowPlaceholder: !selected && process.env.NODE_ENV !== 'production' };
}

export function decryptPromoCode(
  encrypted: string,
  { key, allowPlaceholder }: PromoCodeKey
): string {
  if (!key) return placeholderPromoCode(encrypted);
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
}
