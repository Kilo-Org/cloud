import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildAgentEnvVarAad,
  buildAgentProfileVarAad,
  EncryptionConfigurationError,
  EncryptionFormatError,
  encryptWithPublicKey,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  GcpKmsRejectedError,
} from '@kilocode/encryption';
import {
  CLOUD_AGENT_KMS_BYOC_KEY_NAME,
  CLOUD_AGENT_KMS_ENV_KEY_NAME,
  cloudAgentEnvelopeKeys,
  createCloudAgentKmsDecrypter,
  ENVELOPE_OPEN_CONCURRENCY,
  forEachWithConcurrency,
  hasLegacyRsaNetworkSecrets,
  hasLegacyRsaProfileEnvelope,
  mergeEnvVarsWithStoredSecrets,
  openStoredEnvelope,
  openStoredSecrets,
  type CloudAgentKmsKey,
} from './kms-envelope.js';
import { fakeKmsBinding } from '../test/helpers/fake-kms.js';

const OWNER = { type: 'organization', id: '11111111-1111-4111-8111-111111111111' } as const;
const OTHER_OWNER = { type: 'organization', id: '22222222-2222-4222-8222-222222222222' } as const;

const rsa = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('cloud-agent-next KMS envelope decrypter', () => {
  it('returns null without the KMS_GCP binding', () => {
    expect(createCloudAgentKmsDecrypter({}, 'byoc-credentials')).toBeNull();
    expect(createCloudAgentKmsDecrypter({}, 'cloud-agent-env')).toBeNull();
  });

  it.each<[CloudAgentKmsKey, string]>([
    ['byoc-credentials', CLOUD_AGENT_KMS_BYOC_KEY_NAME],
    ['cloud-agent-env', CLOUD_AGENT_KMS_ENV_KEY_NAME],
  ])('decrypts a %s envelope with no bearer token', async (key, keyName) => {
    const kms = fakeKmsBinding();
    const aad = `${key}:v1:session-1`;
    const envelope = await kms.seal(key, 'secret-value', aad);

    const plaintext = await createCloudAgentKmsDecrypter({ KMS_GCP: kms.binding }, key)?.decrypt(
      envelope,
      aad
    );

    expect(plaintext).toBe('secret-value');
    expect(kms.calls).toEqual([
      { url: `https://cloudkms.googleapis.com/v1/${keyName}:decrypt`, authorization: null },
    ]);
  });
});

describe('openStoredEnvelope', () => {
  const aad = buildAgentEnvVarAad(OWNER, 'API_TOKEN');

  it('opens a KMS envelope with its carried row AAD and never reads the RSA key', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'kms-value', aad);

    await expect(
      openStoredEnvelope(
        { ...envelope, aad },
        cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env')
      )
    ).resolves.toBe('kms-value');
  });

  it('opens a legacy RSA envelope with no AAD, exactly as before', async () => {
    const legacy = encryptWithPublicKey('legacy-value', rsa.publicKey);

    await expect(
      openStoredEnvelope(
        legacy,
        cloudAgentEnvelopeKeys({ AGENT_ENV_VARS_PRIVATE_KEY: rsa.privateKey }, 'cloud-agent-env')
      )
    ).resolves.toBe('legacy-value');
  });

  it.each(['byoc-credentials', 'cloud-agent-env'] as const)(
    'refuses a legacy %s envelope without reading the RSA key when KMS is bound',
    async key => {
      const kms = fakeKmsBinding();
      const readKey = vi.fn(() => rsa.privateKey);
      const env = {
        KMS_GCP: kms.binding,
        get AGENT_ENV_VARS_PRIVATE_KEY() {
          return readKey();
        },
      };

      await expect(
        openStoredEnvelope(
          encryptWithPublicKey('legacy-value', rsa.publicKey),
          cloudAgentEnvelopeKeys(env, key)
        )
      ).rejects.toBeInstanceOf(EncryptionFormatError);
      expect(readKey).not.toHaveBeenCalled();
      expect(kms.calls).toEqual([]);
    }
  );

  it('refuses a legacy production snapshot even if the KMS binding is missing', async () => {
    const readKey = vi.fn(() => rsa.privateKey);
    const env = {
      ENVIRONMENT: 'production',
      get AGENT_ENV_VARS_PRIVATE_KEY() {
        return readKey();
      },
    };
    await expect(
      openStoredEnvelope(
        encryptWithPublicKey('legacy-snapshot-value', rsa.publicKey),
        cloudAgentEnvelopeKeys(env, 'cloud-agent-env')
      )
    ).rejects.toBeInstanceOf(EncryptionFormatError);
    expect(readKey).not.toHaveBeenCalled();
  });

  it('refuses a legacy production byoc-credentials snapshot even if the KMS binding is missing', async () => {
    const readKey = vi.fn(() => rsa.privateKey);
    const env = {
      ENVIRONMENT: 'production',
      get AGENT_ENV_VARS_PRIVATE_KEY() {
        return readKey();
      },
    };
    await expect(
      openStoredEnvelope(
        encryptWithPublicKey('legacy-snapshot-value', rsa.publicKey),
        cloudAgentEnvelopeKeys(env, 'byoc-credentials')
      )
    ).rejects.toBeInstanceOf(EncryptionFormatError);
    expect(readKey).not.toHaveBeenCalled();
  });

  it('refuses a KMS envelope carried under another row AAD', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'kms-value', aad);

    await expect(
      openStoredEnvelope(
        { ...envelope, aad: buildAgentEnvVarAad(OTHER_OWNER, 'API_TOKEN') },
        cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env')
      )
    ).rejects.toBeInstanceOf(GcpKmsRejectedError);
    await expect(
      openStoredEnvelope(
        { ...envelope, aad: buildAgentProfileVarAad(OWNER.id, 'API_TOKEN') },
        cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env')
      )
    ).rejects.toBeInstanceOf(GcpKmsRejectedError);
  });

  it('refuses a KMS envelope sealed under another CryptoKey before calling Cloud KMS', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('byoc-credentials', 'kms-value', aad);

    await expect(
      openStoredEnvelope(
        { ...envelope, aad },
        cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env')
      )
    ).rejects.toBeInstanceOf(GcpKmsFormatError);
    expect(kms.calls).toEqual([]);
  });

  it.each([
    ['a tampered IV', { iv: 'AAAA' }],
    ['a missing AAD', { aad: undefined }],
    ['an empty AAD', { aad: '' }],
    ['a smuggled legacy field', { encryptedDEK: 'AAAA' }],
  ])('refuses a KMS envelope with %s without falling back to RSA', async (_label, change) => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'kms-value', aad);

    await expect(
      openStoredEnvelope(
        { ...envelope, aad, ...change },
        cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env')
      )
    ).rejects.toBeInstanceOf(GcpKmsFormatError);
    expect(kms.calls).toEqual([]);
  });

  it('fails closed on a KMS envelope where the Worker has no KMS binding', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'kms-value', aad);

    await expect(
      openStoredEnvelope(
        { ...envelope, aad },
        cloudAgentEnvelopeKeys({ AGENT_ENV_VARS_PRIVATE_KEY: rsa.privateKey }, 'cloud-agent-env')
      )
    ).rejects.toBeInstanceOf(GcpKmsConfigurationError);
  });

  it('refuses a legacy envelope without the RSA key and an unrecognized value', async () => {
    const keys = cloudAgentEnvelopeKeys({}, 'cloud-agent-env');
    await expect(
      openStoredEnvelope(encryptWithPublicKey('legacy-value', rsa.publicKey), keys)
    ).rejects.toBeInstanceOf(EncryptionConfigurationError);
    await expect(openStoredEnvelope({ value: 'plain' }, keys)).rejects.toBeInstanceOf(
      EncryptionFormatError
    );
  });
});

/** Lets every other runner reach its own await, without a wall-clock wait. */
async function yieldTurns(): Promise<void> {
  for (let turn = 0; turn < 3; turn++) await Promise.resolve();
}

describe('forEachWithConcurrency', () => {
  it('keeps at most the bounded number of opens in flight and visits every item', async () => {
    let inFlight = 0;
    let peak = 0;
    const visited: number[] = [];
    await forEachWithConcurrency(
      Array.from({ length: 30 }, (_, index) => index),
      async index => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await yieldTurns();
        visited.push(index);
        inFlight -= 1;
      }
    );
    expect(peak).toBe(ENVELOPE_OPEN_CONCURRENCY);
    expect(visited.sort((a, b) => a - b)).toEqual(Array.from({ length: 30 }, (_, index) => index));
  });

  it('stops starting new work after a failure and rejects with it', async () => {
    const started: number[] = [];
    await expect(
      forEachWithConcurrency(
        Array.from({ length: 30 }, (_, index) => index),
        async index => {
          started.push(index);
          if (index === 0) throw new Error('first failed');
          await yieldTurns();
        }
      )
    ).rejects.toThrow('first failed');
    expect(started.length).toBeLessThan(30);
  });
});

describe('openStoredSecrets', () => {
  it('opens local legacy secrets and reads the RSA key only once', async () => {
    const readKey = vi.fn(() => rsa.privateKey);
    const keys = cloudAgentEnvelopeKeys(
      {
        get AGENT_ENV_VARS_PRIVATE_KEY() {
          return readKey();
        },
      },
      'cloud-agent-env'
    );

    await expect(
      mergeEnvVarsWithStoredSecrets(
        { PLAIN: 'plain', LEGACY_ONE: 'overridden' },
        {
          LEGACY_ONE: encryptWithPublicKey('legacy-one', rsa.publicKey),
          LEGACY_TWO: encryptWithPublicKey('legacy-two', rsa.publicKey),
        },
        keys
      )
    ).resolves.toEqual({
      PLAIN: 'plain',
      LEGACY_ONE: 'legacy-one',
      LEGACY_TWO: 'legacy-two',
    });
    expect(readKey).toHaveBeenCalledOnce();
  });

  it('opens a KMS-only record without the RSA key', async () => {
    const kms = fakeKmsBinding();
    const aad = buildAgentEnvVarAad(OWNER, 'KMS_TOKEN');
    const envelope = await kms.seal('cloud-agent-env', 'kms-value', aad);

    await expect(
      openStoredSecrets(
        { KMS_TOKEN: { ...envelope, aad } },
        cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env')
      )
    ).resolves.toEqual({ KMS_TOKEN: 'kms-value' });
  });
});

describe('hasLegacyRsaNetworkSecrets and hasLegacyRsaProfileEnvelope', () => {
  it('flags legacy RSA envelopes across encryptedSecrets, networkSecrets, and MCP maps while allowing KMS, plaintext MCP, and AWS SSM entries', async () => {
    const kms = fakeKmsBinding();
    const aad = buildAgentEnvVarAad(OWNER, 'KMS_TOKEN');
    const kmsEnv = { ...(await kms.seal('cloud-agent-env', 'kms-value', aad)), aad };
    const legacyEnv = encryptWithPublicKey('legacy-value', rsa.publicKey);

    expect(
      hasLegacyRsaNetworkSecrets({
        KMS_SECRET: { envelope: kmsEnv, allowedHosts: ['api.example.com'], locations: ['header'] },
        AWS_SECRET: {
          aws: { installation: 'inst-1', parameter: '/app/token', version: 1 },
          allowedHosts: ['api.example.com'],
          locations: ['header'],
        },
      })
    ).toBe(false);
    expect(
      hasLegacyRsaNetworkSecrets({
        LEGACY_SECRET: {
          envelope: legacyEnv,
          allowedHosts: ['api.example.com'],
          locations: ['header'],
        },
      })
    ).toBe(true);

    expect(
      hasLegacyRsaProfileEnvelope({
        encryptedSecrets: { KMS_TOKEN: kmsEnv },
        networkSecrets: {
          KMS_SECRET: { envelope: kmsEnv },
          AWS_SECRET: { aws: { installation: 'inst-1', parameter: '/app/token', version: 1 } },
        },
        mcpServers: {
          localSrv: { type: 'local', environment: { PLAIN: 'ok', KMS: kmsEnv } },
          remoteSrv: { type: 'remote', headers: { Authorization: 'Bearer plain', KMS: kmsEnv } },
        },
      })
    ).toBe(false);

    expect(hasLegacyRsaProfileEnvelope({ encryptedSecrets: { LEGACY: legacyEnv } })).toBe(true);
    expect(
      hasLegacyRsaProfileEnvelope({ networkSecrets: { LEGACY: { envelope: legacyEnv } } })
    ).toBe(true);
    expect(
      hasLegacyRsaProfileEnvelope({
        mcpServers: { localSrv: { type: 'local', environment: { SECRET: legacyEnv } } },
      })
    ).toBe(true);
    expect(
      hasLegacyRsaProfileEnvelope({
        mcpServers: { remoteSrv: { type: 'remote', headers: { 'X-Secret': legacyEnv } } },
      })
    ).toBe(true);
  });
});
