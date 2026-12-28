import { beforeEach, describe, expect, it } from 'vitest';
import type { GcpFederatedBinding, GcpKmsDekCache } from '@kilocode/encryption';
import {
  clearGitTokenKmsDekCache,
  createGitTokenKmsDecrypter,
  createGitTokenKmsEncrypter,
  decryptGitTokenKmsEnvelope,
  GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME,
  gitTokenKmsDekCacheScope,
  gitTokenKmsDekCacheStoreFor,
  invalidateGitTokenKmsDekCacheScope,
} from './kms-envelope';
import {
  fakeKmsBinding,
  relabelKmsEnvelopeKey,
  tamperKmsEnvelope,
  type FakeKmsFailure,
} from './kms-test-fixture';

describe('git-token-service KMS envelope factories', () => {
  it('returns null without the KMS_GCP binding', () => {
    expect(createGitTokenKmsEncrypter({})).toBeNull();
    expect(createGitTokenKmsDecrypter({})).toBeNull();
  });

  it('round-trips through the scm-oauth key with no bearer token', async () => {
    const { binding, calls } = fakeKmsBinding();
    const env = { KMS_GCP: binding };
    const aad = 'scm-oauth:v1:user-1';

    const envelope = await createGitTokenKmsEncrypter(env)?.encrypt('gho_secret', aad);
    expect(envelope).toBeDefined();
    const plaintext = await createGitTokenKmsDecrypter(env)?.decrypt(envelope ?? '', aad);

    expect(plaintext).toBe('gho_secret');
    expect(calls).toEqual([
      {
        url: `https://cloudkms.googleapis.com/v1/${GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME}:encrypt`,
        authorization: null,
      },
      {
        url: `https://cloudkms.googleapis.com/v1/${GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME}:decrypt`,
        authorization: null,
      },
    ]);
  });
});

describe('decryptGitTokenKmsEnvelope', () => {
  const aad = 'scm-oauth:v1:user-1';

  function memoryDekCacheStore(): GcpKmsDekCache {
    const entries = new Map<string, Uint8Array<ArrayBuffer>>();
    return {
      get: key => entries.get(key)?.slice(),
      set: (key, dek) => {
        entries.set(key, dek.slice());
      },
    };
  }

  const decryptCalls = (kms: ReturnType<typeof fakeKmsBinding>) =>
    kms.calls.filter(call => call.url.endsWith(':decrypt')).length;

  it('opens an envelope sealed under the same AAD', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('gho_secret', aad);

    const result = await decryptGitTokenKmsEnvelope({ KMS_GCP: kms.binding }, envelope, aad);

    expect(result).toEqual({ status: 'available', plaintext: 'gho_secret' });
  });

  it('proves a row unreadable only from the stored envelope or a Cloud KMS 400', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('gho_secret', aad);
    const env = { KMS_GCP: kms.binding };

    expect(
      await decryptGitTokenKmsEnvelope(env, JSON.stringify({ scheme: 'gcp-kms-aes-256-gcm' }), aad)
    ).toEqual({ status: 'unreadable', proof: 'stored_envelope' });
    expect(await decryptGitTokenKmsEnvelope(env, tamperKmsEnvelope(envelope), aad)).toEqual({
      status: 'unreadable',
      proof: 'stored_envelope',
    });
    expect(await decryptGitTokenKmsEnvelope(env, envelope, 'scm-oauth:v1:user-2')).toEqual({
      status: 'unreadable',
      proof: 'kms_rejected',
    });
  });

  it('reuses an unwrapped DEK from a shared store across per-call decrypters', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('payload-value', aad);
    const env = { KMS_GCP: kms.binding };
    const store = memoryDekCacheStore();

    expect(await decryptGitTokenKmsEnvelope(env, envelope, aad, { dekCacheStore: store })).toEqual({
      status: 'available',
      plaintext: 'payload-value',
    });
    expect(await decryptGitTokenKmsEnvelope(env, envelope, aad, { dekCacheStore: store })).toEqual({
      status: 'available',
      plaintext: 'payload-value',
    });

    expect(decryptCalls(kms)).toBe(1);
  });

  it('misses the DEK cache when the AAD, key version, or wrapped DEK changes', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('payload-value', aad);
    const secondEnvelope = await kms.seal('payload-value', aad);
    const parsed = JSON.parse(envelope) as { kmsKeyVersionName: string };
    const relabeledVersion = JSON.stringify({
      ...parsed,
      kmsKeyVersionName: parsed.kmsKeyVersionName.replace(
        /\/cryptoKeyVersions\/\d+$/u,
        '/cryptoKeyVersions/2'
      ),
    });
    const env = { KMS_GCP: kms.binding };
    const store = memoryDekCacheStore();

    await decryptGitTokenKmsEnvelope(env, envelope, aad, { dekCacheStore: store });
    await decryptGitTokenKmsEnvelope(env, envelope, aad, { dekCacheStore: store });
    expect(decryptCalls(kms)).toBe(1);

    expect(
      await decryptGitTokenKmsEnvelope(env, envelope, `${aad}:refresh`, {
        dekCacheStore: store,
      })
    ).toEqual({ status: 'unreadable', proof: 'kms_rejected' });
    expect(
      await decryptGitTokenKmsEnvelope(env, relabeledVersion, aad, { dekCacheStore: store })
    ).toEqual({ status: 'available', plaintext: 'payload-value' });
    expect(
      await decryptGitTokenKmsEnvelope(env, secondEnvelope, aad, { dekCacheStore: store })
    ).toEqual({ status: 'available', plaintext: 'payload-value' });

    expect(decryptCalls(kms)).toBe(4);
  });

  it('authenticates locally on a warm DEK hit and never caches a tampered envelope', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('payload-value', aad);
    const tampered = tamperKmsEnvelope(envelope);
    const env = { KMS_GCP: kms.binding };
    const tamperedFirstStore = memoryDekCacheStore();

    expect(
      await decryptGitTokenKmsEnvelope(env, tampered, aad, { dekCacheStore: tamperedFirstStore })
    ).toEqual({ status: 'unreadable', proof: 'stored_envelope' });
    expect(
      await decryptGitTokenKmsEnvelope(env, envelope, aad, { dekCacheStore: tamperedFirstStore })
    ).toEqual({ status: 'available', plaintext: 'payload-value' });
    expect(decryptCalls(kms)).toBe(2);

    const warmStore = memoryDekCacheStore();
    expect(
      await decryptGitTokenKmsEnvelope(env, envelope, aad, { dekCacheStore: warmStore })
    ).toEqual({ status: 'available', plaintext: 'payload-value' });
    const callsBeforeTamper = decryptCalls(kms);
    expect(
      await decryptGitTokenKmsEnvelope(env, tampered, aad, { dekCacheStore: warmStore })
    ).toEqual({ status: 'unreadable', proof: 'stored_envelope' });
    expect(decryptCalls(kms)).toBe(callsBeforeTamper);
  });

  it('validates the binding before consulting a warm DEK cache', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('payload-value', aad);
    const env = { KMS_GCP: kms.binding };
    const store = memoryDekCacheStore();

    await decryptGitTokenKmsEnvelope(env, envelope, aad, { dekCacheStore: store });
    expect(
      await decryptGitTokenKmsEnvelope({ KMS_GCP: {} as GcpFederatedBinding }, envelope, aad, {
        dekCacheStore: store,
      })
    ).toEqual({ status: 'configuration_error' });
    expect(await decryptGitTokenKmsEnvelope({}, envelope, aad, { dekCacheStore: store })).toEqual({
      status: 'configuration_error',
    });
    expect(decryptCalls(kms)).toBe(1);
  });

  it('maps a malformed KMS_GCP binding to a configuration error instead of throwing', async () => {
    const envelope = await fakeKmsBinding().seal('gho_secret', aad);
    const malformed = { KMS_GCP: {} as GcpFederatedBinding };

    expect(await decryptGitTokenKmsEnvelope(malformed, envelope, aad)).toEqual({
      status: 'configuration_error',
    });
  });

  it('refuses an envelope wrapped by another CryptoKey before any Cloud KMS call', async () => {
    const kms = fakeKmsBinding();
    const relabeled = relabelKmsEnvelopeKey(await kms.seal('gho_secret', aad));
    kms.calls.length = 0;

    expect(await decryptGitTokenKmsEnvelope({ KMS_GCP: kms.binding }, relabeled, aad)).toEqual({
      status: 'configuration_error',
    });
    expect(kms.calls).toEqual([]);
  });

  it.each<[string, FakeKmsFailure | 'unbound', string]>([
    ['a missing binding', 'unbound', 'configuration_error'],
    ['a refused identity', 403, 'configuration_error'],
    ['a missing CryptoKey', 404, 'configuration_error'],
    ['a redirect', 302, 'configuration_error'],
    ['an outage', 503, 'temporarily_unavailable'],
    ['a malformed 200 answer', 'malformed', 'temporarily_unavailable'],
    ['a response CRC32C mismatch', 'bad_crc', 'temporarily_unavailable'],
  ])('never reports %s as unreadable', async (_case, failure, status) => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('gho_secret', aad);
    if (failure !== 'unbound') kms.failWith(failure);

    const env = failure === 'unbound' ? {} : { KMS_GCP: kms.binding };
    expect(await decryptGitTokenKmsEnvelope(env, envelope, aad)).toEqual({ status });
  });
});

describe('shared per-isolate KMS DEK cache scopes', () => {
  beforeEach(() => {
    clearGitTokenKmsDekCache();
  });

  it('invalidates one provider row scope without clearing another provider table', async () => {
    const kms = fakeKmsBinding();
    const env = { KMS_GCP: kms.binding };
    const githubScope = gitTokenKmsDekCacheScope('github', 'shared-row-id');
    const gitlabScope = gitTokenKmsDekCacheScope('gitlab', 'shared-row-id');
    const githubEnvelope = await kms.seal('gh-token', 'github-aad');
    const gitlabEnvelope = await kms.seal('gl-token', 'gitlab-aad');
    const decrypts = () => kms.calls.filter(call => call.url.endsWith(':decrypt')).length;

    const readGithub = () =>
      decryptGitTokenKmsEnvelope(env, githubEnvelope, 'github-aad', {
        dekCacheStore: gitTokenKmsDekCacheStoreFor(githubScope),
      });
    const readGitlab = () =>
      decryptGitTokenKmsEnvelope(env, gitlabEnvelope, 'gitlab-aad', {
        dekCacheStore: gitTokenKmsDekCacheStoreFor(gitlabScope),
      });

    await readGithub();
    await readGitlab();
    await readGithub();
    await readGitlab();
    expect(decrypts()).toBe(2);

    invalidateGitTokenKmsDekCacheScope(githubScope);
    await readGithub();
    await readGitlab();
    expect(decrypts()).toBe(3);

    invalidateGitTokenKmsDekCacheScope(gitlabScope);
    await readGitlab();
    expect(decrypts()).toBe(4);
  });
});
