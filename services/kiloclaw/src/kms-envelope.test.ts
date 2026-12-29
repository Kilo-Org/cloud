import { beforeAll, describe, expect, it, vi } from 'vitest';
import { constants, createCipheriv, generateKeyPairSync, publicEncrypt, randomBytes } from 'crypto';
import {
  buildKiloClawChannelSecretAad,
  buildKiloClawEnvSecretAad,
  buildKiloClawGoogleTarballAad,
} from '@kilocode/kiloclaw-secret-catalog';
import {
  assertWritableKiloClawEnvelope,
  assertWritableKiloClawEnvelopes,
  createKiloClawEnvelopeReader,
  createKiloClawKmsDecrypter,
  decryptChannelTokens,
  decryptKiloClawEnvelope,
  KILOCLAW_KMS_KEY_NAME,
  LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE,
  mergeEnvVarsWithSecrets,
} from './kms-envelope';
import {
  GoogleCredentialsSchema,
  type EncryptedChannelTokens,
  type EncryptedEnvelope,
  type LegacyRsaEnvelope,
} from './schemas/instance-config';
import { buildEnvVars } from './gateway/env';
import {
  createMockEnv,
  fakeKmsBinding,
  sealKiloClawTestEnvelope as kmsEncrypt,
} from './test-utils';

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');

function rsaEncrypt(value: string, publicKeyPem: string): LegacyRsaEnvelope {
  const dek = randomBytes(32);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-gcm', dek, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const encryptedDEK = publicEncrypt(
    { key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    dek
  );
  return {
    encryptedData: Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString('base64'),
    encryptedDEK: encryptedDEK.toString('base64'),
    algorithm: 'rsa-aes-256-gcm',
    version: 1,
  };
}

let publicKey: string;
let privateKey: string;

beforeAll(() => {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  publicKey = pair.publicKey;
  privateKey = pair.privateKey;
});

describe('KiloClaw KMS decrypter', () => {
  it('returns null without the KMS_GCP binding', () => {
    expect(createKiloClawKmsDecrypter({})).toBeNull();
  });
});

describe('canonical AAD builders', () => {
  it('bind the sandboxId into every AAD', () => {
    expect(buildKiloClawEnvSecretAad('sb-1', 'API_KEY')).toBe(
      'kiloclaw-secret:v1:sb-1:env:API_KEY'
    );
    expect(buildKiloClawChannelSecretAad('sb-1', 'telegramBotToken')).toBe(
      'kiloclaw-secret:v1:sb-1:channel:telegramBotToken'
    );
    expect(buildKiloClawGoogleTarballAad('sb-1')).toBe('kiloclaw-secret:v1:sb-1:google:tarball');
  });

  it('reject empty or colon-containing parts', () => {
    expect(() => buildKiloClawEnvSecretAad('', 'API_KEY')).toThrow('Invalid AAD sandboxId');
    expect(() => buildKiloClawEnvSecretAad('a:b', 'API_KEY')).toThrow('Invalid AAD sandboxId');
    expect(() => buildKiloClawEnvSecretAad('sb-1', 'A:B')).toThrow('Invalid AAD env var name');
    expect(() => buildKiloClawChannelSecretAad('sb-1', '')).toThrow('Invalid AAD channel field');
    expect(() => buildKiloClawGoogleTarballAad('')).toThrow('Invalid AAD sandboxId');
  });
});

describe('decryptKiloClawEnvelope', () => {
  it('round-trips env secrets, channels, and the gog tarball through KMS without the RSA key', async () => {
    const { binding, urls } = fakeKmsBinding();
    const sandboxId = 'sandbox-a';
    const env = createMockEnv({ KMS_GCP: binding, AGENT_ENV_VARS_PRIVATE_KEY: undefined });
    const tarball = Buffer.from('fake-tarball').toString('base64');

    const result = await buildEnvVars(env, sandboxId, 'gateway-secret', {
      encryptedSecrets: {
        API_KEY: await kmsEncrypt(
          binding,
          'kms-secret',
          buildKiloClawEnvSecretAad(sandboxId, 'API_KEY')
        ),
        // The DO mirrors channel envelopes into encryptedSecrets under the env var name.
        TELEGRAM_BOT_TOKEN: await kmsEncrypt(
          binding,
          'tg-token',
          buildKiloClawChannelSecretAad(sandboxId, 'telegramBotToken')
        ),
      },
      channels: {
        telegramBotToken: await kmsEncrypt(
          binding,
          'tg-token',
          buildKiloClawChannelSecretAad(sandboxId, 'telegramBotToken')
        ),
      },
      googleCredentials: GoogleCredentialsSchema.parse({
        gogConfigTarball: await kmsEncrypt(
          binding,
          tarball,
          buildKiloClawGoogleTarballAad(sandboxId)
        ),
      }),
    });

    expect(result.sensitive.API_KEY).toBe('kms-secret');
    expect(result.sensitive.TELEGRAM_BOT_TOKEN).toBe('tg-token');
    expect(result.sensitive.KILOCLAW_GOG_CONFIG_TARBALL).toBe(tarball);
    expect(
      urls.every(url =>
        url.startsWith(`https://cloudkms.googleapis.com/v1/${KILOCLAW_KMS_KEY_NAME}:`)
      )
    ).toBe(true);
  });

  it('refuses an envelope encrypted for sandbox-a when read for sandbox-b', async () => {
    const { binding } = fakeKmsBinding();
    const envelope = await kmsEncrypt(
      binding,
      'secret',
      buildKiloClawEnvSecretAad('sandbox-a', 'API_KEY')
    );
    const reader = createKiloClawEnvelopeReader({ KMS_GCP: binding });

    await expect(
      mergeEnvVarsWithSecrets('sandbox-b', undefined, { API_KEY: envelope }, reader)
    ).rejects.toThrow();
    await expect(
      mergeEnvVarsWithSecrets('sandbox-a', undefined, { API_KEY: envelope }, reader)
    ).resolves.toEqual({ API_KEY: 'secret' });
  });

  it('refuses an AAD mismatch between env var names', async () => {
    const { binding } = fakeKmsBinding();
    const envelope = await kmsEncrypt(binding, 'secret', buildKiloClawEnvSecretAad('sb', 'A_KEY'));
    const reader = createKiloClawEnvelopeReader({ KMS_GCP: binding });

    await expect(
      reader.decrypt(envelope, buildKiloClawEnvSecretAad('sb', 'B_KEY'))
    ).rejects.toThrow();
  });

  it('never falls back to RSA for a tampered gcp-kms envelope', async () => {
    const { binding } = fakeKmsBinding();
    const aad = buildKiloClawEnvSecretAad('sb', 'API_KEY');
    const envelope = await kmsEncrypt(binding, 'secret', aad);
    const legacyPrivateKey = vi.fn(async () => privateKey);
    const deps = { kms: createKiloClawKmsDecrypter({ KMS_GCP: binding }), legacyPrivateKey };
    const tampered = { ...envelope, tag: b64(new Uint8Array(16)) } as EncryptedEnvelope;

    await expect(decryptKiloClawEnvelope(tampered, aad, deps)).rejects.toThrow();
    await expect(
      decryptKiloClawEnvelope({ ...envelope, iv: 'bad' } as EncryptedEnvelope, aad, deps)
    ).rejects.toThrow();
    expect(legacyPrivateKey).not.toHaveBeenCalled();
  });

  it('requires KMS_GCP for gcp-kms envelopes even when the RSA key is present', async () => {
    const { binding } = fakeKmsBinding();
    const aad = buildKiloClawEnvSecretAad('sb', 'API_KEY');
    const envelope = await kmsEncrypt(binding, 'secret', aad);
    const reader = createKiloClawEnvelopeReader({ AGENT_ENV_VARS_PRIVATE_KEY: privateKey });

    await expect(reader.decrypt(envelope, aad)).rejects.toThrow('KMS_GCP binding is required');
  });

  it('fails closed on legacy RSA envelopes when KMS_GCP is bound even if AGENT_ENV_VARS_PRIVATE_KEY is set', async () => {
    const { binding } = fakeKmsBinding();
    const legacyEnvelope = rsaEncrypt('secret', publicKey);
    const reader = createKiloClawEnvelopeReader({
      KMS_GCP: binding,
      AGENT_ENV_VARS_PRIVATE_KEY: privateKey,
    });

    await expect(
      reader.decrypt(legacyEnvelope, buildKiloClawEnvSecretAad('sb', 'API_KEY'))
    ).rejects.toThrow(LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE);
  });

  it('rejects production RSA reads and writes even without a KMS binding', async () => {
    const env = { WORKER_ENV: 'production', AGENT_ENV_VARS_PRIVATE_KEY: privateKey };
    const legacy = rsaEncrypt('secret', publicKey);
    await expect(createKiloClawEnvelopeReader(env).decrypt(legacy, 'aad')).rejects.toThrow(
      LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE
    );
    expect(() => assertWritableKiloClawEnvelopes(env, { API_KEY: legacy })).toThrow(
      LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE
    );
  });

  it('rejects writing legacy RSA envelopes when KMS_GCP is bound and allows local RSA', async () => {
    const { binding } = fakeKmsBinding();
    const legacyEnvelope = rsaEncrypt('secret', publicKey);
    const kmsEnvelope = await kmsEncrypt(
      binding,
      'secret',
      buildKiloClawEnvSecretAad('sb', 'API_KEY')
    );

    expect(() => assertWritableKiloClawEnvelope({ KMS_GCP: binding }, legacyEnvelope)).toThrow(
      LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE
    );
    expect(() =>
      assertWritableKiloClawEnvelopes({ KMS_GCP: binding }, { API_KEY: legacyEnvelope })
    ).toThrow(LEGACY_RSA_ENVELOPE_RETIRED_MESSAGE);
    expect(() => assertWritableKiloClawEnvelope({ KMS_GCP: binding }, kmsEnvelope)).not.toThrow();
    expect(() => assertWritableKiloClawEnvelope({}, legacyEnvelope)).not.toThrow();
  });

  it('keeps the legacy RSA no-AAD path unchanged, including with an unset sandboxId', async () => {
    const reader = createKiloClawEnvelopeReader({ AGENT_ENV_VARS_PRIVATE_KEY: privateKey });
    const channels: EncryptedChannelTokens = {
      telegramBotToken: rsaEncrypt('tg-token', publicKey),
      slackBotToken: rsaEncrypt('slack-bot', publicKey),
    };

    await expect(decryptChannelTokens('', channels, reader)).resolves.toEqual({
      TELEGRAM_BOT_TOKEN: 'tg-token',
      SLACK_BOT_TOKEN: 'slack-bot',
    });
    await expect(
      mergeEnvVarsWithSecrets(
        'sb',
        { API_KEY: 'plain', PORT: '3000' },
        { API_KEY: rsaEncrypt('encrypted', publicKey) },
        reader
      )
    ).resolves.toEqual({ API_KEY: 'encrypted', PORT: '3000' });
  });

  it('reports a missing RSA key for legacy envelopes', async () => {
    const reader = createKiloClawEnvelopeReader({});
    await expect(
      mergeEnvVarsWithSecrets('sb', undefined, { API_KEY: rsaEncrypt('x', publicKey) }, reader)
    ).rejects.toThrow('AGENT_ENV_VARS_PRIVATE_KEY is required to decrypt legacy RSA envelopes');
  });

  it('skips unknown channel keys', async () => {
    const reader = createKiloClawEnvelopeReader({ AGENT_ENV_VARS_PRIVATE_KEY: privateKey });
    const channels = {
      unknownFutureToken: rsaEncrypt('x', publicKey),
      telegramBotToken: rsaEncrypt('tg-token', publicKey),
    } as unknown as EncryptedChannelTokens;

    await expect(decryptChannelTokens('sb', channels, reader)).resolves.toEqual({
      TELEGRAM_BOT_TOKEN: 'tg-token',
    });
  });
});
