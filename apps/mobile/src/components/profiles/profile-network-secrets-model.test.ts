import { describe, expect, it } from 'vitest';

import {
  MAX_NETWORK_SECRET_HOSTS,
  MAX_NETWORK_SECRETS,
  networkSecretErrorField,
  networkSecretRows,
  parseNetworkSecretHosts,
  validateNetworkSecretInput,
} from '@/components/profiles/profile-network-secrets-model';

const VALID = {
  key: 'NPM_TOKEN',
  value: 'npm-secret',
  allowedHosts: 'npm.pkg.github.com, registry.npmjs.org',
} as const;

describe('networkSecretRows', () => {
  it('selects only network secrets, sorts by key and normalizes allowed hosts', () => {
    const rows = networkSecretRows([
      {
        key: 'SENTRY_TOKEN',
        value: '***',
        isSecret: true,
        delivery: 'network',
        allowedHosts: ['Us.Sentry.IO.', 'sentry.io', 'sentry.io'],
      },
      { key: 'API_KEY', value: 'secret', isSecret: true, delivery: 'env' },
      {
        key: 'NPM_TOKEN',
        value: '***',
        isSecret: true,
        delivery: 'network',
        allowedHosts: ['REGISTRY.NPMJS.ORG'],
      },
    ]);

    expect(rows).toEqual([
      { key: 'NPM_TOKEN', allowedHosts: ['registry.npmjs.org'] },
      { key: 'SENTRY_TOKEN', allowedHosts: ['sentry.io', 'us.sentry.io'] },
    ]);
  });

  it('returns an empty list for environment-variable-only profiles', () => {
    expect(
      networkSecretRows([{ key: 'API_KEY', value: '1', isSecret: false, delivery: 'env' }])
    ).toEqual([]);
  });

  it('uses the server cap constants', () => {
    expect(MAX_NETWORK_SECRETS).toBe(20);
    expect(MAX_NETWORK_SECRET_HOSTS).toBe(10);
  });
});

describe('parseNetworkSecretHosts', () => {
  it('splits on whitespace and commas, lowercases, strips a trailing dot and sorts', () => {
    expect(
      parseNetworkSecretHosts(
        ' Registry.NPMJS.org., npm.pkg.github.com\tsentry.io  registry.npmjs.org '
      )
    ).toEqual(['npm.pkg.github.com', 'registry.npmjs.org', 'sentry.io']);
  });

  it('returns an empty list for blank input', () => {
    expect(parseNetworkSecretHosts('  ,  ')).toEqual([]);
  });
});

describe('validateNetworkSecretInput', () => {
  it('accepts a valid new secret with normalized hosts', () => {
    expect(validateNetworkSecretInput(VALID)).toBeNull();
    expect(
      validateNetworkSecretInput({
        ...VALID,
        allowedHosts: ['npm.pkg.github.com', 'registry.npmjs.org'],
      })
    ).toBeNull();
  });

  it('rejects key format, reserved and managed SCM names', () => {
    expect(validateNetworkSecretInput({ ...VALID, key: '' })).toBe('key-empty');
    expect(validateNetworkSecretInput({ ...VALID, key: '1TOKEN' })).toBe('key-invalid');
    expect(validateNetworkSecretInput({ ...VALID, key: 'NPM-TOKEN' })).toBe('key-invalid');
    expect(validateNetworkSecretInput({ ...VALID, key: ' NPM_TOKEN ' })).toBe('key-invalid');
    expect(validateNetworkSecretInput({ ...VALID, key: 'A'.repeat(129) })).toBe('key-too-long');
    expect(validateNetworkSecretInput({ ...VALID, key: 'HOME' })).toBe('key-reserved');
    expect(validateNetworkSecretInput({ ...VALID, key: 'KILO_TOKEN' })).toBe('key-reserved');
    for (const key of [
      'GH_TOKEN',
      'GITLAB_TOKEN',
      'GLAB_IS_OAUTH2',
      'GITLAB_HOST',
      'GITLAB_SUBFOLDER',
      'BITBUCKET_TOKEN',
    ]) {
      expect(validateNetworkSecretInput({ ...VALID, key })).toBe('key-managed-scm');
    }
  });

  it('rejects a key collision on add but allows replacing that key', () => {
    expect(validateNetworkSecretInput(VALID, { existingKeys: ['API_KEY', 'NPM_TOKEN'] })).toBe(
      'key-duplicate'
    );
    expect(
      validateNetworkSecretInput(VALID, {
        existingKeys: ['API_KEY', 'NPM_TOKEN'],
        isNew: false,
      })
    ).toBeNull();
  });

  it('rejects empty, over-long and line-breaking values', () => {
    expect(validateNetworkSecretInput({ ...VALID, value: '' })).toBe('value-required');
    expect(validateNetworkSecretInput({ ...VALID, value: 'a'.repeat(8193) })).toBe(
      'value-too-long'
    );
    expect(validateNetworkSecretInput({ ...VALID, value: 'a\nb' })).toBe('value-invalid');
    expect(validateNetworkSecretInput({ ...VALID, value: 'a\rb' })).toBe('value-invalid');
    expect(validateNetworkSecretInput({ ...VALID, value: 'a\0b' })).toBe('value-invalid');
    expect(validateNetworkSecretInput({ ...VALID, value: 'a'.repeat(8192) })).toBeNull();
  });

  it('requires 1..10 allowed hosts', () => {
    expect(validateNetworkSecretInput({ ...VALID, allowedHosts: ' , ' })).toBe('hosts-empty');
    expect(
      validateNetworkSecretInput({
        ...VALID,
        allowedHosts: Array.from(
          { length: MAX_NETWORK_SECRET_HOSTS + 1 },
          (_, index) => `host${String(index)}.example.com`
        ).join(','),
      })
    ).toBe('hosts-too-many');
  });

  it('rejects URLs, wildcards, IPs, invalid labels and over-long hosts', () => {
    for (const host of [
      'https://example.com',
      '*.example.com',
      '127.0.0.1',
      'example',
      '-bad.example.com',
      'bad-.example.com',
      'bad_label.example.com',
      `${'a'.repeat(64)}.example.com`,
      `${'a'.repeat(250)}.example.com`,
    ]) {
      expect(validateNetworkSecretInput({ ...VALID, allowedHosts: host })).not.toBeNull();
    }
  });

  it.each([
    'api.github.com',
    'github.com',
    'uploads.github.com',
    'api.bitbucket.org',
    'bitbucket.org',
    'gitlab.com',
    'metadata.google.internal',
    'metadata.goog',
    'instance-data.ec2.internal',
  ])('rejects managed or metadata host %s', host => {
    expect(validateNetworkSecretInput({ ...VALID, allowedHosts: host })).toBe('host-forbidden');
  });

  it.each([
    'kilo.ai',
    'app.kilo.ai',
    'kilocode.ai',
    'sub.kiloapps.io',
    'kilosessions.ai',
    'foo.localhost',
    'svc.local',
    'api.internal',
    'printer.home.arpa',
  ])('rejects platform or private host %s', host => {
    expect(validateNetworkSecretInput({ ...VALID, allowedHosts: host })).toBe('host-forbidden');
  });

  it('allows public domains and the GitHub npm registry', () => {
    for (const host of [
      'npm.pkg.github.com',
      'registry.npmjs.org',
      'api.example.com',
      'EXAMPLE.COM.',
    ]) {
      expect(validateNetworkSecretInput({ ...VALID, allowedHosts: host })).toBeNull();
    }
  });

  it('reports field order: key, then value, then allowed hosts', () => {
    expect(validateNetworkSecretInput({ key: '', value: '', allowedHosts: '' })).toBe('key-empty');
    expect(validateNetworkSecretInput({ key: 'NPM_TOKEN', value: '', allowedHosts: '' })).toBe(
      'value-required'
    );
    expect(
      validateNetworkSecretInput({ key: 'NPM_TOKEN', value: 'secret', allowedHosts: '' })
    ).toBe('hosts-empty');
  });
});

describe('networkSecretErrorField', () => {
  it('maps every error to its field', () => {
    expect(networkSecretErrorField('key-invalid')).toBe('key');
    expect(networkSecretErrorField('value-invalid')).toBe('value');
    expect(networkSecretErrorField('host-forbidden')).toBe('allowedHosts');
  });
});
