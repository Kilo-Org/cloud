import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { readGitTokenServiceSecret, type GitTokenServiceSecretName } from './secrets';

const NAMES: GitTokenServiceSecretName[] = [
  'NEXTAUTH_SECRET',
  'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
  'BITBUCKET_CLIENT_SECRET',
  'GITHUB_APP_PRIVATE_KEY',
  'GITHUB_LITE_APP_PRIVATE_KEY',
  'GITHUB_APP_CLIENT_SECRET',
  'GITLAB_CLIENT_SECRET',
  'BITBUCKET_OAUTH_CREDENTIAL_ACTIVE_PRIVATE_KEY',
  'USER_GITHUB_APP_TOKEN_ACTIVE_PRIVATE_KEY',
  'USER_GITHUB_APP_TOKEN_DECRYPT_PRIVATE_KEYS',
];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'git-token-service',
    environment: 'production' as const,
    etag: ETAG,
    stale: false,
    fetchedAt: '2026-11-27T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(bundle = okBundle({ NEXTAUTH_SECRET: 'bundle-nexauth' })) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readGitTokenServiceSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(
      await readGitTokenServiceSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        name
      )
    ).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['NEXTAUTH_SECRET']));
    await expect(
      readGitTokenServiceSecret(
        { STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key', STS: sts.binding },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without the STS binding', async () => {
    await expect(
      readGitTokenServiceSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          NEXTAUTH_SECRET: 'unused-dev-value',
        },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
  });

  it.each(NAMES)('reads %s from the existing dev binding without calling STS', async name => {
    const sts = stsBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      GIT_TOKEN_DEV_SECRET_BINDINGS: 'true',
      WORKER_ENV: 'development',
      [name]: { get: async () => 'dev-value' },
      STS: sts.binding,
    };
    expect(await readGitTokenServiceSecret(env, name)).toBe('dev-value');
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it('ignores the dev binding flag in production', async () => {
    const sts = stsBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      WORKER_ENV: 'production',
      GIT_TOKEN_DEV_SECRET_BINDINGS: 'true',
      NEXTAUTH_SECRET: 'unused-dev-value',
      STS: sts.binding,
    };
    expect(await readGitTokenServiceSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nexauth');
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nexauth' }));
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
    };

    expect(await readGitTokenServiceSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nexauth');
    expect(await readGitTokenServiceSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nexauth');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});
