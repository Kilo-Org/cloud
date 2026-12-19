import { describe, expect, it } from 'vitest';
import {
  createGitTokenKmsDecrypter,
  createGitTokenKmsEncrypter,
  decryptGitTokenKmsEnvelope,
  GIT_TOKEN_KMS_SCM_OAUTH_KEY_NAME,
} from './kms-envelope';
import { fakeKmsBinding, tamperKmsEnvelope } from './kms-test-fixture';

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

  it('opens an envelope sealed under the same AAD', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('gho_secret', aad);

    const result = await decryptGitTokenKmsEnvelope({ KMS_GCP: kms.binding }, envelope, aad);

    expect(result).toEqual({ status: 'available', plaintext: 'gho_secret' });
  });

  it('classifies every failure without falling back or echoing the envelope', async () => {
    const kms = fakeKmsBinding();
    const envelope = await kms.seal('gho_secret', aad);
    const env = { KMS_GCP: kms.binding };
    const unreadable = [
      [envelope, 'scm-oauth:v1:user-2'],
      [tamperKmsEnvelope(envelope), aad],
      [JSON.stringify({ scheme: 'gcp-kms-aes-256-gcm' }), aad],
    ];

    expect(await decryptGitTokenKmsEnvelope({}, envelope, aad)).toEqual({
      status: 'configuration_error',
    });
    for (const [value, readAad] of unreadable) {
      expect(await decryptGitTokenKmsEnvelope(env, value, readAad)).toEqual({
        status: 'unreadable',
      });
    }

    kms.failWith(403);
    expect(await decryptGitTokenKmsEnvelope(env, envelope, aad)).toEqual({
      status: 'configuration_error',
    });
    kms.failWith(503);
    expect(await decryptGitTokenKmsEnvelope(env, envelope, aad)).toEqual({
      status: 'temporarily_unavailable',
    });
  });
});
