import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readSecurityAutoAnalysisSecret,
  secretsSource,
  type SecurityAutoAnalysisSecretName,
  type SecurityAutoAnalysisSecretsEnv,
} from './secrets';

const NAMES: SecurityAutoAnalysisSecretName[] = [
  'INTERNAL_API_SECRET',
  'CALLBACK_TOKEN_SECRET',
  'NEXTAUTH_SECRET',
];
/** The binding each bundle name reads in development, repeated so a loop can place it in the env. */
const BINDING: Record<SecurityAutoAnalysisSecretName, string> = {
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
  CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
};
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'security-auto-analysis',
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
function stsBinding(bundle = okBundle({ INTERNAL_API_SECRET: 'bundle-internal' })) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get }, get };
}

/** Places the development binding under the name this Worker reads there. */
function legacyEnv(
  name: SecurityAutoAnalysisSecretName,
  secret: { get(): Promise<string> }
): SecurityAutoAnalysisSecretsEnv {
  return { ENVIRONMENT: 'development', [BINDING[name]]: secret };
}

describe('secretsSource', () => {
  it('fixes the source by environment and refuses anything else', () => {
    expect(secretsSource({ ENVIRONMENT: 'production' })).toBe('sts');
    expect(secretsSource({ ENVIRONMENT: 'development' })).toBe('secrets-store');
    expect(secretsSource({})).toBeUndefined();
    expect(secretsSource({ ENVIRONMENT: 'staging' })).toBeUndefined();
  });
});

describe('readSecurityAutoAnalysisSecret', () => {
  it.each(NAMES)(
    'reads %s from the bundle in production and from its binding in development',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
      const env: SecurityAutoAnalysisSecretsEnv = {
        ...legacyEnv(name, store.secret),
        STS: sts.binding,
      };

      expect(await readSecurityAutoAnalysisSecret(env, name)).toBe('legacy-value');
      expect(sts.getBundle).not.toHaveBeenCalled();

      expect(
        await readSecurityAutoAnalysisSecret({ ...env, ENVIRONMENT: 'production' }, name)
      ).toBe('bundle-value');
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      expect(await readSecurityAutoAnalysisSecret(env, name)).toBe('legacy-value');
      expect(store.get).toHaveBeenCalledTimes(2);
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('reads a plain Worker secret in development, which arrives as a string', async () => {
    expect(
      await readSecurityAutoAnalysisSecret(
        { ENVIRONMENT: 'development', INTERNAL_API_SECRET: 'plain-value' },
        'INTERNAL_API_SECRET'
      )
    ).toBe('plain-value');
  });

  it('refuses a name the production bundle does not serve without reading the binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['INTERNAL_API_SECRET']));
    const env = {
      ...legacyEnv('INTERNAL_API_SECRET', store.secret),
      STS: sts.binding,
      ENVIRONMENT: 'production',
    };

    await expect(readSecurityAutoAnalysisSecret(env, 'INTERNAL_API_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every read without the STS binding or in an unrecognised environment', async () => {
    const store = storeSecret('legacy-value');
    const production = {
      ...legacyEnv('INTERNAL_API_SECRET', store.secret),
      ENVIRONMENT: 'production',
    };

    await expect(readSecurityAutoAnalysisSecret(production, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /requires the STS service binding/
    );
    await expect(
      readSecurityAutoAnalysisSecret(
        { ...legacyEnv('INTERNAL_API_SECRET', store.secret), ENVIRONMENT: 'staging' },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toThrow(/ENVIRONMENT/);
    await expect(
      readSecurityAutoAnalysisSecret(
        { ...legacyEnv('INTERNAL_API_SECRET', store.secret), ENVIRONMENT: undefined },
        'INTERNAL_API_SECRET'
      )
    ).rejects.toThrow(/ENVIRONMENT/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('fails closed when the development binding is absent', async () => {
    await expect(
      readSecurityAutoAnalysisSecret({ ENVIRONMENT: 'development' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/INTERNAL_API_SECRET is not configured/);
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = { STS: sts.binding, ENVIRONMENT: 'production' };

    expect(await readSecurityAutoAnalysisSecret(env, 'INTERNAL_API_SECRET')).toBe(
      'bundle-internal'
    );
    expect(await readSecurityAutoAnalysisSecret(env, 'INTERNAL_API_SECRET')).toBe(
      'bundle-internal'
    );
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});
