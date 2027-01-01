import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAgentEnvVarAad,
  buildAgentProfileVarAad,
  EncryptionConfigurationError,
  EncryptionFormatError,
  encryptWithPublicKey,
  GcpKmsConfigurationError,
  GcpKmsFormatError,
  GcpKmsIntegrityError,
  GcpKmsRejectedError,
} from '@kilocode/encryption';
import {
  clearCloudAgentKmsDekCache,
  CLOUD_AGENT_KMS_BYOC_KEY_NAME,
  CLOUD_AGENT_KMS_ENV_KEY_NAME,
  cloudAgentEnvelopeKeys,
  createCloudAgentKmsDecrypter,
  createCloudAgentKmsDekCache,
  ENVELOPE_OPEN_CONCURRENCY,
  forEachWithConcurrency,
  hasLegacyRsaNetworkSecrets,
  hasLegacyRsaProfileEnvelope,
  invalidateCloudAgentKmsDekCacheScope,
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

beforeEach(() => {
  clearCloudAgentKmsDekCache();
});

function gateDigests(expected: number) {
  let count = 0;
  const allHashed = Promise.withResolvers<void>();
  const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
  const spy = vi.spyOn(crypto.subtle, 'digest').mockImplementation(((
    algorithm: string,
    data: Uint8Array<ArrayBuffer>
  ) => {
    const result = originalDigest(algorithm, data);
    return result.then(digest => {
      count += 1;
      if (count === expected) allHashed.resolve();
      return digest;
    });
  }) as typeof crypto.subtle.digest);
  return { allHashed: allHashed.promise, restore: () => spy.mockRestore() };
}

const decryptCalls = (kms: ReturnType<typeof fakeKmsBinding>) =>
  kms.calls.filter(call => call.url.endsWith(':decrypt')).length;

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

describe('shared per-isolate KMS DEK cache', () => {
  const aad = buildAgentEnvVarAad(OWNER, 'CACHE_TOKEN');

  function openWith(
    env: { KMS_GCP: ReturnType<typeof fakeKmsBinding>['binding'] },
    key: CloudAgentKmsKey,
    envelope: object,
    envelopeAad = aad
  ) {
    return openStoredEnvelope({ ...envelope, aad: envelopeAad }, cloudAgentEnvelopeKeys(env, key));
  }

  it('reuses one decrypted DEK across separate key handles and decrypters', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'cached-value', aad);
    const env = { KMS_GCP: kms.binding };

    await expect(openWith(env, 'cloud-agent-env', envelope)).resolves.toBe('cached-value');
    await expect(openWith(env, 'cloud-agent-env', envelope)).resolves.toBe('cached-value');
    await expect(
      createCloudAgentKmsDecrypter(env, 'cloud-agent-env')?.decrypt(envelope, aad)
    ).resolves.toBe('cached-value');

    expect(decryptCalls(kms)).toBe(1);
  });

  it('coalesces concurrent cold opens across handles into one decrypt call', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'cached-value', aad);
    const gate = Promise.withResolvers<void>();
    let decryptStarts = 0;
    const binding: typeof kms.binding = {
      async fetch(input, init) {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith(':decrypt')) {
          decryptStarts += 1;
          if (decryptStarts === 1) await gate.promise;
        }
        return kms.binding.fetch(input, init);
      },
    };
    const env = { KMS_GCP: binding };
    const digests = gateDigests(3);

    try {
      const results = Promise.all([
        openWith(env, 'cloud-agent-env', envelope),
        openWith(env, 'cloud-agent-env', envelope),
        openWith(env, 'cloud-agent-env', envelope),
      ]);
      await digests.allHashed;
      gate.resolve();
      await expect(results).resolves.toEqual(['cached-value', 'cached-value', 'cached-value']);
      expect(decryptCalls(kms)).toBe(1);
    } finally {
      digests.restore();
    }
  });

  it('misses on AAD, key version, or wrapped DEK changes and does not cache tampered envelopes', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'cached-value', aad);
    const secondEnvelope = await kms.seal('cloud-agent-env', 'second-value', aad);
    const tamperAad = buildAgentEnvVarAad(OWNER, 'TAMPER_TOKEN');
    const tamperEnvelope = await kms.seal('cloud-agent-env', 'tampered-value', tamperAad);
    const tamperedBytes = Uint8Array.from(Buffer.from(tamperEnvelope.ciphertext, 'base64'));
    tamperedBytes[0] ^= 0xff;
    const tampered = {
      ...tamperEnvelope,
      ciphertext: Buffer.from(tamperedBytes).toString('base64'),
    };
    const keyVersionTwo = {
      ...envelope,
      kmsKeyVersionName: envelope.kmsKeyVersionName.replace(
        /\/cryptoKeyVersions\/\d+$/,
        '/cryptoKeyVersions/2'
      ),
    };
    const env = { KMS_GCP: kms.binding };

    await expect(openWith(env, 'cloud-agent-env', envelope)).resolves.toBe('cached-value');
    expect(decryptCalls(kms)).toBe(1);

    await expect(
      openWith(env, 'cloud-agent-env', envelope, buildAgentEnvVarAad(OTHER_OWNER, 'CACHE_TOKEN'))
    ).rejects.toBeInstanceOf(GcpKmsRejectedError);
    expect(decryptCalls(kms)).toBe(2);

    await expect(openWith(env, 'cloud-agent-env', keyVersionTwo)).resolves.toBe('cached-value');
    expect(decryptCalls(kms)).toBe(3);

    await expect(openWith(env, 'cloud-agent-env', secondEnvelope)).resolves.toBe('second-value');
    expect(decryptCalls(kms)).toBe(4);

    await expect(openWith(env, 'cloud-agent-env', tampered, tamperAad)).rejects.toBeInstanceOf(
      GcpKmsIntegrityError
    );
    expect(decryptCalls(kms)).toBe(5);

    await expect(openWith(env, 'cloud-agent-env', tamperEnvelope, tamperAad)).resolves.toBe(
      'tampered-value'
    );
    expect(decryptCalls(kms)).toBe(6);
  });

  it('invalidates only the requested key scope and clears all entries on clear', async () => {
    const kms = fakeKmsBinding();
    const envAad = buildAgentEnvVarAad(OWNER, 'ENV_TOKEN');
    const byocAad = buildAgentEnvVarAad(OWNER, 'BYOC_TOKEN');
    const envEnvelope = await kms.seal('cloud-agent-env', 'env-value', envAad);
    const byocEnvelope = await kms.seal('byoc-credentials', 'byoc-value', byocAad);
    const env = { KMS_GCP: kms.binding };

    await openWith(env, 'cloud-agent-env', envEnvelope, envAad);
    await openWith(env, 'byoc-credentials', byocEnvelope, byocAad);
    expect(decryptCalls(kms)).toBe(2);

    invalidateCloudAgentKmsDekCacheScope('cloud-agent-env');
    await openWith(env, 'cloud-agent-env', envEnvelope, envAad);
    await openWith(env, 'byoc-credentials', byocEnvelope, byocAad);
    expect(decryptCalls(kms)).toBe(3);

    clearCloudAgentKmsDekCache();
    await openWith(env, 'byoc-credentials', byocEnvelope, byocAad);
    expect(decryptCalls(kms)).toBe(4);
  });

  it('prevents stale in-flight commits after scope invalidation', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'cached-value', aad);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const binding: typeof kms.binding = {
      async fetch(input, init) {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith(':decrypt')) {
          entered.resolve();
          await gate.promise;
        }
        return kms.binding.fetch(input, init);
      },
    };
    const env = { KMS_GCP: binding };
    const pending = openWith(env, 'cloud-agent-env', envelope);
    await entered.promise;
    invalidateCloudAgentKmsDekCacheScope('cloud-agent-env');
    gate.resolve();
    await expect(pending).resolves.toBe('cached-value');

    await expect(openWith(env, 'cloud-agent-env', envelope)).resolves.toBe('cached-value');
    expect(decryptCalls(kms)).toBe(2);
  });

  it('prevents stale in-flight commits after clear', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('cloud-agent-env', 'cached-value', aad);
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const binding: typeof kms.binding = {
      async fetch(input, init) {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith(':decrypt')) {
          entered.resolve();
          await gate.promise;
        }
        return kms.binding.fetch(input, init);
      },
    };
    const env = { KMS_GCP: binding };
    const pending = openWith(env, 'cloud-agent-env', envelope);
    await entered.promise;
    clearCloudAgentKmsDekCache();
    gate.resolve();
    await expect(pending).resolves.toBe('cached-value');

    await expect(openWith(env, 'cloud-agent-env', envelope)).resolves.toBe('cached-value');
    expect(decryptCalls(kms)).toBe(2);
  });

  it('enforces lazy TTL, LRU eviction, defensive copies, and zeroing with an injected clock', () => {
    const fillSpy = vi.spyOn(Uint8Array.prototype, 'fill');
    try {
      let now = 0;
      const cache = createCloudAgentKmsDekCache({ maxEntries: 2, ttlMs: 100, now: () => now });
      const bytes = (byte: number) => Uint8Array.from({ length: 32 }, () => byte);

      const first = bytes(1);
      cache.set('a', first, 'cloud-agent-env');
      first[0] = 99;
      expect(cache.get('a')?.[0]).toBe(1);
      const taken = cache.get('a');
      if (!taken) throw new Error('Missing cached DEK');
      taken[0] = 77;
      expect(cache.get('a')?.[0]).toBe(1);

      now = 10;
      cache.set('b', bytes(2), 'cloud-agent-env');
      now = 50;
      expect(cache.get('a')).toBeDefined();
      cache.set('c', bytes(3), 'cloud-agent-env');
      expect(cache.get('b')).toBeUndefined();
      expect(cache.get('a')).toBeDefined();

      now = 99;
      expect(cache.get('a')).toBeDefined();
      now = 100;
      fillSpy.mockClear();
      expect(cache.get('a')).toBeUndefined();
      expect(fillSpy).toHaveBeenCalledWith(0);

      cache.set('d', bytes(4), 'cloud-agent-env');
      fillSpy.mockClear();
      cache.clear();
      expect(fillSpy).toHaveBeenCalledWith(0);
      expect(cache.get('d')).toBeUndefined();

      cache.set('x', bytes(5), 'cloud-agent-env');
      cache.set('y', bytes(6), 'byoc-credentials');
      expect(cache.get('x')).toBeDefined();
      fillSpy.mockClear();
      cache.invalidateScope('cloud-agent-env');
      expect(fillSpy).toHaveBeenCalledWith(0);
      expect(cache.get('x')).toBeUndefined();
      expect(cache.get('y')).toBeDefined();

      cache.set('z', bytes(7));
      fillSpy.mockClear();
      cache.invalidateScope('cloud-agent-env');
      expect(fillSpy).toHaveBeenCalledWith(0);
      expect(cache.get('z')).toBeUndefined();
      expect(cache.get('y')).toBeDefined();

      const bounded = createCloudAgentKmsDekCache({ maxEntries: 0 });
      bounded.set('one', bytes(8));
      bounded.set('two', bytes(9));
      expect(bounded.get('one')).toBeUndefined();
      expect(bounded.get('two')).toBeDefined();
    } finally {
      fillSpy.mockRestore();
    }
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
