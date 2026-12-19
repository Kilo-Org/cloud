import { beforeAll, describe, expect, it, vi } from 'vitest';
import { constants, createCipheriv, generateKeyPairSync, publicEncrypt, randomBytes } from 'crypto';
import type { GcpFederatedBinding } from '@kilocode/encryption';
import {
  buildKiloClawChannelSecretAad,
  buildKiloClawEnvSecretAad,
  buildKiloClawGoogleTarballAad,
  createKiloClawEnvelopeReader,
  createKiloClawKmsDecrypter,
  createKiloClawKmsEncrypter,
  decryptChannelTokens,
  decryptKiloClawEnvelope,
  KILOCLAW_KMS_KEY_NAME,
  mergeEnvVarsWithSecrets,
} from './kms-envelope';
import {
  EncryptedEnvelopeSchema,
  GoogleCredentialsSchema,
  type EncryptedChannelTokens,
  type EncryptedEnvelope,
  type LegacyRsaEnvelope,
} from './schemas/instance-config';
import { buildEnvVars } from './gateway/env';
import { createMockEnv } from './test-utils';

function crc32c(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  }
  return String((crc ^ 0xffffffff) >>> 0);
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unb64 = (value: string) => Uint8Array.from(Buffer.from(value, 'base64'));

/** Fake Cloud KMS behind a federated binding: wraps a DEK under (key, AAD) in memory. */
function fakeKmsBinding() {
  const urls: string[] = [];
  const wrapped = new Map<string, { key: string; aad: string; dek: string }>();
  const binding: GcpFederatedBinding = {
    async fetch(input, init) {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      const match = /^https:\/\/cloudkms\.googleapis\.com\/v1\/(.+):(encrypt|decrypt)$/.exec(url);
      if (!match) return new Response('not found', { status: 404 });
      const [, key, operation] = match;
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        string
      >;
      if (operation === 'encrypt') {
        const ciphertext = b64(crypto.getRandomValues(new Uint8Array(48)));
        wrapped.set(ciphertext, {
          key,
          aad: body.additionalAuthenticatedData,
          dek: body.plaintext,
        });
        return Response.json({
          name: `${key}/cryptoKeyVersions/1`,
          ciphertext,
          ciphertextCrc32c: crc32c(unb64(ciphertext)),
          verifiedPlaintextCrc32c: true,
          verifiedAdditionalAuthenticatedDataCrc32c: true,
        });
      }
      const entry = wrapped.get(body.ciphertext);
      if (!entry || entry.key !== key || entry.aad !== body.additionalAuthenticatedData) {
        return Response.json(
          { error: { code: 400, message: 'Decryption failed' } },
          { status: 400 }
        );
      }
      return Response.json({ plaintext: entry.dek, plaintextCrc32c: crc32c(unb64(entry.dek)) });
    },
  };
  return { binding, urls };
}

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

async function kmsEncrypt(
  binding: GcpFederatedBinding,
  value: string,
  aad: string
): Promise<EncryptedEnvelope> {
  const serialized = await createKiloClawKmsEncrypter({ KMS_GCP: binding })?.encrypt(value, aad);
  return EncryptedEnvelopeSchema.parse(JSON.parse(serialized ?? 'null'));
}

describe('KiloClaw KMS factories', () => {
  it('return null without the KMS_GCP binding', () => {
    expect(createKiloClawKmsEncrypter({})).toBeNull();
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
