import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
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
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SLACK_CREDENTIAL_KEYSET_JSON: JSON.stringify(validKeyset()),
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts raw JSON', async () => {
    expect((await requireSlackCredentialKeyset()).active.keyId).toBe(KEY_ID);
  });

  it('accepts base64-encoded JSON', async () => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = Buffer.from(
      JSON.stringify(validKeyset()),
      'utf8'
    ).toString('base64');

    expect((await requireSlackCredentialKeyset()).active.keyId).toBe(KEY_ID);
  });

  it('exposes the active key ID as the only private-key slot lookup target', async () => {
    const keyset = await requireSlackCredentialKeyset();

    expect(keyset.privateKeys.active).toEqual({ keyId: KEY_ID });
    expect(keyset.privateKeys.decrypt).toEqual([{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }]);
  });

  it('reports an unconfigured environment keyset', async () => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = '';

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it.each([
    ['unavailable', SlackCredentialKeysetReadError],
    ['missing', SlackCredentialKeysetError],
    ['not_granted', SlackCredentialKeysetError],
    ['denied', SlackCredentialKeysetError],
  ] as const)(
    'classifies selected keyset failure %s, even when cached',
    async (reason, ErrorClass) => {
      const envKeyset = await requireSlackCredentialKeyset();
      const originalReader = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(
        Object.assign(
          async () => {
            throw Object.assign(new Error('synthetic-private-detail'), { reason });
          },
          { fromSts: () => true }
        )
      );

      try {
        const read = requireSlackCredentialKeyset();
        await expect(read).rejects.toBeInstanceOf(ErrorClass);
        await expect(read).rejects.not.toHaveProperty('cause');
        await expect(read).rejects.not.toThrow('synthetic-private-detail');
      } finally {
        globalThis.__kilocodeServerSecretRead = originalReader;
      }
      await expect(requireSlackCredentialKeyset()).resolves.toBe(envKeyset);
    }
  );

  it.each(['', ' \t', 'synthetic-invalid-keyset'])(
    'rejects unusable selected keyset %j',
    async raw => {
      const originalReader = globalThis.__kilocodeServerSecretRead;
      installServerSecretRead(Object.assign(async () => raw, { fromSts: () => true }));
      try {
        const read = requireSlackCredentialKeyset();
        await expect(read).rejects.toBeInstanceOf(SlackCredentialKeysetError);
        await expect(read).rejects.not.toHaveProperty('cause');
        await expect(read).rejects.not.toThrow('synthetic-invalid-keyset');
      } finally {
        globalThis.__kilocodeServerSecretRead = originalReader;
      }
    }
  );

  it.each([
    ['unparseable input', 'not json at all !!'],
    ['a missing active key', JSON.stringify({ decrypt: [] })],
  ])('rejects %s', async (_label, raw) => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = raw;

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects private key material in the active public key', async () => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.privateKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects a non-RSA active key', async () => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: ec.publicKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects a keyset that can encrypt but not decrypt its own writes', async () => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.publicKey },
      decrypt: [{ keyId: 'some-older-key', privateKeyPem: rsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('rejects an active private key that does not match the active public key', async () => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = JSON.stringify({
      active: { keyId: KEY_ID, publicKeyPem: rsa.publicKey },
      decrypt: [{ keyId: KEY_ID, privateKeyPem: otherRsa.privateKey }],
    });

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });

  it('memoizes so repeated calls do not re-validate', async () => {
    const first = await requireSlackCredentialKeyset();
    await expect(requireSlackCredentialKeyset()).resolves.toBe(first);
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = 'now invalid';

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
  });
});
