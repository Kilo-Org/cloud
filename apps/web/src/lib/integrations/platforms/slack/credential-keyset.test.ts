import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import {
  installServerSecretRead,
  type ServerSecretRead,
} from '@kilocode/web-shared/lib/server-secret';
import {
  SlackCredentialKeysetError,
  isSlackCredentialEncryptionConfigured,
  requireSlackCredentialKeyset,
} from './credential-keyset';

const rsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const otherRsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const ec = generateKeyPairSync('ec', {
  namedCurve: 'P-256',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const KEY_ID = 'slack-credential-key-v1';

/** The stored value the installed read returns; `''` is an unset variable under `env`. */
const stored = { keyset: '' };

function validKeyset() {
  return {
    active: { keyId: KEY_ID, publicKeyPem: rsa.publicKey },
    decrypt: [{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }],
  };
}

function installKeysetRead() {
  const read = jest.fn<Promise<string>, Parameters<ServerSecretRead>>(async name => {
    if (name !== 'SLACK_CREDENTIAL_KEYSET_JSON') throw new Error(`unexpected secret read: ${name}`);
    return stored.keyset;
  });
  installServerSecretRead(read);
  return read;
}

describe('Slack credential keyset', () => {
  beforeEach(() => {
    stored.keyset = JSON.stringify(validKeyset());
    installKeysetRead();
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('accepts raw JSON', async () => {
    expect((await requireSlackCredentialKeyset()).active.keyId).toBe(KEY_ID);
  });

  it('accepts base64-encoded JSON', async () => {
    stored.keyset = Buffer.from(JSON.stringify(validKeyset()), 'utf8').toString('base64');

    expect((await requireSlackCredentialKeyset()).active.keyId).toBe(KEY_ID);
  });

  it('exposes the active key ID as the only private-key slot lookup target', async () => {
    const keyset = await requireSlackCredentialKeyset();

    expect(keyset.privateKeys.active).toEqual({ keyId: KEY_ID });
    expect(keyset.privateKeys.decrypt).toEqual([{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }]);
  });

  it('reports unconfigured rather than throwing from the probe', async () => {
    stored.keyset = '';

    await expect(isSlackCredentialEncryptionConfigured()).resolves.toBe(false);
    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it.each([
    ['unparseable input', 'not json at all !!'],
    ['a missing active key', JSON.stringify({ decrypt: [] })],
  ])('rejects %s', async (_label, raw) => {
    stored.keyset = raw;

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects private key material in the active public key', async () => {
    stored.keyset = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.privateKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects a non-RSA active key', async () => {
    stored.keyset = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: ec.publicKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects a keyset that can encrypt but not decrypt its own writes', async () => {
    stored.keyset = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.publicKey },
      decrypt: [{ keyId: 'some-older-key', privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects an active private key that does not match the active public key', async () => {
    stored.keyset = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.publicKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: otherRsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('parses the keyset once while the stored value stays the same, and again after it changes', async () => {
    const first = await requireSlackCredentialKeyset();
    expect(await requireSlackCredentialKeyset()).toBe(first);

    stored.keyset = Buffer.from(JSON.stringify(validKeyset()), 'utf8').toString('base64');
    expect(await requireSlackCredentialKeyset()).not.toBe(first);

    stored.keyset = 'now invalid';
    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('reads the keyset on every call, never once at module load', async () => {
    const read = installKeysetRead();

    await jest.isolateModulesAsync(async () => {
      // A fresh module registry, so this import is the module's first load.
      const isolated = await import('./credential-keyset');
      expect(read).not.toHaveBeenCalled();

      await isolated.requireSlackCredentialKeyset();
      await isolated.requireSlackCredentialKeyset();
    });

    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledWith('SLACK_CREDENTIAL_KEYSET_JSON', false);
  });

  it('propagates a failed secret read instead of reporting the keyset unconfigured or invalid', async () => {
    const readFailure = new Error('STS unavailable');
    installServerSecretRead(async () => {
      throw readFailure;
    });

    await expect(requireSlackCredentialKeyset()).rejects.toBe(readFailure);
    await expect(isSlackCredentialEncryptionConfigured()).rejects.toBe(readFailure);
  });
});
