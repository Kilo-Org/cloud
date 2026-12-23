import { beforeEach, describe, expect, it } from 'vitest';
import type { GcpFederatedBinding } from '@kilocode/encryption';
import {
  clearGitTokenKmsDekCache,
  createGitTokenKmsDecrypter,
  createGitTokenKmsEncrypter,
  decryptGitTokenKmsEnvelope,
  GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME,
  invalidateGitTokenKmsEnvelopeDek,
  invalidateGitTokenKmsEnvelopesForAad,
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
  const decryptCalls = (kms: ReturnType<typeof fakeKmsBinding>) =>
    kms.calls.filter(call => call.url.endsWith(':decrypt'));

  beforeEach(() => clearGitTokenKmsDekCache());

  it('opens an envelope sealed under the same AAD', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('gho_secret', aad);

    const result = await decryptGitTokenKmsEnvelope({ KMS_GCP: kms.binding }, envelope, aad);

    expect(result).toEqual({ status: 'available', plaintext: 'gho_secret' });
  });

  it('unwraps a repeated envelope once while re-authenticating the payload locally', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('gho_secret', aad);
    const env = { KMS_GCP: kms.binding };
    kms.calls.length = 0;

    await expect(decryptGitTokenKmsEnvelope(env, envelope, aad)).resolves.toEqual({
      status: 'available',
      plaintext: 'gho_secret',
    });
    await expect(decryptGitTokenKmsEnvelope(env, envelope, aad)).resolves.toEqual({
      status: 'available',
      plaintext: 'gho_secret',
    });
    expect(decryptCalls(kms)).toHaveLength(1);

    expect(await decryptGitTokenKmsEnvelope(env, tamperKmsEnvelope(envelope), aad)).toEqual({
      status: 'unreadable',
      proof: 'stored_envelope',
    });
    expect(decryptCalls(kms)).toHaveLength(1);

    expect(await decryptGitTokenKmsEnvelope(env, envelope, 'scm-oauth:v1:user-2')).toEqual({
      status: 'unreadable',
      proof: 'kms_rejected',
    });
    expect(decryptCalls(kms)).toHaveLength(2);

    await invalidateGitTokenKmsEnvelopeDek(envelope, aad);
    await expect(decryptGitTokenKmsEnvelope(env, envelope, aad)).resolves.toEqual({
      status: 'available',
      plaintext: 'gho_secret',
    });
    expect(decryptCalls(kms)).toHaveLength(3);
  });

  it('invalidates every cached DEK bound to one AAD without touching another AAD', async () => {
    const kms = fakeKmsBinding();
    const otherAad = 'scm-oauth:v1:user-2';
    const first = await kms.seal('first-secret', aad);
    const second = await kms.seal('second-secret', otherAad);
    const env = { KMS_GCP: kms.binding };
    kms.calls.length = 0;

    await decryptGitTokenKmsEnvelope(env, first, aad);
    await decryptGitTokenKmsEnvelope(env, second, otherAad);
    expect(decryptCalls(kms)).toHaveLength(2);

    await invalidateGitTokenKmsEnvelopesForAad(aad);
    await decryptGitTokenKmsEnvelope(env, first, aad);
    await decryptGitTokenKmsEnvelope(env, second, otherAad);
    expect(decryptCalls(kms)).toHaveLength(3);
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
