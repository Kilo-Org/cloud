import { describe, expect, it } from 'vitest';
import {
  NETWORK_SECRET_LIMITS,
  boundNetworkSecretEnvelopeSchema,
  networkSecretEnvelopeSchema,
  networkSecretHostSchema,
  networkSecretInputSchema,
  networkSecretKeyNameSchema,
  networkSecretKeySchema,
  networkSecretChangeSchema,
  networkSecretPolicySchema,
  networkSecretStoredPolicySchema,
  networkSecretsSchema,
  assertNetworkSecretDestinations,
  isNetworkSecretAllowedTarget,
} from './network-secrets';

const excludedUrls = ['https://gitlab.example.com/team/repo.git'];

function snapshotFor(allowedHosts: string[]) {
  return networkSecretsSchema.parse({
    KEY: {
      allowedHosts,
      envelope: {
        algorithm: 'rsa-aes-256-gcm',
        version: 1,
        encryptedData: 'synthetic',
        encryptedDEK: 'synthetic',
      },
    },
  });
}

describe('network secret limits', () => {
  it('keeps the shared secret, host, and length limits', () => {
    expect(NETWORK_SECRET_LIMITS).toEqual({
      MAX_SECRETS: 20,
      MAX_HOSTS: 10,
      MAX_KEY_LENGTH: 128,
      MAX_VALUE_LENGTH: 8192,
      MAX_HOST_LENGTH: 253,
    });
  });

  it('enforces key, value, and host length boundaries from the shared limits', () => {
    const key = 'A'.repeat(NETWORK_SECRET_LIMITS.MAX_KEY_LENGTH);
    expect(networkSecretKeyNameSchema.safeParse(key).success).toBe(true);
    expect(networkSecretKeyNameSchema.safeParse(`${key}A`).success).toBe(false);

    const input = (value: string) => ({
      key: 'NPM_TOKEN',
      value,
      allowedHosts: ['example.com'],
      locations: ['header'] as ['header'],
    });
    expect(
      networkSecretInputSchema.safeParse(input('x'.repeat(NETWORK_SECRET_LIMITS.MAX_VALUE_LENGTH)))
        .success
    ).toBe(true);
    expect(
      networkSecretInputSchema.safeParse(
        input('x'.repeat(NETWORK_SECRET_LIMITS.MAX_VALUE_LENGTH + 1))
      ).success
    ).toBe(false);

    const host = 'a'.repeat(NETWORK_SECRET_LIMITS.MAX_HOST_LENGTH);
    expect(
      networkSecretStoredPolicySchema.safeParse({ allowedHosts: [host], locations: ['header'] })
        .success
    ).toBe(true);
    expect(
      networkSecretStoredPolicySchema.safeParse({
        allowedHosts: [`${host}a`],
        locations: ['header'],
      }).success
    ).toBe(false);
  });
});

describe('network secret envelope schemas', () => {
  const envelope = {
    encryptedData: 'ciphertext',
    encryptedDEK: 'wrapped-dek',
    algorithm: 'rsa-aes-256-gcm' as const,
    version: 1 as const,
  };

  it('accepts a complete legacy envelope and rejects empty fields', () => {
    for (const schema of [networkSecretEnvelopeSchema, boundNetworkSecretEnvelopeSchema]) {
      expect(schema.safeParse(envelope).success).toBe(true);
      expect(schema.safeParse({ ...envelope, encryptedData: '' }).success).toBe(false);
      expect(schema.safeParse({ ...envelope, encryptedDEK: '' }).success).toBe(false);
      expect(schema.safeParse({ ...envelope, algorithm: 'rsa-aes-128-gcm' }).success).toBe(false);
    }
  });
});

describe('network secret key names', () => {
  it.each(['NPM_TOKEN', '_private', 'A1'])('accepts %s as a base key name', key => {
    expect(networkSecretKeyNameSchema.parse(key)).toBe(key);
  });
  it.each(['', '1KEY', 'BAD-KEY', 'a'.repeat(129)])('rejects %s as a base key name', key => {
    expect(networkSecretKeyNameSchema.safeParse(key).success).toBe(false);
  });
  it('allows managed SCM keys in stored and delete contracts', () => {
    expect(networkSecretKeyNameSchema.parse('GH_TOKEN')).toBe('GH_TOKEN');
    expect(networkSecretKeySchema.safeParse('GH_TOKEN').success).toBe(false);
    expect(networkSecretChangeSchema.safeParse({ key: 'GH_TOKEN', delete: true }).success).toBe(
      true
    );
    expect(
      networkSecretsSchema.safeParse({
        GH_TOKEN: {
          allowedHosts: ['api.example.com'],
          envelope: {
            algorithm: 'rsa-aes-256-gcm',
            version: 1,
            encryptedData: 'synthetic',
            encryptedDEK: 'synthetic',
          },
        },
      }).success
    ).toBe(true);
  });
});

describe('network secret destinations', () => {
  it.each(['sentry.io', 'api.axiom.co', 'npm.pkg.github.com'])('accepts %s', host => {
    expect(networkSecretHostSchema.parse(host)).toBe(host);
  });
  it.each([
    '127.0.0.1',
    '169.254.169.254',
    '[::1]',
    'localhost',
    'service.localhost',
    'service.internal',
    '*.example.com',
    'https://example.com',
    'example.com:443',
    'github.com',
    'api.github.com',
    'uploads.github.com',
    'bitbucket.org',
    'gitlab.com',
    'api.kilo.ai',
    'ingest.kilosessions.ai',
    'metadata.google.internal',
  ])('rejects %s', host => {
    expect(networkSecretHostSchema.safeParse(host).success).toBe(false);
  });
  it('normalizes and bounds exact destinations and header-only placement', () => {
    expect(
      networkSecretPolicySchema.parse({ allowedHosts: ['API.EXAMPLE.COM.', 'api.example.com'] })
    ).toEqual({ allowedHosts: ['api.example.com'], locations: ['header'] });
    expect(networkSecretPolicySchema.safeParse({ allowedHosts: [] }).success).toBe(false);
    expect(
      networkSecretPolicySchema.safeParse({
        allowedHosts: ['api.example.com'],
        locations: ['query'],
      }).success
    ).toBe(false);
  });
  it('rejects configured platform or SCM destinations', () => {
    expect(() =>
      assertNetworkSecretDestinations(snapshotFor(['gitlab.example.com']), excludedUrls)
    ).toThrow('cannot target');
  });
  it.each([['GITLAB.Example.COM'], ['gitlab.example.com.']])(
    'rejects managed SCM destinations after host normalization (%#)',
    host => {
      expect(() => assertNetworkSecretDestinations(snapshotFor([host]), excludedUrls)).toThrow(
        'cannot target'
      );
    }
  );
  it('accepts public destinations', () => {
    expect(() =>
      assertNetworkSecretDestinations(snapshotFor(['api.example.com']), excludedUrls)
    ).not.toThrow();
  });
});

describe('network secret allowed targets', () => {
  it('accepts an HTTPS target on an allowed host', () => {
    expect(
      isNetworkSecretAllowedTarget(new URL('https://api.example.com/path'), ['api.example.com'])
    ).toBe(true);
  });
  it.each([
    ['http://api.example.com', ['api.example.com']],
    ['https://api.example.com:8443', ['api.example.com']],
    ['https://other.example.com', ['api.example.com']],
  ])('rejects %s', (value, allowedHosts) => {
    expect(isNetworkSecretAllowedTarget(new URL(value), allowedHosts)).toBe(false);
  });
  it('rejects targets with username or password', () => {
    const withUsername = new URL('https://api.example.com');
    withUsername.username = 'user';
    expect(isNetworkSecretAllowedTarget(withUsername, ['api.example.com'])).toBe(false);
    const withPassword = new URL('https://api.example.com');
    withPassword.password = 'pass';
    expect(isNetworkSecretAllowedTarget(withPassword, ['api.example.com'])).toBe(false);
  });
});
