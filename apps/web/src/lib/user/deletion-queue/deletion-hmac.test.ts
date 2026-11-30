import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import {
  deletionAdvisoryLockKey,
  deletionRequestAuditHmac,
  hmacDeletionEmail,
  hmacResourceRef,
  parseDeletionHmacKey,
} from '@/lib/user/deletion-queue/deletion-hmac';

const key = Buffer.alloc(32, 7).toString('base64');

function installKeyRead(value: string) {
  const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async name => {
    if (name !== 'USER_DELETION_AUDIT_HMAC_KEY') throw new Error(`unexpected secret read: ${name}`);
    return value;
  });
  installServerSecretRead(read);
  return read;
}

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
});

describe('deletion HMAC key', () => {
  it('parses a base64 key of at least 32 bytes', () => {
    expect(parseDeletionHmacKey(key)).toHaveLength(32);
  });

  it('computes a stable HMAC', async () => {
    const hmac = await hmacDeletionEmail('user@example.com', parseDeletionHmacKey(key));
    expect(hmac).toMatch(/^[0-9a-f]{64}$/);
    await expect(hmacDeletionEmail('user@example.com', parseDeletionHmacKey(key))).resolves.toBe(
      hmac
    );
    await expect(
      hmacDeletionEmail('other@example.com', parseDeletionHmacKey(key))
    ).resolves.not.toBe(hmac);
  });

  it('derives a signed int8 advisory lock from SHA-256', () => {
    const lock = deletionAdvisoryLockKey('user@example.com');
    expect(typeof lock).toBe('bigint');
    const maxInt8 = BigInt('9223372036854775807');
    const minInt8 = BigInt('-9223372036854775808');
    expect(lock <= maxInt8).toBe(true);
    expect(lock >= minInt8).toBe(true);
    expect(deletionAdvisoryLockKey('user@example.com') === lock).toBe(true);
    expect(deletionAdvisoryLockKey('other@example.com') === lock).toBe(false);
  });

  it('rejects a short key', () => {
    expect(() => parseDeletionHmacKey(Buffer.alloc(16, 1).toString('base64'))).toThrow(
      /at least 32 bytes/
    );
  });
});

describe('deletion HMAC key read', () => {
  it('reads the key per call and HMACs with the value the read returned', async () => {
    const read = installKeyRead(key);

    await expect(hmacDeletionEmail('user@example.com')).resolves.toBe(
      await hmacDeletionEmail('user@example.com', parseDeletionHmacKey(key))
    );
    await expect(hmacResourceRef('resource-1')).resolves.toMatch(/^[0-9a-f]{64}$/);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledWith('USER_DELETION_AUDIT_HMAC_KEY', expect.any(String));
  });

  it('returns a stored request HMAC without reading the key', async () => {
    const read = installKeyRead(key);

    await expect(deletionRequestAuditHmac({ targetEmailHmac: 'stored-hmac' })).resolves.toBe(
      'stored-hmac'
    );
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects every keyed HMAC when the key read fails', async () => {
    const readFailure = new Error('synthetic read error with private details');
    installServerSecretRead(async () => {
      throw readFailure;
    });

    const expected = 'USER_DELETION_AUDIT_HMAC_KEY is not configured';
    await expect(hmacDeletionEmail('user@example.com')).rejects.toThrow(expected);
    await expect(hmacResourceRef('resource-1')).rejects.toThrow(expected);
    await expect(deletionRequestAuditHmac({ pylonTicketRef: '#123' })).rejects.toThrow(expected);
    await expect(deletionRequestAuditHmac({})).rejects.toThrow(expected);
  });

  it('rejects with the missing-variable message when the key is empty', async () => {
    installKeyRead('');

    await expect(hmacDeletionEmail('user@example.com')).rejects.toThrow(
      'USER_DELETION_AUDIT_HMAC_KEY is not configured'
    );
  });

  it('reads no key when the module loads', async () => {
    const read = installKeyRead(key);

    await jest.isolateModulesAsync(async () => {
      // A fresh module registry, so this import is the module's first load.
      await import('@/lib/user/deletion-queue/deletion-hmac');
    });

    expect(read).not.toHaveBeenCalled();
  });
});
