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
  admitNetworkSecretCredentials,
  clearNetworkSecretDecryptCache,
  createWorkspaceNetworkSecretAuthority,
  matchNetworkSecret,
  NETWORK_SECRET_DECRYPT_CACHE_TTL_MS,
  NETWORK_SECRET_DECRYPT_DEK_CACHE_MAX,
} from './admission.js';
import { prepareCredentialGrant } from '../sandbox-control/session-credentials.js';
import { createControlPlaneCredential } from '../sandbox-control/managed-credential.js';
import { buildFrameEnv } from '../control-plane/sandbox/frame-env.js';
import { cloudAgentEnvelopeKeys, ENVELOPE_OPEN_CONCURRENCY } from '../kms-envelope.js';
import * as credentialAdmission from '../sandbox-control/credential-admission.js';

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
  it('keeps a single credential admission implementation', () => {
    expect('withCredentialAdmission' in credentialAdmission).toBe(false);
  });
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
  it('rejects when the allocation changes between match and confirm', async () => {
    const fixture = await networkSecretFixture();
    let reads = 0;
    const deps = {
      ...fixture.deps,
      readContext: async () => {
        reads += 1;
        return {
          ...fixture.context,
          allocation: {
            ...fixture.context.allocation,
            allocationId:
              reads === 2 ? 'replacement-allocation' : fixture.context.allocation.allocationId,
          },
        };
      },
    };

    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toBeNull();
  });
  it('rejects when the identity stops being current between match and confirm', async () => {
    const fixture = await networkSecretFixture();
    let reads = 0;
    let isCurrent = true;
    const deps = {
      ...fixture.deps,
      readContext: async () => {
        reads += 1;
        if (reads === 2) isCurrent = false;
        return fixture.context;
      },
      authenticate: async () => ({ ok: true as const, isCurrent: () => isCurrent }),
    };

    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toBeNull();
  });
  it('rejects when the grant is removed from the context between match and confirm', async () => {
    const fixture = await networkSecretFixture();
    let reads = 0;
    const deps = {
      ...fixture.deps,
      readContext: async () => {
        reads += 1;
        return reads === 2
          ? { ...fixture.context, grants: [{ ...fixture.grant, expiresAt: 0 }] }
          : fixture.context;
      },
    };

    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toBeNull();
  });
  it('rejects when authentication denies admission', async () => {
    const fixture = await networkSecretFixture();
    const deps = {
      ...fixture.deps,
      authenticate: async () => ({
        ok: false as const,
        status: 401 as const,
        code: 'unauthenticated',
      }),
    };

    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      )
    ).resolves.toBeNull();
    expect(vi.mocked(createPrivateKey)).not.toHaveBeenCalled();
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
    const deps = { ...fixture.deps, readContext };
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
    expect(vi.mocked(createPrivateKey)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(1);
  });
  it('returns after one serialized read for a denied or unmatched request', async () => {
    const fixture = await networkSecretFixture();
    let serialCalls = 0;
    const serial = <T>(operation: () => Promise<T>): Promise<T> => {
      serialCalls += 1;
      return operation();
    };
    const readContext = vi.fn(fixture.deps.readContext);
    const authenticate = vi.fn(fixture.deps.authenticate);
    const deps = { ...fixture.deps, serial, readContext, authenticate };
    await expect(
      admitNetworkSecretCredential(
        fixture.alias,
        deps,
        fixture.keys,
        ['https://api.example.com'],
        'https://api.example.com/'
      )
    ).resolves.toEqual({ type: 'network-denied', key: 'SERVICE_TOKEN', reason: 'policy_denied' });
    expect(serialCalls).toBe(1);
    expect(readContext).toHaveBeenCalledTimes(1);
    expect(authenticate).toHaveBeenCalledTimes(1);

    const unmatched = createControlPlaneCredential('ses-other-sandbox', 'secret');
    serialCalls = 0;
    readContext.mockClear();
    authenticate.mockClear();
    await expect(
      admitNetworkSecretCredential(unmatched, deps, fixture.keys, [], 'https://api.example.com/')
    ).resolves.toBeNull();
    expect(serialCalls).toBe(1);
    expect(readContext).toHaveBeenCalledTimes(1);
    expect(authenticate).toHaveBeenCalledTimes(1);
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
      let perfNow = 1000;
      const perfNowSpy = vi.spyOn(performance, 'now').mockImplementation(() => perfNow);
      try {
        const deps = { ...fixture.deps, now: () => now };
        for (let index = 0; index < 3; index++) {
          await expect(
            admitNetworkSecretCredential(fixture.alias, deps, keys, [], TARGET)
          ).resolves.toMatchObject({ type: 'network', value: fixture.value });
        }
        expect(kms.calls).toHaveLength(1);

        now += NETWORK_SECRET_DECRYPT_CACHE_TTL_MS;
        perfNow += NETWORK_SECRET_DECRYPT_CACHE_TTL_MS;
        await admitNetworkSecretCredential(fixture.alias, deps, keys, [], TARGET);
        expect(kms.calls).toHaveLength(2);
      } finally {
        perfNowSpy.mockRestore();
      }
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

  describe('batched admission', () => {
    function addSecondGrant(
      fixture: Awaited<ReturnType<typeof networkSecretFixture>>,
      overrides: { allowedHosts?: string[] } = {}
    ) {
      const first = fixture.grant.networkSecrets?.[0];
      if (!first || !('envelope' in first)) throw new Error('Missing network secret fixture');
      const alias = createControlPlaneCredential(fixture.preparation.sandboxId, 'secret');
      const value = 'synthetic-second-network-value';
      const publicKeyPem = createPublicKey(fixture.privateKeyPem)
        .export({ type: 'spki', format: 'pem' })
        .toString();
      fixture.grant.networkSecrets?.push({
        key: 'SECOND_TOKEN',
        alias,
        envelope: encryptWithPublicKey(value, Buffer.from(publicKeyPem)),
        allowedHosts: overrides.allowedHosts ?? first.allowedHosts,
        locations: first.locations,
      });
      return { alias, value };
    }

    it('resolves every alias with one admission pair', async () => {
      const fixture = await networkSecretFixture();
      const second = addSecondGrant(fixture);
      const readContext = vi.fn(fixture.deps.readContext);
      let serialCalls = 0;
      const serial = <T>(operation: () => Promise<T>): Promise<T> => {
        serialCalls += 1;
        return operation();
      };
      const deps = { ...fixture.deps, readContext, serial };

      const outcomes = await admitNetworkSecretCredentials(
        [fixture.alias, second.alias],
        deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      );

      expect(outcomes).toEqual([
        {
          ok: true,
          result: expect.objectContaining({
            type: 'network',
            key: 'SERVICE_TOKEN',
            value: fixture.value,
          }),
        },
        {
          ok: true,
          result: expect.objectContaining({
            type: 'network',
            key: 'SECOND_TOKEN',
            value: second.value,
          }),
        },
      ]);
      expect(serialCalls).toBe(2);
      expect(readContext).toHaveBeenCalledTimes(2);
      expect(vi.mocked(privateDecrypt)).toHaveBeenCalledTimes(2);
    });

    it('keeps presented-order denials ahead of later decrypt failures', async () => {
      const fixture = await networkSecretFixture();
      const second = addSecondGrant(fixture, { allowedHosts: ['other.example.com'] });
      const noLegacyKey = cloudAgentEnvelopeKeys({}, 'cloud-agent-env');

      const outcomes = await admitNetworkSecretCredentials(
        [second.alias, fixture.alias],
        fixture.deps,
        noLegacyKey,
        [],
        'https://api.example.com/'
      );

      expect(outcomes[0]).toEqual({
        ok: true,
        result: { type: 'network-denied', key: 'SECOND_TOKEN', reason: 'host_mismatch' },
      });
      expect(outcomes[1]).toEqual({ ok: false, retryable: false });
    });

    it('isolates one alias match failure from the rest of the batch', async () => {
      const fixture = await networkSecretFixture();
      const otherSandboxAlias = createControlPlaneCredential('ses-other-sandbox', 'secret');
      const outcomes = await admitNetworkSecretCredentials(
        [fixture.alias, otherSandboxAlias],
        fixture.deps,
        fixture.keys,
        [],
        'not-a-url'
      );

      expect(outcomes).toEqual([
        { ok: false, retryable: false },
        { ok: true, result: null },
      ]);
    });

    it('keeps an earlier denial ahead of a later schema failure', async () => {
      const fixture = await networkSecretFixture();
      const denied = addSecondGrant(fixture, { allowedHosts: ['other.example.com'] });
      const first = fixture.grant.networkSecrets?.[0];
      if (!first || !('envelope' in first)) throw new Error('Missing network secret fixture');
      const malformedAlias = createControlPlaneCredential(fixture.preparation.sandboxId, 'secret');
      const publicKeyPem = createPublicKey(fixture.privateKeyPem)
        .export({ type: 'spki', format: 'pem' })
        .toString();
      fixture.grant.networkSecrets?.push({
        key: 'MALFORMED_TOKEN',
        alias: malformedAlias,
        envelope: encryptWithPublicKey('invalid\nvalue', Buffer.from(publicKeyPem)),
        allowedHosts: first.allowedHosts,
        locations: first.locations,
      });

      const outcomes = await admitNetworkSecretCredentials(
        [denied.alias, malformedAlias],
        fixture.deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      );

      expect(outcomes).toEqual([
        {
          ok: true,
          result: { type: 'network-denied', key: 'SECOND_TOKEN', reason: 'host_mismatch' },
        },
        { ok: false, retryable: false },
      ]);
    });

    it('bounds envelope opening concurrency for a large batch', async () => {
      const fixture = await networkSecretFixture();
      const kms = fakeKmsBinding();
      const grants = fixture.grant.networkSecrets;
      if (!grants) throw new Error('Missing network secret grants');
      const secrets = Array.from({ length: 12 }, (_, index) => {
        const alias =
          index === 0
            ? fixture.alias
            : createControlPlaneCredential(fixture.preparation.sandboxId, 'secret');
        return { key: `TOKEN_${index}`, alias, aad: `synthetic-aad-${index}` };
      });
      for (const [index, secret] of secrets.entries()) {
        const envelope = {
          ...(await kms.seal('cloud-agent-env', `value-${index}`, secret.aad)),
          aad: secret.aad,
        };
        if (index === 0) {
          const existing = grants[0];
          if (!existing || !('envelope' in existing)) {
            throw new Error('Missing network secret envelope fixture');
          }
          existing.key = secret.key;
          existing.alias = secret.alias;
          existing.envelope = envelope;
        } else {
          grants.push({
            key: secret.key,
            alias: secret.alias,
            envelope,
            allowedHosts: ['api.example.com'],
            locations: ['header'],
          });
        }
      }
      let inflight = 0;
      let peak = 0;
      const fetchKms = kms.binding.fetch;
      kms.binding.fetch = async (input, init) => {
        inflight += 1;
        peak = Math.max(peak, inflight);
        await new Promise(resolve => setTimeout(resolve, 5));
        try {
          return await fetchKms.call(kms.binding, input, init);
        } finally {
          inflight -= 1;
        }
      };
      const keys = cloudAgentEnvelopeKeys({ KMS_GCP: kms.binding }, 'cloud-agent-env');

      const outcomes = await admitNetworkSecretCredentials(
        secrets.map(secret => secret.alias),
        fixture.deps,
        keys,
        [],
        'https://api.example.com/'
      );

      expect(outcomes.every(outcome => outcome.ok)).toBe(true);
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(ENVELOPE_OPEN_CONCURRENCY);
    });

    it('rejects every pending alias when the grant changes between match and confirm', async () => {
      const fixture = await networkSecretFixture();
      const second = addSecondGrant(fixture);
      let reads = 0;
      const deps = {
        ...fixture.deps,
        readContext: async () => {
          reads += 1;
          return reads === 2
            ? { ...fixture.context, grants: [{ ...fixture.grant, expiresAt: 0 }] }
            : fixture.context;
        },
      };

      const outcomes = await admitNetworkSecretCredentials(
        [fixture.alias, second.alias],
        deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      );

      expect(outcomes).toEqual([
        { ok: true, result: null },
        { ok: true, result: null },
      ]);
    });

    it('rejects every pending alias when the allocation changes between match and confirm', async () => {
      const fixture = await networkSecretFixture();
      const second = addSecondGrant(fixture);
      let reads = 0;
      const deps = {
        ...fixture.deps,
        readContext: async () => {
          reads += 1;
          return {
            ...fixture.context,
            allocation: {
              ...fixture.context.allocation,
              allocationId:
                reads === 2 ? 'replacement-allocation' : fixture.context.allocation.allocationId,
            },
          };
        },
      };

      const outcomes = await admitNetworkSecretCredentials(
        [fixture.alias, second.alias],
        deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      );

      expect(outcomes).toEqual([
        { ok: true, result: null },
        { ok: true, result: null },
      ]);
    });

    it('rejects every pending alias when the identity stops being current between match and confirm', async () => {
      const fixture = await networkSecretFixture();
      const second = addSecondGrant(fixture);
      let reads = 0;
      let isCurrent = true;
      const deps = {
        ...fixture.deps,
        readContext: async () => {
          reads += 1;
          if (reads === 2) isCurrent = false;
          return fixture.context;
        },
        authenticate: async () => ({ ok: true as const, isCurrent: () => isCurrent }),
      };

      const outcomes = await admitNetworkSecretCredentials(
        [fixture.alias, second.alias],
        deps,
        fixture.keys,
        [],
        'https://api.example.com/'
      );

      expect(outcomes).toEqual([
        { ok: true, result: null },
        { ok: true, result: null },
      ]);
    });
  });
});

describe('createWorkspaceNetworkSecretAuthority', () => {
  it('builds the synthetic workspace authority shape and matches its grants', async () => {
    const fixture = await networkSecretFixture();
    const grants = fixture.grant.networkSecrets;
    if (!grants) throw new Error('Missing network secret grants');
    const authority = createWorkspaceNetworkSecretAuthority({
      userId: 'synthetic-user',
      sandboxId: fixture.context.sandboxId,
      provider: 'cloudflare-containers',
      outboundContainerId: 'synthetic-container',
      memberId: fixture.preparation.sessionId,
      grants,
    });

    expect(authority).toMatchObject({
      userId: 'synthetic-user',
      sandboxId: fixture.context.sandboxId,
      provider: 'cloudflare-containers',
      outboundContainerId: 'synthetic-container',
      preparedAt: 0,
      expiresAt: Number.MAX_SAFE_INTEGER,
      members: [{ sessionId: fixture.preparation.sessionId }],
      networkSecrets: grants,
    });

    const matched = matchNetworkSecret([authority], fixture.alias, [], 'https://api.example.com/');
    expect(matched).not.toBeNull();
    expect(matched && 'type' in matched).toBe(false);

    const mismatched = matchNetworkSecret(
      [authority],
      fixture.alias,
      [],
      'https://other.example.com/'
    );
    expect(mismatched).toMatchObject({ type: 'network-denied', reason: 'host_mismatch' });
  });
});

function createPublicKeyPem(privateKeyPem: string): string {
  return createPublicKey(privateKeyPem).export({ type: 'spki', format: 'pem' }).toString();
}
