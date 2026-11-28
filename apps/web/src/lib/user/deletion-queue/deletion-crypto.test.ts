import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  DeletionCryptoError,
  decryptDeletionCredential,
  decryptDeletionResourceIds,
  encryptDeletionCredential,
  encryptDeletionResourceIds,
} from '@/lib/user/deletion-queue/deletion-crypto';

const KEY = Buffer.alloc(32, 3).toString('base64');

function installKeyRead(value: string) {
  installServerSecretRead(async name => {
    if (name !== 'USER_DELETION_ENCRYPTION_KEY') throw new Error(`unexpected secret read: ${name}`);
    return value;
  });
}

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe('deletion crypto', () => {
  it('round-trips resource ids and provider credentials with the key the read returned', async () => {
    installKeyRead(KEY);

    const ids = await encryptDeletionResourceIds(['person-1', 'person-2']);
    await expect(decryptDeletionResourceIds(ids)).resolves.toEqual(['person-1', 'person-2']);
    const credential = await encryptDeletionCredential('{"cookie":"value"}');
    await expect(decryptDeletionCredential(credential)).resolves.toBe('{"cookie":"value"}');
  });

  it('reports a malformed checkpoint as DeletionCryptoError', async () => {
    installKeyRead(KEY);

    await expect(decryptDeletionResourceIds('not-a-ciphertext')).rejects.toBeInstanceOf(
      DeletionCryptoError
    );
  });

  it('propagates a failed key read instead of reporting a malformed checkpoint', async () => {
    installKeyRead(KEY);
    const ids = await encryptDeletionResourceIds(['person-1']);
    const readFailure = new Error('STS unavailable');
    installServerSecretRead(async () => {
      throw readFailure;
    });

    const error = await decryptDeletionResourceIds(ids).catch((caught: unknown) => caught);

    expect(error).toBe(readFailure);
    expect(error).not.toBeInstanceOf(DeletionCryptoError);
    await expect(encryptDeletionResourceIds(['person-1'])).rejects.toBe(readFailure);
    await expect(encryptDeletionCredential('material')).rejects.toBe(readFailure);
  });

  it('rejects with the missing-variable message when the key is empty', async () => {
    installKeyRead('');

    await expect(encryptDeletionCredential('material')).rejects.toThrow(
      'Missing required environment variable USER_DELETION_ENCRYPTION_KEY'
    );
  });
});
