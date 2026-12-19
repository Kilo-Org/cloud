import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { GcpKmsFormatError } from '@kilocode/encryption';
import {
  createWebKmsEncrypter,
  createWebKmsEnvelopeSealer,
  createWebSlackKmsDecrypter,
  isWebGcpKmsEnabled,
  KILO_KMS_WEB_SERVICE_ACCOUNT,
  retryStaleCredentialSeal,
  StaleCredentialSealError,
  WEB_KMS_KEY_NAMES,
  type WebKmsKeyName,
} from './kms-envelope';
import { FAKE_GCP_ACCESS_TOKEN, fakeGcpKms } from './kms-test-fake';

const KEY_RING = 'projects/kilocode/locations/europe-west3/keyRings/kilo-envelopes';
const aad = 'slack-oauth:v1:credential-1';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('isWebGcpKmsEnabled', () => {
  it.each([
    [{ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' }, true],
    [{ VERCEL_ENV: 'production', VERCEL_TARGET_ENV: undefined }, false],
    [{ VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }, false],
    [{ VERCEL_ENV: undefined, VERCEL_TARGET_ENV: undefined }, false],
  ])('is enabled only on a confirmed Vercel production deployment (%j)', (deployment, enabled) => {
    jest.replaceProperty(process, 'env', { ...process.env, ...deployment });

    expect(isWebGcpKmsEnabled()).toBe(enabled);
  });
});

describe('createWebKmsEncrypter', () => {
  it.each(Object.keys(WEB_KMS_KEY_NAMES) as WebKmsKeyName[])(
    'wraps %s under its kilo-envelopes CryptoKey as kilo-kms-web',
    async key => {
      const kms = fakeGcpKms();

      const envelope = await createWebKmsEncrypter(key, kms.options).encrypt('secret', aad);

      expect(JSON.parse(envelope)).toMatchObject({
        scheme: 'gcp-kms-aes-256-gcm',
        kmsKeyVersionName: `${KEY_RING}/cryptoKeys/${key}/cryptoKeyVersions/1`,
      });
      expect(envelope).not.toContain('secret');
      expect(kms.calls).toEqual([
        {
          url: `https://cloudkms.googleapis.com/v1/${KEY_RING}/cryptoKeys/${key}:encrypt`,
          authorization: `Bearer ${FAKE_GCP_ACCESS_TOKEN}`,
        },
      ]);
      expect(kms.mintCalls).toEqual([
        {
          serviceAccountEmail: KILO_KMS_WEB_SERVICE_ACCOUNT,
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        },
      ]);
    }
  );

  it('holds no unwrap path', () => {
    expect('decrypt' in createWebKmsEncrypter('scm-oauth', fakeGcpKms().options)).toBe(false);
  });
});

describe('createWebKmsEnvelopeSealer', () => {
  it('keeps the legacy writer outside a confirmed production deployment', () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    });

    expect(createWebKmsEnvelopeSealer('cloud-agent-env')).toBeUndefined();
  });

  it('seals in production and returns the parsed envelope', async () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    expect(createWebKmsEnvelopeSealer('cloud-agent-env')).toBeDefined();

    const kms = fakeGcpKms();
    const sealer = createWebKmsEnvelopeSealer(
      'cloud-agent-env',
      createWebKmsEncrypter('cloud-agent-env', kms.options)
    );
    await expect(sealer?.seal('secret', aad)).resolves.toMatchObject({
      scheme: 'gcp-kms-aes-256-gcm',
      kmsKeyVersionName: `${KEY_RING}/cryptoKeys/cloud-agent-env/cryptoKeyVersions/1`,
    });
  });
});

describe('createWebSlackKmsDecrypter', () => {
  it('opens a slack-oauth envelope under the same AAD', async () => {
    const kms = fakeGcpKms();
    const envelope = await createWebKmsEncrypter('slack-oauth', kms.options).encrypt('xoxb', aad);

    await expect(createWebSlackKmsDecrypter(kms.options).decrypt(envelope, aad)).resolves.toBe(
      'xoxb'
    );
  });

  it.each((Object.keys(WEB_KMS_KEY_NAMES) as WebKmsKeyName[]).filter(key => key !== 'slack-oauth'))(
    'refuses a %s envelope before any Cloud KMS unwrap',
    async key => {
      const kms = fakeGcpKms();
      const envelope = await createWebKmsEncrypter(key, kms.options).encrypt('secret', aad);
      kms.calls.length = 0;

      await expect(createWebSlackKmsDecrypter(kms.options).decrypt(envelope, aad)).rejects.toThrow(
        GcpKmsFormatError
      );
      expect(kms.calls).toEqual([]);
    }
  );
});

describe('retryStaleCredentialSeal', () => {
  it('seals again after one stale write and returns the second result', async () => {
    const write = jest
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new StaleCredentialSealError())
      .mockResolvedValueOnce('written');

    await expect(retryStaleCredentialSeal(write)).resolves.toBe('written');
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('stops after two stale attempts and passes any other failure through at once', async () => {
    const stale = jest
      .fn<() => Promise<string>>()
      .mockRejectedValue(new StaleCredentialSealError());
    await expect(retryStaleCredentialSeal(stale)).rejects.toBeInstanceOf(StaleCredentialSealError);
    expect(stale).toHaveBeenCalledTimes(2);

    const failure = new Error('kms unavailable');
    const failing = jest.fn<() => Promise<string>>().mockRejectedValue(failure);
    await expect(retryStaleCredentialSeal(failing)).rejects.toBe(failure);
    expect(failing).toHaveBeenCalledTimes(1);
  });
});
