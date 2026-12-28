import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readCodeReviewInfraSecret,
  secretsSource,
  type CodeReviewInfraSecretName,
} from './secrets';

const NAMES: CodeReviewInfraSecretName[] = [
  'INTERNAL_API_SECRET',
  'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'kilo-code-review-worker',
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

const OLD_ALIASES = { CALLBACK_TOKEN_SECRET: 'old-alias-value' };
const fullBundle = {
  ...OLD_ALIASES,
  ...Object.fromEntries(NAMES.map(name => [name, 'bundle-value'])),
};

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(bundle = okBundle(fullBundle)) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get }, get };
}

/** Every binding this deployment holds, all from one store value. */
function legacyEnv(secret: { get(): Promise<string> }) {
  return {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    INTERNAL_API_SECRET: secret,
    CALLBACK_TOKEN_SECRET: secret,
  };
}

describe('secretsSource', () => {
  it('defaults to the legacy binding source', () => {
    expect(secretsSource({})).toBe('secrets-store');
  });

  it.each(['secrets-store', 'sts'] as const)('accepts %s outside production', source => {
    expect(secretsSource({ ENVIRONMENT: 'development', SECRETS_SOURCE: source })).toBe(source);
  });

  it('pins production to the bundle whatever the selector says', () => {
    expect(secretsSource({ ENVIRONMENT: 'production' })).toBe('sts');
    expect(secretsSource({ ENVIRONMENT: 'production', SECRETS_SOURCE: 'secrets-store' })).toBe(
      'sts'
    );
    expect(secretsSource({ ENVIRONMENT: 'production', SECRETS_SOURCE: 'infisical' })).toBe('sts');
  });

  it('fails closed on an unknown source outside production', () => {
    expect(() =>
      secretsSource({ ENVIRONMENT: 'development', SECRETS_SOURCE: 'infisical' })
    ).toThrow(/SECRETS_SOURCE/);
  });
});

describe('readCodeReviewInfraSecret', () => {
  it.each(NAMES)(
    'reads %s from its binding by default and from the bundle under sts',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding();
      const env = { ...legacyEnv(store.secret), STS: sts.binding };

      expect(await readCodeReviewInfraSecret(env, name)).toBe('legacy-value');
      expect(sts.getBundle).not.toHaveBeenCalled();

      expect(await readCodeReviewInfraSecret({ ...env, SECRETS_SOURCE: 'sts' }, name)).toBe(
        'bundle-value'
      );
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      // Flipping the variable back reads the legacy binding again.
      expect(
        await readCodeReviewInfraSecret({ ...env, SECRETS_SOURCE: 'secrets-store' }, name)
      ).toBe('legacy-value');
      expect(store.get).toHaveBeenCalledTimes(2);
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('reads production from the bundle without a selector', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding();
    const env = {
      ...legacyEnv(store.secret),
      ENVIRONMENT: 'production',
      SECRETS_SOURCE: 'secrets-store',
      STS: sts.binding,
    };

    expect(await readCodeReviewInfraSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-value');
    expect(store.get).not.toHaveBeenCalled();
  });

  it('reads a plain Worker secret, which arrives as a string', async () => {
    expect(
      await readCodeReviewInfraSecret({ INTERNAL_API_SECRET: 'plain-value' }, 'INTERNAL_API_SECRET')
    ).toBe('plain-value');
  });

  it.each(NAMES)('refuses %s when the bundle does not serve it', async name => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle(OLD_ALIASES, [name]));
    const env = { ...legacyEnv(store.secret), STS: sts.binding, SECRETS_SOURCE: 'sts' };

    await expect(readCodeReviewInfraSecret(env, name)).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every read without the STS binding or on an unknown source', async () => {
    const store = storeSecret('legacy-value');
    const env = { ...legacyEnv(store.secret), SECRETS_SOURCE: 'sts' };

    await expect(readCodeReviewInfraSecret(env, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
    await expect(
      readCodeReviewInfraSecret({ ...env, SECRETS_SOURCE: 'infisical' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/SECRETS_SOURCE/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('fails closed when the legacy binding is absent', async () => {
    await expect(readCodeReviewInfraSecret({}, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /INTERNAL_API_SECRET is not configured/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding();
    const env = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      STS: sts.binding,
      SECRETS_SOURCE: 'sts',
    };

    for (const name of NAMES) {
      expect(await readCodeReviewInfraSecret(env, name)).toBe('bundle-value');
    }
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('returns an empty value as stored from either source', async () => {
    const store = storeSecret('');
    const sts = stsBinding(okBundle({ ...fullBundle, INTERNAL_API_SECRET: '' }));

    // The reader returns the stored value unchanged; every caller keeps its own empty-value
    // policy.
    expect(await readCodeReviewInfraSecret(legacyEnv(store.secret), 'INTERNAL_API_SECRET')).toBe(
      ''
    );
    expect(
      await readCodeReviewInfraSecret(
        {
          STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
          STS: sts.binding,
          SECRETS_SOURCE: 'sts',
        },
        'INTERNAL_API_SECRET'
      )
    ).toBe('');
  });
});
