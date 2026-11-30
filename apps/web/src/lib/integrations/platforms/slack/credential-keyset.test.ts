import { beforeEach, describe, expect, it } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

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

const mockConfig: { keyset: string | undefined } = { keyset: undefined };

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get SLACK_CREDENTIAL_KEYSET_JSON() {
    return mockConfig.keyset;
  },
}));

import {
  SlackCredentialKeysetError,
  SlackCredentialKeysetReadError,
  requireSlackCredentialKeyset,
  resetSlackCredentialKeysetCacheForTests,
} from './credential-keyset';

function validKeyset() {
  return {
    active: { keyId: KEY_ID, publicKeyPem: rsa.publicKey },
    decrypt: [{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }],
  };
}

describe('Slack credential keyset', () => {
  beforeEach(() => {
    resetSlackCredentialKeysetCacheForTests();
    mockConfig.keyset = JSON.stringify(validKeyset());
  });

  it('accepts raw JSON', async () => {
    expect((await requireSlackCredentialKeyset()).active.keyId).toBe(KEY_ID);
  });

  it('accepts base64-encoded JSON', async () => {
    mockConfig.keyset = Buffer.from(JSON.stringify(validKeyset()), 'utf8').toString('base64');

    expect((await requireSlackCredentialKeyset()).active.keyId).toBe(KEY_ID);
  });

  it('exposes the active key ID as the only private-key slot lookup target', async () => {
    const keyset = await requireSlackCredentialKeyset();

    expect(keyset.privateKeys.active).toEqual({ keyId: KEY_ID });
    expect(keyset.privateKeys.decrypt).toEqual([{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }]);
  });

  it('reports an unconfigured environment keyset', async () => {
    mockConfig.keyset = '';

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it.each(['missing', 'denied'])(
    'rejects when the selected keyset is %s, even when cached',
    async reason => {
      const envKeyset = await requireSlackCredentialKeyset();
      const originalReader = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(
        Object.assign(
          async () => {
            throw new Error(`fixture ${reason}`);
          },
          { fromSts: () => true }
        )
      );

      try {
        await expect(requireSlackCredentialKeyset()).rejects.toBeInstanceOf(
          SlackCredentialKeysetReadError
        );
        await expect(requireSlackCredentialKeyset()).rejects.not.toHaveProperty('cause');
      } finally {
        globalThis.__kilocodeServerSecretRead = originalReader;
      }
      await expect(requireSlackCredentialKeyset()).resolves.toBe(envKeyset);
    }
  );

  it.each([
    ['unparseable input', 'not json at all !!'],
    ['a missing active key', JSON.stringify({ decrypt: [] })],
  ])('rejects %s', async (_label, raw) => {
    mockConfig.keyset = raw;

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects private key material in the active public key', async () => {
    mockConfig.keyset = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.privateKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects a non-RSA active key', async () => {
    mockConfig.keyset = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: ec.publicKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects a keyset that can encrypt but not decrypt its own writes', async () => {
    mockConfig.keyset = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.publicKey },
      decrypt: [{ keyId: 'some-older-key', privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects an active private key that does not match the active public key', async () => {
    mockConfig.keyset = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.publicKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: otherRsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('memoizes so repeated calls do not re-validate', async () => {
    const first = await requireSlackCredentialKeyset();
    await expect(requireSlackCredentialKeyset()).resolves.toBe(first);
    mockConfig.keyset = 'now invalid';

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });
});
