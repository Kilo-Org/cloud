import type * as NodeCrypto from 'node:crypto';
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
} from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAgentNetworkSecretAad,
  EncryptionConfigurationError,
  EncryptionFormatError,
  encryptWithPublicKey,
  GcpKmsFormatError,
  GcpKmsRejectedError,
} from '@kilocode/encryption';
import { fakeKmsBinding } from '../../test/helpers/fake-kms.js';
import { networkSecretFixture } from '../../test/helpers/network-secrets.js';
import {
  admitNetworkSecretCredential,
  clearNetworkSecretDecryptCache,
  NETWORK_SECRET_DECRYPT_CACHE_TTL_MS,
  NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX,
} from './admission.js';
import { openCredentialAdmission } from '../sandbox-control/credential-admission.js';
import { prepareCredentialGrant } from '../sandbox-control/session-credentials.js';
import { buildFrameEnv } from '../control-plane/sandbox/frame-env.js';
import { cloudAgentEnvelopeKeys } from '../kms-envelope.js';

vi.mock('node:crypto', async importOriginal => {
  const actual = await importOriginal<typeof NodeCrypto>();
  return {
    ...actual,
    createPrivateKey: vi.fn(actual.createPrivateKey),
    privateDecrypt: vi.fn(actual.privateDecrypt),
  };
});

beforeEach(() => {
  clearNetworkSecretDecryptCache();
  vi.mocked(createPrivateKey).mockClear();
  vi.mocked(privateDecrypt).mockClear();
});

describe('network secret admission', () => {
  it('checks the host before attempting decryption', async () => {
    const fixture = await networkSecretFixture();
    const noLegacyKey = cloudAgentEnvelopeKeys({}, 'cloud-agent-env');
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        noLegacyKey,
        [],
        'https://other.example.com/'
      )
    ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'host_mismatch' });
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        noLegacyKey,
        [],
        'https://api.example.com/'
      )
    ).rejects.toBeInstanceOf(EncryptionConfigurationError);
  });
  it('keeps the managed GitHub alias separate from a GitHub Packages secret', async () => {
    const fixture = await networkSecretFixture();
    const secret = fixture.preparation.networkSecrets?.[0];
    if (!secret) throw new Error('Missing network secret fixture');
    secret.key = 'GITHUB_TOKEN';
    secret.allowedHosts = ['npm.pkg.github.com'];
    fixture.preparation.source.repository = { type: 'github', repo: 'synthetic/repository' };
    Object.assign(fixture.preparation.env, {
      GIT_TOKEN_SERVICE: {
        issueGitHubSessionCapability: async () => ({
          success: true,
          capability: 'kgh2.synthetic',
          source: 'installation',
          installationId: '123',
          appType: 'standard',
          gitAuthor: { name: 'Synthetic bot', email: 'bot@example.com' },
        }),
      },
    });
    const { grant, payload } = await prepareCredentialGrant(fixture.preparation);
    expect(payload.env?.GITHUB_TOKEN).toBe(secret.alias);
    expect(payload.env?.GH_TOKEN).toBe(grant.scm?.alias);
    expect(payload.env?.GH_TOKEN).not.toBe(secret.alias);
  });
  it('projects only an alias and decrypts only for an active bound grant', async () => {
    const fixture = await networkSecretFixture();
    expect(fixture.payload.env?.SERVICE_TOKEN).toBe(fixture.alias);
    expect(JSON.stringify(fixture.payload)).not.toContain(fixture.value);
    expect(JSON.stringify(fixture.grant)).not.toContain(fixture.value);
    expect(
      await admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).toMatchObject({ type: 'network', key: 'SERVICE_TOKEN', value: fixture.value });
    const env = await buildFrameEnv({
      specEnv: fixture.payload.env,
      encryptedSecrets: { SERVICE_TOKEN: fixture.snapshot.SERVICE_TOKEN.envelope },
      keys: fixture.keys,
    });
    expect(env.env?.SERVICE_TOKEN).toBe(fixture.alias);
    expect(env.secretEnvKeys).not.toContain('SERVICE_TOKEN');
  });
  it.each([
    'expired',
    'foreign-owner',
    'foreign-container',
    'stopped',
    'released',
    'uncontained',
    'foreign-provider',
  ] as const)('rejects %s grants', async invalid => {
    const fixture = await networkSecretFixture();
    if (invalid === 'expired') fixture.grant.expiresAt = 0;
    if (invalid === 'foreign-owner') fixture.context.ownerId = 'another-owner';
    if (invalid === 'foreign-container') fixture.context.outboundContainerId = 'another-container';
    if (invalid === 'stopped') fixture.context.allocation.kind = 'stopped';
    if (invalid === 'released') fixture.context.liveSessionIds = [];
    if (invalid === 'uncontained') fixture.context.containmentEnabled = false;
    if (invalid === 'foreign-provider') fixture.context.provider = 'vercel';
    expect(
      await admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).toBeNull();
  });
  it('rejects aliases bound to a different sandbox', async () => {
    const fixture = await networkSecretFixture();
    fixture.context.sandboxId = 'ses-other';
    expect(
      await admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).toBeNull();
  });
  it('rejects provider fallback rather than projecting a real value', async () => {
    const fixture = await networkSecretFixture();
    await expect(
      prepareCredentialGrant({ ...fixture.preparation, provider: 'vercel' })
    ).rejects.toThrow('Network secrets require a Cloudflare or AWS EC2 sandbox');
  });
  it('rejects configured platform hosts before decryption', async () => {
    const fixture = await networkSecretFixture();
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        fixture.keys,
        ['https://api.example.com'],
        'https://api.example.com/'
      )
    ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'policy_denied' });
  });
  it('reuses the cached key and DEK across admissions with match and post-decrypt confirm checks', async () => {
    const fixture = await networkSecretFixture();
    const readContext = vi.fn(fixture.deps.readContext);
    let serialCalls = 0;
    const serial = <T>(operation: () => Promise<T>) => {
      serialCalls += 1;
      return fixture.deps.serial(operation);
    };
    const authenticate = vi.fn(fixture.deps.authenticate);
    const deps = { ...fixture.deps, readContext, serial, authenticate };
    for (let index = 0; index < 3; index++) {
      await expect(
        admitNetworkSecretCredential(
          fixture.alias,
          deps,
          fixture.keys,
          [],
          'https://api.example.com/'
        )
      ).resolves.toMatchObject({ type: 'network', key: 'SERVICE_TOKEN', value: fixture.value });
    }
    expect(readContext).toHaveBeenCalledTimes(6);
    expect(serialCalls).toBe(6);
    expect(authenticate).toHaveBeenCalledTimes(3);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(1);
  });
  it('fails closed when the grant is revoked while the envelope opens', async () => {
    const fixture = await networkSecretFixture();
    let reads = 0;
    const readContext = vi.fn(async () => {
      reads += 1;
      return reads === 1 ? fixture.context : { ...fixture.context, grants: [] };
    });
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        { ...fixture.deps, readContext },
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toBeNull();
    expect(readContext).toHaveBeenCalledTimes(2);
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(1);
  });
  it('fails closed when the allocation changes while the envelope opens', async () => {
    const fixture = await networkSecretFixture();
    let reads = 0;
    const readContext = vi.fn(async () => {
      reads += 1;
      return reads === 1
        ? fixture.context
        : {
            ...fixture.context,
            allocation: {
              ...fixture.context.allocation,
              allocationId: 'synthetic-other-allocation',
            },
          };
    });
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        { ...fixture.deps, readContext },
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toBeNull();
    expect(readContext).toHaveBeenCalledTimes(2);
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(1);
  });
  it('fails closed when the identity is invalidated while the envelope opens', async () => {
    const fixture = await networkSecretFixture();
    let checks = 0;
    const authenticate = vi.fn(async () => ({
      ok: true as const,
      isCurrent: () => {
        checks += 1;
        return checks === 1;
      },
    }));
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        { ...fixture.deps, authenticate },
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toBeNull();
    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(1);
  });
  it('does not decrypt when the identity is already stale before admission', async () => {
    const fixture = await networkSecretFixture();
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        {
          ...fixture.deps,
          authenticate: async () => ({ ok: true, isCurrent: () => false }),
        },
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toBeNull();
    expect(vi.mocked(privateDecrypt)).not.toHaveBeenCalled();
  });
  it('opens a shared credential admission only for a current live identity', async () => {
    const fixture = await networkSecretFixture();
    await expect(openCredentialAdmission(fixture.deps)).resolves.toMatchObject({
      context: { sandboxId: fixture.context.sandboxId },
    });
    await expect(
      openCredentialAdmission({
        ...fixture.deps,
        authenticate: async () => ({ ok: true, isCurrent: () => false }),
      })
    ).resolves.toBeNull();
  });
  it('does not reveal denial reasons or decrypt before authentication succeeds', async () => {
    const fixture = await networkSecretFixture();
    const readContext = vi.fn(fixture.deps.readContext);
    let serialCalls = 0;
    const serial = <T>(operation: () => Promise<T>) => {
      serialCalls += 1;
      return fixture.deps.serial(operation);
    };
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        {
          ...fixture.deps,
          readContext,
          serial,
          authenticate: async () => ({
            ok: false,
            status: 401,
            code: 'unauthenticated',
          }),
        },
        fixture.keys,
        ['https://api.example.com'],
        'https://other.example.com/'
      )
    ).resolves.toBeNull();
    expect(readContext).toHaveBeenCalledTimes(1);
    expect(serialCalls).toBe(1);
    expect(vi.mocked(createPrivateKey)).not.toHaveBeenCalled();
    expect(vi.mocked(privateDecrypt)).not.toHaveBeenCalled();
  });
  it('expires cached decryptions after the TTL using the injected clock', async () => {
    const fixture = await networkSecretFixture();
    let now = fixture.deps.now?.() ?? Date.now();
    const deps = { ...fixture.deps, now: () => now };
    await admitNetworkSecretCredential(
      fixture.alias,
      deps,
      fixture.keys,
      [],
      'https://api.example.com/'
    );
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(1);
    now += NETWORK_SECRET_DECRYPT_CACHE_TTL_MS - 1;
    await admitNetworkSecretCredential(
      fixture.alias,
      deps,
      fixture.keys,
      [],
      'https://api.example.com/'
    );
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(1);
    now += 1;
    await admitNetworkSecretCredential(
      fixture.alias,
      deps,
      fixture.keys,
      [],
      'https://api.example.com/'
    );
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(2);
  });
  it('sweeps and zeroes expired DEK buffers when another entry is accessed', async () => {
    const fixture = await networkSecretFixture();
    const secret = fixture.grant.networkSecrets?.[0];
    if (!secret || !('envelope' in secret)) throw new Error('Missing envelope fixture');
    const publicKeyPem = createPublicKeyPem(fixture.privateKeyPem);
    let now = fixture.deps.now?.() ?? Date.now();
    const deps = { ...fixture.deps, now: () => now };
    await admitNetworkSecretCredential(
      fixture.alias,
      deps,
      fixture.keys,
      [],
      'https://api.example.com/'
    );
    const expiredDek = vi.mocked(privateDecrypt).mock.results[0]?.value as Buffer | undefined;
    if (!expiredDek) throw new Error('Missing cached DEK');
    expect(expiredDek.some(byte => byte !== 0)).toBe(true);

    secret.envelope = encryptWithPublicKey(fixture.value, publicKeyPem);
    now += NETWORK_SECRET_DECRYPT_CACHE_TTL_MS;
    await admitNetworkSecretCredential(
      fixture.alias,
      deps,
      fixture.keys,
      [],
      'https://api.example.com/'
    );
    expect(expiredDek.every(byte => byte === 0)).toBe(true);
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(2);
  });
  it('evicts the oldest cached DEK when the cache is full', async () => {
    const fixture = await networkSecretFixture();
    const secret = fixture.grant.networkSecrets?.[0];
    if (!secret || !('envelope' in secret)) throw new Error('Missing envelope fixture');
    const publicKeyPem = createPublicKeyPem(fixture.privateKeyPem);
    const envelopes = Array.from({ length: NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX + 1 }, () =>
      encryptWithPublicKey(fixture.value, publicKeyPem)
    );
    for (const envelope of envelopes) {
      secret.envelope = envelope;
      await admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      );
    }
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(
      NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX + 1
    );
    secret.envelope = envelopes[0];
    await admitNetworkSecretCredential(
      fixture.alias,
      fixture.deps,
      fixture.keys,
      [],
      'https://api.example.com/'
    );
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(
      NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX + 2
    );
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);
  });
  it('clears cached decryptions on explicit invalidation', async () => {
    const fixture = await networkSecretFixture();
    await admitNetworkSecretCredential(
      fixture.alias,
      fixture.deps,
      fixture.keys,
      [],
      'https://api.example.com/'
    );
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(1);
    clearNetworkSecretDecryptCache();
    await admitNetworkSecretCredential(
      fixture.alias,
      fixture.deps,
      fixture.keys,
      [],
      'https://api.example.com/'
    );
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(2);
  });
  it('rejects a different private key even when the DEK is cached', async () => {
    const fixture = await networkSecretFixture();
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toMatchObject({ type: 'network', value: fixture.value });
    const otherPrivateKeyPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        cloudAgentEnvelopeKeys(
          { AGENT_ENV_VARS_PRIVATE_KEY: otherPrivateKeyPem },
          'cloud-agent-env'
        ),
        [],
        'https://api.example.com/'
      )
    ).rejects.toBeInstanceOf(EncryptionConfigurationError);
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toMatchObject({ type: 'network', value: fixture.value });
  });
  describe('KMS grant envelopes', () => {
    const owner = { type: 'organization', id: '11111111-1111-4111-8111-111111111111' } as const;
    const aad = buildAgentNetworkSecretAad(owner, 'SERVICE_TOKEN');
    const TARGET = 'https://api.example.com/';

    async function kmsFixture(envelopeAad: string) {
      const fixture = await networkSecretFixture();
      const secret = fixture.grant.networkSecrets?.[0];
      if (!secret || !('envelope' in secret)) throw new Error('Missing envelope fixture');
      const kms = fakeKmsBinding();
      secret.envelope = {
        ...(await kms.seal('cloud-agent-env', fixture.value, aad)),
        aad: envelopeAad,
      };
      const keys = cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env');
      return { fixture, secret, kms, keys };
    }

    it('opens a KMS grant with its row AAD and never touches the RSA path', async () => {
      const { fixture, keys } = await kmsFixture(aad);
      await expect(
        admitNetworkSecretCredential(fixture.alias, fixture.deps, keys, [], TARGET)
      ).resolves.toMatchObject({ type: 'network', key: 'SERVICE_TOKEN', value: fixture.value });
      expect(vi.mocked(createPrivateKey)).not.toHaveBeenCalled();
      expect(vi.mocked(privateDecrypt)).not.toHaveBeenCalled();
    });

    it('makes one KMS call for repeated admissions until the entry expires', async () => {
      const { fixture, kms, keys } = await kmsFixture(aad);
      let now = fixture.deps.now?.() ?? Date.now();
      const deps = { ...fixture.deps, now: () => now };
      for (let index = 0; index < 3; index++) {
        await expect(
          admitNetworkSecretCredential(fixture.alias, deps, keys, [], TARGET)
        ).resolves.toMatchObject({ type: 'network', value: fixture.value });
      }
      expect(kms.calls).toHaveLength(1);

      now += NETWORK_SECRET_DECRYPT_CACHE_TTL_MS;
      await admitNetworkSecretCredential(fixture.alias, deps, keys, [], TARGET);
      expect(kms.calls).toHaveLength(2);
    });

    it('misses the cache for the same ciphertext under another AAD', async () => {
      const { fixture, secret, kms, keys } = await kmsFixture(aad);
      await admitNetworkSecretCredential(fixture.alias, fixture.deps, keys, [], TARGET);
      expect(kms.calls).toHaveLength(1);
      if (!('envelope' in secret)) throw new Error('Missing envelope fixture');
      secret.envelope = {
        ...secret.envelope,
        aad: buildAgentNetworkSecretAad(owner, 'OTHER_TOKEN'),
      };
      await expect(
        admitNetworkSecretCredential(fixture.alias, fixture.deps, keys, [], TARGET)
      ).rejects.toBeInstanceOf(GcpKmsRejectedError);
      expect(kms.calls).toHaveLength(2);
    });

    it('refuses the value when the grant expires while Cloud KMS answers', async () => {
      const { fixture, kms, keys } = await kmsFixture(aad);
      const fetch = kms.binding.fetch;
      kms.binding.fetch = async (input, init) => {
        fixture.grant.expiresAt = 0;
        return fetch.call(kms.binding, input, init);
      };
      await expect(
        admitNetworkSecretCredential(fixture.alias, fixture.deps, keys, [], TARGET)
      ).resolves.toBeNull();
      expect(kms.calls).toHaveLength(1);
    });

    it('refuses a KMS grant carried under another row AAD', async () => {
      const { fixture, keys } = await kmsFixture(
        buildAgentNetworkSecretAad(
          { type: 'organization', id: '22222222-2222-4222-8222-222222222222' },
          'SERVICE_TOKEN'
        )
      );
      await expect(
        admitNetworkSecretCredential(fixture.alias, fixture.deps, keys, [], TARGET)
      ).rejects.toBeInstanceOf(GcpKmsRejectedError);
    });

    it('refuses a tampered KMS grant without falling back to RSA', async () => {
      const { fixture, secret, kms, keys } = await kmsFixture(aad);
      if (!('envelope' in secret)) throw new Error('Missing envelope fixture');
      secret.envelope = { ...secret.envelope, tag: 'AAAA' };
      await expect(
        admitNetworkSecretCredential(fixture.alias, fixture.deps, keys, [], TARGET)
      ).rejects.toBeInstanceOf(GcpKmsFormatError);
      expect(kms.calls).toEqual([]);
      expect(vi.mocked(privateDecrypt)).not.toHaveBeenCalled();
    });
  });
  it('validates the envelope format before using the cache', async () => {
    const fixture = await networkSecretFixture();
    const secret = fixture.grant.networkSecrets?.[0];
    if (!secret || !('envelope' in secret)) throw new Error('Missing envelope fixture');
    secret.envelope = {
      ...secret.envelope,
      algorithm: 'unsupported',
    } as unknown as typeof secret.envelope;
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        fixture.deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).rejects.toBeInstanceOf(EncryptionFormatError);
  });
});

function createPublicKeyPem(privateKeyPem: string): string {
  return createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString();
}
