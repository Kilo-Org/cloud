import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  createSecretsComparison,
  SECRETS_COMPARE_EVENT,
  readKiloChatSecret,
  secretsSource,
  type KiloChatSecretName,
  type KiloChatSecretsEnv,
} from './secrets';

const NAMES: KiloChatSecretName[] = [
  'NEXTAUTH_SECRET',
  'GATEWAY_TOKEN_SECRET',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'INTERNAL_API_SECRET',
];
/** The binding each bundle name reads today, repeated so a loop can place it in the env. */
const BINDING: Record<KiloChatSecretName, string> = {
  NEXTAUTH_SECRET: 'NEXTAUTH_SECRET',
  GATEWAY_TOKEN_SECRET: 'GATEWAY_TOKEN_SECRET',
  R2_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID',
  R2_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY',
  INTERNAL_API_SECRET: 'INTERNAL_API_SECRET',
};
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'kilo-chat',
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

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get }, get };
}

/** Places the legacy binding under the name this Worker reads today. */
function legacyEnv(
  name: KiloChatSecretName,
  secret: { get(): Promise<string> }
): KiloChatSecretsEnv {
  return { [BINDING[name]]: secret };
}

describe('secretsSource', () => {
  it('defaults to the legacy binding source', () => {
    expect(secretsSource({})).toBe('secrets-store');
  });

  it.each(['secrets-store', 'sts'] as const)('accepts %s', source => {
    expect(secretsSource({ SECRETS_SOURCE: source })).toBe(source);
  });

  it('fails closed on an unknown source', () => {
    expect(() => secretsSource({ SECRETS_SOURCE: 'infisical' })).toThrow(/SECRETS_SOURCE/);
  });
});

describe('readKiloChatSecret', () => {
  it.each(NAMES)(
    'reads %s from its binding by default and from the bundle under sts',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
      const env = { ...legacyEnv(name, store.secret), STS: sts.binding };

      expect(await readKiloChatSecret(env, name)).toBe('legacy-value');
      expect(sts.getBundle).not.toHaveBeenCalled();

      expect(await readKiloChatSecret({ ...env, SECRETS_SOURCE: 'sts' }, name)).toBe(
        'bundle-value'
      );
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      // Flipping the variable back reads the legacy binding again.
      expect(await readKiloChatSecret({ ...env, SECRETS_SOURCE: 'secrets-store' }, name)).toBe(
        'legacy-value'
      );
      expect(store.get).toHaveBeenCalledTimes(2);
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  it('reads a plain Worker secret, which arrives as a string', async () => {
    expect(await readKiloChatSecret({ NEXTAUTH_SECRET: 'plain-value' }, 'NEXTAUTH_SECRET')).toBe(
      'plain-value'
    );
  });

  it('refuses a name the bundle does not serve without reading the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['NEXTAUTH_SECRET']));
    const env = {
      ...legacyEnv('NEXTAUTH_SECRET', store.secret),
      STS: sts.binding,
      SECRETS_SOURCE: 'sts',
    };

    await expect(readKiloChatSecret(env, 'NEXTAUTH_SECRET')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every read without the STS binding or on an unknown source', async () => {
    const store = storeSecret('legacy-value');
    const env = { ...legacyEnv('NEXTAUTH_SECRET', store.secret), SECRETS_SOURCE: 'sts' };

    await expect(readKiloChatSecret(env, 'NEXTAUTH_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
    await expect(
      readKiloChatSecret({ ...env, SECRETS_SOURCE: 'infisical' }, 'NEXTAUTH_SECRET')
    ).rejects.toThrow(/SECRETS_SOURCE/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('fails closed when the legacy binding is absent', async () => {
    await expect(readKiloChatSecret({}, 'NEXTAUTH_SECRET')).rejects.toThrow(
      /NEXTAUTH_SECRET is not configured/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ NEXTAUTH_SECRET: 'bundle-nexauth' }));
    const env = { STS: sts.binding, SECRETS_SOURCE: 'sts' };

    expect(await readKiloChatSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nexauth');
    expect(await readKiloChatSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-nexauth');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});

describe('secrets comparison', () => {
  it('does not register work or read the broker unless explicitly enabled', () => {
    const { binding, getBundle } = stsBinding();
    const { admitted } = createSecretsComparison();
    const waitUntil = vi.fn();
    const ctx = { waitUntil };
    admitted({ STS: binding }, ctx, 'attachment-fallback');
    admitted({ STS: binding, SECRETS_COMPARE_ENABLED: 'false' }, ctx, 'attachment-fallback');
    expect(waitUntil).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
  });

  it('qualifies each canonical name once, recording only fixed names and outcomes', async () => {
    const different = 'R2_ACCESS_KEY_ID';
    const missing = 'R2_SECRET_ACCESS_KEY';
    const bundle = Object.fromEntries(
      NAMES.filter(name => name !== missing).map(name => [
        name,
        name === different ? 'different' : 'legacy',
      ])
    );
    const { binding, getBundle } = stsBinding(okBundle(bundle, [missing]));
    const legacy = Object.fromEntries(NAMES.map(name => [BINDING[name], 'legacy']));
    const env = { ...legacy, STS: binding, SECRETS_COMPARE_ENABLED: 'true' };
    const { admitted } = createSecretsComparison();
    const work: Promise<unknown>[] = [];
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      work.push(promise);
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      admitted(env, undefined, 'attachment-fallback');
      const refused = {
        waitUntil() {
          throw new Error('no lifetime');
        },
      };
      admitted(env, refused, 'attachment-fallback');
      await Promise.resolve();
      expect(getBundle).not.toHaveBeenCalled();
      admitted(env, { waitUntil }, 'attachment-fallback');
      admitted(env, { waitUntil }, 'attachment-fallback');
      expect(waitUntil).toHaveBeenCalledTimes(1);
      await Promise.all(work);
      expect(getBundle).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual(
        NAMES.map(secret => [
          SECRETS_COMPARE_EVENT,
          {
            route: 'attachment-fallback',
            secret,
            source: 'secrets-store',
            result: secret === different ? 'mismatch' : secret === missing ? 'unproven' : 'match',
          },
        ])
      );
    } finally {
      log.mockRestore();
    }
  });
});
