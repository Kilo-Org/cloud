import { decryptWithSymmetricKey, encryptWithSymmetricKey } from '@kilocode/encryption';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { USER_DELETION_RESOURCE_BATCH_SIZE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';

export class DeletionCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeletionCryptoError';
  }
}

async function encryptionKey(): Promise<string> {
  const raw = await readServerSecret('USER_DELETION_ENCRYPTION_KEY').catch(() => {
    throw new Error('Deletion encryption credential unavailable');
  });
  if (!raw.trim()) {
    throw new DeletionCryptoError('USER_DELETION_ENCRYPTION_KEY is not configured');
  }
  return raw.trim();
}

export async function encryptDeletionResourceIds(ids: readonly string[]): Promise<string> {
  if (ids.length === 0 || ids.length > USER_DELETION_RESOURCE_BATCH_SIZE) {
    throw new DeletionCryptoError(
      `Deletion effect checkpoints may encrypt 1-${USER_DELETION_RESOURCE_BATCH_SIZE} resource IDs`
    );
  }
  return encryptWithSymmetricKey(JSON.stringify(ids), await encryptionKey());
}

/**
 * A malformed checkpoint throws `DeletionCryptoError`; a failed key read rejects with its own
 * error, so a caller that tolerates a bad checkpoint does not also swallow an unreadable key.
 */
export async function decryptDeletionResourceIds(ciphertext: string): Promise<string[]> {
  const key = await encryptionKey();
  let parsed: unknown;
  try {
    parsed = JSON.parse(decryptWithSymmetricKey(ciphertext, key));
  } catch {
    throw new DeletionCryptoError('Encrypted deletion resource IDs are malformed');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.length > USER_DELETION_RESOURCE_BATCH_SIZE ||
    parsed.some(value => typeof value !== 'string' || value.length === 0)
  ) {
    throw new DeletionCryptoError('Encrypted deletion resource IDs are malformed');
  }
  return parsed;
}

export async function encryptDeletionCredential(material: string): Promise<string> {
  if (!material) {
    throw new DeletionCryptoError('Cannot encrypt empty provider credential');
  }
  return encryptWithSymmetricKey(material, await encryptionKey());
}

export async function decryptDeletionCredential(ciphertext: string): Promise<string> {
  const material = decryptWithSymmetricKey(ciphertext, await encryptionKey());
  if (!material) {
    throw new DeletionCryptoError('Decrypted provider credential is empty');
  }
  return material;
}
