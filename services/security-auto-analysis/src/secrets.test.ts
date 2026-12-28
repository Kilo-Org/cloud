import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readSecurityAutoAnalysisInternalApiSecret,
  readSecurityAutoAnalysisSecret,
  secretsSource,
  type SecurityAutoAnalysisSecretName,
  type SecurityAutoAnalysisSecretsEnv,
} from './secrets';

const NAMES: SecurityAutoAnalysisSecretName[] = ['CALLBACK_TOKEN_SECRET', 'NEXTAUTH_SECRET'];
/** The binding each bundle name reads in development, repeated so a loop can place it in the env. */
const BINDING: Record<SecurityAutoAnalysisSecretName, string> = {
  CALLBACK_TOKEN_SECRET: 'CALLBACK_TOKEN_SECRET',
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
};
const ETAG = '"0123456789abcdef"';

type BundleResult = Awaited<ReturnType<BundleBinding['getBundle']>>;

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
function stsBinding(bundle: BundleResult = okBundle({ NEXTAUTH_SECRET: 'bundle-nexauth' })) {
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
  return {
    ENVIRONMENT: 'development',
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-auto-analysis-test-broker-key',
    [BINDING[name]]: secret,
  };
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
        { ENVIRONMENT: 'development', NEXTAUTH_SECRET: 'plain-value' },
        'NEXTAUTH_SECRET'
      )
    ).toBe('plain-value');
  });

  it('refuses a name the production bundle does not serve without reading the binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['NEXTAUTH_SECRET']));
    const env = {
      ...legacyEnv('NEXTAUTH_SECRET', store.secret),
      STS: sts.binding,
      ENVIRONMENT: 'production',
    };

    await expect(readSecurityAutoAnalysisSecret(env, 'NEXTAUTH_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every read without the STS binding or in an unrecognised environment', async () => {
    const store = storeSecret('legacy-value');
    const production = {
      ...legacyEnv('CALLBACK_TOKEN_SECRET', store.secret),
      ENVIRONMENT: 'production',
    };

    await expect(
      readSecurityAutoAnalysisSecret(production, 'CALLBACK_TOKEN_SECRET')
    ).rejects.toThrow(/requires the STS service binding/);
    await expect(
      readSecurityAutoAnalysisSecret(
        { ...legacyEnv('CALLBACK_TOKEN_SECRET', store.secret), ENVIRONMENT: 'staging' },
        'CALLBACK_TOKEN_SECRET'
      )
    ).rejects.toThrow(/ENVIRONMENT/);
    await expect(
      readSecurityAutoAnalysisSecret(
        { ...legacyEnv('CALLBACK_TOKEN_SECRET', store.secret), ENVIRONMENT: undefined },
        'CALLBACK_TOKEN_SECRET'
      )
    ).rejects.toThrow(/ENVIRONMENT/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('fails closed when the development binding is absent', async () => {
    await expect(
      readSecurityAutoAnalysisSecret({ ENVIRONMENT: 'development' }, 'CALLBACK_TOKEN_SECRET')
    ).rejects.toThrow(/CALLBACK_TOKEN_SECRET is not configured/);
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ CALLBACK_TOKEN_SECRET: 'bundle-callback' }));
    const env = {
      STS: sts.binding,
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-auto-analysis-test-broker-key',
    };

    expect(await readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET')).toBe(
      'bundle-callback'
    );
    expect(await readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET')).toBe(
      'bundle-callback'
    );
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('prefers the canonical callback secret over the legacy row', async () => {
    const sts = stsBinding(
      okBundle({
        CALLBACK_TOKEN_SECRET: 'legacy-callback',
        CODE_REVIEW_CALLBACK_TOKEN_SECRET: 'canonical-callback',
      })
    );
    const env = {
      STS: sts.binding,
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-auto-analysis-test-broker-key',
    };

    expect(await readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET')).toBe(
      'canonical-callback'
    );
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it.each([
    ['not granted', okBundle({ CALLBACK_TOKEN_SECRET: 'legacy-callback' })],
    [
      'granted but missing',
      okBundle({ CALLBACK_TOKEN_SECRET: 'legacy-callback' }, ['CODE_REVIEW_CALLBACK_TOKEN_SECRET']),
    ],
  ])(
    'falls back to the legacy callback secret when the canonical row is %s',
    async (_case, bundle) => {
      const sts = stsBinding(bundle);
      const env = {
        STS: sts.binding,
        ENVIRONMENT: 'production',
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-auto-analysis-test-broker-key',
      };

      expect(await readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET')).toBe(
        'legacy-callback'
      );
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it.each([
    [
      'both callback names are granted but missing',
      okBundle({}, ['CALLBACK_TOKEN_SECRET', 'CODE_REVIEW_CALLBACK_TOKEN_SECRET']),
      {
        reason: 'missing',
        message:
          'Secret "CODE_REVIEW_CALLBACK_TOKEN_SECRET" is missing from the bundle: the policy grants it and the manager holds no value',
      },
    ],
    [
      'the canonical row is granted but missing and the legacy row is not granted',
      okBundle({}, ['CODE_REVIEW_CALLBACK_TOKEN_SECRET']),
      {
        reason: 'missing',
        message:
          'Secret "CODE_REVIEW_CALLBACK_TOKEN_SECRET" is missing from the bundle: the policy grants it and the manager holds no value',
      },
    ],
    [
      'the canonical row is not granted and the legacy row is granted but missing',
      okBundle({}, ['CALLBACK_TOKEN_SECRET']),
      {
        reason: 'missing',
        message:
          'Secret "CALLBACK_TOKEN_SECRET" is missing from the bundle: the policy grants it and the manager holds no value',
      },
    ],
    [
      'neither callback name is granted',
      okBundle({}),
      {
        reason: 'not_granted',
        message: 'Secret "CALLBACK_TOKEN_SECRET" is not granted to this workload',
      },
    ],
  ])('fails closed when %s', async (_case, bundle, expected) => {
    const sts = stsBinding(bundle);
    const env = {
      STS: sts.binding,
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-auto-analysis-test-broker-key',
    };

    await expect(
      readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET')
    ).rejects.toMatchObject(expected);
  });

  it('does not fall back to the legacy callback secret when the bundle read is denied', async () => {
    const sts = stsBinding({ status: 'denied', reason: 'unknown_workload' });
    const env = {
      STS: sts.binding,
      ENVIRONMENT: 'production',
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-security-auto-analysis-test-broker-key',
    };

    await expect(
      readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET')
    ).rejects.toMatchObject({ reason: 'denied' });
  });

  it('keeps reading the local CALLBACK_TOKEN_SECRET binding in development', async () => {
    const store = storeSecret('local-callback');
    const env: SecurityAutoAnalysisSecretsEnv = {
      ENVIRONMENT: 'development',
      CALLBACK_TOKEN_SECRET: store.secret,
      STS: stsBinding(okBundle({ CODE_REVIEW_CALLBACK_TOKEN_SECRET: 'canonical-callback' }))
        .binding,
    };

    expect(await readSecurityAutoAnalysisSecret(env, 'CALLBACK_TOKEN_SECRET')).toBe(
      'local-callback'
    );
    expect(store.get).toHaveBeenCalledOnce();
  });
});

describe('readSecurityAutoAnalysisInternalApiSecret', () => {
  it('reads the development binding, plain or wrapped', async () => {
    expect(
      await readSecurityAutoAnalysisInternalApiSecret({
        ENVIRONMENT: 'development',
        INTERNAL_API_SECRET: 'plain',
      })
    ).toBe('plain');
    expect(
      await readSecurityAutoAnalysisInternalApiSecret({
        ENVIRONMENT: 'development',
        INTERNAL_API_SECRET: { get: async () => 'stored' },
      })
    ).toBe('stored');
  });

  it('refuses production and unknown environments without an STS read', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    for (const environment of ['production', 'staging', undefined]) {
      await expect(
        readSecurityAutoAnalysisInternalApiSecret({
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          ENVIRONMENT: environment,
          STS: sts.binding,
          INTERNAL_API_SECRET: 'plain',
        })
      ).rejects.toThrow(/development Secrets Store profile/);
    }
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});
