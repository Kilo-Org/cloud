import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { generateKeyPairSync } from 'node:crypto';
import {
  GcpKmsAuthError,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  GcpKmsIntegrityError,
  GcpKmsRejectedError,
} from '@kilocode/encryption';
import {
  SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
  buildSlackOAuthCredentialAad,
} from '@kilocode/worker-utils/slack-credential';
import {
  createWebKmsEncrypter,
  createWebSlackKmsDecrypter,
  type WebKmsClientOptions,
} from '@/lib/gcp/kms-envelope';
import { fakeGcpKms, tamperKmsEnvelope } from '@/lib/gcp/kms-test-fake';

const testKeyPair = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const TEST_KEY_ID = 'slack-credential-key-v1';

const testKeyset = JSON.stringify({
  active: { keyId: TEST_KEY_ID, publicKeyPem: testKeyPair.publicKey },
  decrypt: [{ keyId: TEST_KEY_ID, privateKeyPem: testKeyPair.privateKey }],
});

import {
  SlackCredentialDecryptionError,
  SlackCredentialDecryptionUnavailableError,
  decryptSlackCredentialSecret,
  encryptSlackCredentialSecret,
  resolveSlackCredentialWriter,
  type SlackCredentialIdentity,
} from './credential-encryption';
import {
  SlackCredentialKeysetError,
  SlackCredentialKeysetReadError,
  requireSlackCredentialKeyset,
  resetSlackCredentialKeysetCacheForTests,
} from './credential-keyset';

const identity: SlackCredentialIdentity = {
  credentialId: 'credential-1',
  integrationId: 'integration-1',
  slackTeamId: 'T00000001',
  owner: { type: 'org', id: 'organization-1' },
  credentialVersion: 1,
};

const BOT_TOKEN = 'xoxb-not-a-real-token';

describe('Slack credential encryption', () => {
  beforeEach(() => {
    resetSlackCredentialKeysetCacheForTests();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      SLACK_CREDENTIAL_KEYSET_JSON: testKeyset,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('round-trips a secret and does not leak the plaintext into the envelope', async () => {
    const { active } = await requireSlackCredentialKeyset();
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
      activeKey: active,
    });

    expect(ciphertext).not.toContain(BOT_TOKEN);
    expect(JSON.parse(ciphertext)).toMatchObject({
      scheme: SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      version: 1,
      keyId: TEST_KEY_ID,
    });
    await expect(decryptSlackCredentialSecret(ciphertext, identity, 'access')).resolves.toBe(
      BOT_TOKEN
    );
  });

  it('binds the ciphertext to the secret kind', async () => {
    const { active } = await requireSlackCredentialKeyset();
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
      activeKey: active,
    });

    await expect(decryptSlackCredentialSecret(ciphertext, identity, 'refresh')).rejects.toThrow(
      SlackCredentialDecryptionError
    );
  });

  // Each case is a way an attacker with database rows could try to reuse ciphertext.
  it.each([
    ['a different credential row', { credentialId: 'credential-2' }],
    ['a different integration', { integrationId: 'integration-2' }],
    ['a different Slack workspace', { slackTeamId: 'T00000002' }],
    ['a different owner id', { owner: { type: 'org', id: 'organization-2' } as const }],
    ['a different owner type', { owner: { type: 'user', id: 'organization-1' } as const }],
    ['a bumped credential version', { credentialVersion: 2 }],
  ])('refuses to decrypt under %s', async (_label, override) => {
    const { active } = await requireSlackCredentialKeyset();
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
      activeKey: active,
    });

    await expect(
      decryptSlackCredentialSecret(ciphertext, { ...identity, ...override }, 'access')
    ).rejects.toThrow(SlackCredentialDecryptionError);
  });

  it('does not include the underlying error message in the thrown error', async () => {
    const { active } = await requireSlackCredentialKeyset();
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
      activeKey: active,
    });

    try {
      await decryptSlackCredentialSecret(
        ciphertext,
        { ...identity, credentialVersion: 2 },
        'access'
      );
      throw new Error('Expected decryption to fail');
    } catch (error) {
      expect(error).toBeInstanceOf(SlackCredentialDecryptionError);
      expect((error as SlackCredentialDecryptionError).message).toBe(
        'Failed to decrypt Slack access token'
      );
      expect((error as SlackCredentialDecryptionError).kind).toBe('access');
    }
  });

  it('rejects an envelope written under a different scheme', async () => {
    const { active } = await requireSlackCredentialKeyset();
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
      activeKey: active,
    });
    const foreign = JSON.stringify({ ...JSON.parse(ciphertext), scheme: 'some-other-scheme' });

    await expect(decryptSlackCredentialSecret(foreign, identity, 'access')).rejects.toThrow(
      SlackCredentialDecryptionError
    );
  });
});

describe('Slack credential runtime policy', () => {
  beforeEach(() => {
    resetSlackCredentialKeysetCacheForTests();
    // An unusable keyset: any read that reaches the RSA path fails with a keyset error.
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      SLACK_CREDENTIAL_KEYSET_JSON: 'not-a-keyset',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function sealKms(kms: { options: WebKmsClientOptions }, kind: 'access' | 'refresh') {
    return createWebKmsEncrypter('slack-oauth', kms.options).encrypt(
      BOT_TOKEN,
      buildSlackOAuthCredentialAad({ ...identity, kind })
    );
  }

  it('opens a KMS envelope without reading the RSA keyset', async () => {
    const kms = fakeGcpKms();
    const ciphertext = await sealKms(kms, 'access');

    await expect(requireSlackCredentialKeyset()).rejects.toThrow(SlackCredentialKeysetError);
    await expect(
      decryptSlackCredentialSecret(
        ciphertext,
        identity,
        'access',
        undefined,
        createWebSlackKmsDecrypter(kms.options)
      )
    ).resolves.toBe(BOT_TOKEN);
  });

  it.each([
    ['another secret kind', identity, 'refresh' as const],
    ['a bumped credential version', { ...identity, credentialVersion: 2 }, 'access' as const],
    ['another Slack workspace', { ...identity, slackTeamId: 'T00000002' }, 'access' as const],
  ])('refuses a KMS envelope read under %s', async (_label, readIdentity, kind) => {
    const kms = fakeGcpKms();
    const ciphertext = await sealKms(kms, 'access');

    await expect(
      decryptSlackCredentialSecret(
        ciphertext,
        readIdentity,
        kind,
        undefined,
        createWebSlackKmsDecrypter(kms.options)
      )
    ).rejects.toThrow(SlackCredentialDecryptionError);
  });

  it('never falls back to RSA for a tampered KMS envelope and leaks nothing', async () => {
    const kms = fakeGcpKms();
    const tampered = tamperKmsEnvelope(await sealKms(kms, 'access'));

    const failure = await decryptSlackCredentialSecret(
      tampered,
      identity,
      'access',
      undefined,
      createWebSlackKmsDecrypter(kms.options)
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SlackCredentialDecryptionError);
    expect(failure).toMatchObject({ message: 'Failed to decrypt Slack access token' });
    expect(failure).not.toHaveProperty('cause');
  });

  it('keeps a Cloud KMS outage retryable and a refused identity non-retryable', async () => {
    const kms = fakeGcpKms();
    const ciphertext = await sealKms(kms, 'access');
    const read = () =>
      decryptSlackCredentialSecret(
        ciphertext,
        identity,
        'access',
        undefined,
        createWebSlackKmsDecrypter(kms.options)
      );

    kms.failWith(503);
    await expect(read()).rejects.toThrow(SlackCredentialKeysetReadError);
    kms.failWith(403);
    await expect(read()).rejects.toBeInstanceOf(SlackCredentialDecryptionUnavailableError);
  });

  it.each([
    ['auth', new GcpKmsAuthError('refused', 403)],
    ['configuration', new GcpKmsConfigurationError('misconfigured')],
    ['format', new GcpKmsFormatError('unusable response')],
    ['kms_crc32c integrity', new GcpKmsIntegrityError('CRC32C mismatch', 'kms_crc32c')],
  ])('marks a Cloud KMS %s failure as unavailable, not unreadable', async (_label, error) => {
    const ciphertext = await sealKms(fakeGcpKms(), 'access');
    const kmsDecrypter = {
      decrypt: jest.fn(async () => {
        throw error;
      }),
    };

    await expect(
      decryptSlackCredentialSecret(ciphertext, identity, 'access', undefined, kmsDecrypter)
    ).rejects.toBeInstanceOf(SlackCredentialDecryptionUnavailableError);
  });

  it('still treats a Cloud KMS envelope authentication failure as a permanent decryption failure', async () => {
    const ciphertext = await sealKms(fakeGcpKms(), 'access');
    const kmsDecrypter = {
      decrypt: jest.fn(async () => {
        throw new GcpKmsIntegrityError('Envelope authentication failed', 'envelope_auth');
      }),
    };

    const failure = await decryptSlackCredentialSecret(
      ciphertext,
      identity,
      'access',
      undefined,
      kmsDecrypter
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SlackCredentialDecryptionError);
    expect(failure).not.toBeInstanceOf(SlackCredentialDecryptionUnavailableError);
  });

  it('still treats a Cloud KMS rejected request as a permanent decryption failure', async () => {
    const ciphertext = await sealKms(fakeGcpKms(), 'access');
    const kmsDecrypter = {
      decrypt: jest.fn(async () => {
        throw new GcpKmsRejectedError('rejected', 400);
      }),
    };

    const failure = await decryptSlackCredentialSecret(
      ciphertext,
      identity,
      'access',
      undefined,
      kmsDecrypter
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SlackCredentialDecryptionError);
    expect(failure).not.toBeInstanceOf(SlackCredentialDecryptionUnavailableError);
  });

  it('refuses a KMS envelope outside Vercel production without any token exchange', async () => {
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';
    const ciphertext = await sealKms(fakeGcpKms(), 'access');
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(decryptSlackCredentialSecret(ciphertext, identity, 'access')).rejects.toThrow(
      SlackCredentialDecryptionError
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a legacy RSA envelope in production without reading the keyset', async () => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
      activeKey: { keyId: TEST_KEY_ID, publicKeyPem: testKeyPair.publicKey },
    });
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    const readKeyset = jest.fn(() => testKeyset);
    Object.defineProperty(process.env, 'SLACK_CREDENTIAL_KEYSET_JSON', { get: readKeyset });

    await expect(decryptSlackCredentialSecret(ciphertext, identity, 'access')).rejects.toThrow(
      SlackCredentialDecryptionError
    );
    expect(readKeyset).not.toHaveBeenCalled();
  });

  it('allows an offline operator script with an explicit legacy keyset to verify a legacy RSA row', async () => {
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
      activeKey: { keyId: TEST_KEY_ID, publicKeyPem: testKeyPair.publicKey },
    });
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';

    await expect(
      decryptSlackCredentialSecret(ciphertext, identity, 'access', {
        active: { keyId: TEST_KEY_ID, privateKeyPem: testKeyPair.privateKey },
      })
    ).resolves.toBe(BOT_TOKEN);
  });

  it('writes a KMS envelope that the reader opens with no RSA keyset', async () => {
    const kms = fakeGcpKms();
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'refresh', {
      kmsEncrypter: createWebKmsEncrypter('slack-oauth', kms.options),
    });

    expect(ciphertext).not.toContain(BOT_TOKEN);
    expect(JSON.parse(ciphertext)).toMatchObject({ scheme: 'gcp-kms-aes-256-gcm' });
    await expect(
      decryptSlackCredentialSecret(
        ciphertext,
        identity,
        'refresh',
        undefined,
        createWebSlackKmsDecrypter(kms.options)
      )
    ).resolves.toBe(BOT_TOKEN);
    await expect(
      decryptSlackCredentialSecret(
        ciphertext,
        identity,
        'access',
        undefined,
        createWebSlackKmsDecrypter(kms.options)
      )
    ).rejects.toThrow(SlackCredentialDecryptionError);
  });

  it('resolves the KMS writer in Vercel production without reading the RSA keyset', async () => {
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';

    // `beforeEach` installs an unusable keyset; an RSA read would throw here.
    const writer = await resolveSlackCredentialWriter();
    expect(writer.kmsEncrypter).toBeDefined();
    expect(writer.activeKey).toBeUndefined();
  });

  it('fails closed on a KMS write failure and never falls back to RSA', async () => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = testKeyset;
    const kms = fakeGcpKms();
    kms.failWith(503);

    await expect(
      encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
        kmsEncrypter: createWebKmsEncrypter('slack-oauth', kms.options),
      })
    ).rejects.toThrow();

    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
    await expect(encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access')).rejects.toThrow();
  });

  it('keeps the RSA writer outside Vercel production', async () => {
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = testKeyset;
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_TARGET_ENV = 'preview';

    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access');
    expect(JSON.parse(ciphertext)).toMatchObject({
      scheme: SLACK_OAUTH_CREDENTIAL_ENVELOPE_SCHEME,
      keyId: TEST_KEY_ID,
    });
    await expect(decryptSlackCredentialSecret(ciphertext, identity, 'access')).resolves.toBe(
      BOT_TOKEN
    );
  });

  it('keeps legacy RSA envelopes on the keyset path', async () => {
    // `process.env` is the replaced copy from `beforeEach`, restored after the test.
    process.env.SLACK_CREDENTIAL_KEYSET_JSON = testKeyset;
    const { active } = await requireSlackCredentialKeyset();
    const ciphertext = await encryptSlackCredentialSecret(BOT_TOKEN, identity, 'access', {
      activeKey: active,
    });
    const kmsDecrypter = { decrypt: jest.fn(async () => 'unexpected') };

    await expect(
      decryptSlackCredentialSecret(ciphertext, identity, 'access', undefined, kmsDecrypter)
    ).resolves.toBe(BOT_TOKEN);
    expect(kmsDecrypter.decrypt).not.toHaveBeenCalled();
  });
});
