import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  compareAdmittedSecret,
  readScimSyncSecret,
  secretsSource,
  type ScimSyncSecretName,
  type ScimSyncSecretsEnv,
} from './secrets';

const NAMES: ScimSyncSecretName[] = ['WORKOS_API_KEY', 'WORKOS_CLIENT_ID', 'INTERNAL_API_SECRET'];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'cloudflare-scim-sync',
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

/** Every legacy binding mapped to the same store, so any name resolves to `store.get`. */
function legacyEnv(secret: { get(): Promise<string> }, sts?: BundleBinding): ScimSyncSecretsEnv {
  return {
    WORKOS_API_KEY: secret,
    WORKOS_CLIENT_ID: secret,
    INTERNAL_API_SECRET: secret,
    ...(sts === undefined ? {} : { STS: sts }),
  };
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

describe('readScimSyncSecret', () => {
  it.each(NAMES)('reads %s from the binding by default and the bundle under sts', async name => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    const env = legacyEnv(store.secret, sts.binding);

    expect(await readScimSyncSecret(env, name)).toBe('legacy-value');
    expect(sts.getBundle).not.toHaveBeenCalled();

    expect(await readScimSyncSecret({ ...env, SECRETS_SOURCE: 'sts' }, name)).toBe('bundle-value');
    expect(store.get).toHaveBeenCalledOnce();
    expect(sts.getBundle).toHaveBeenCalledOnce();

    // Flipping the variable back reads the legacy binding again.
    expect(await readScimSyncSecret({ ...env, SECRETS_SOURCE: 'secrets-store' }, name)).toBe(
      'legacy-value'
    );
    expect(store.get).toHaveBeenCalledTimes(2);
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('reads a plain Worker secret, which arrives as a string', async () => {
    expect(await readScimSyncSecret({ WORKOS_API_KEY: 'plain-value' }, 'WORKOS_API_KEY')).toBe(
      'plain-value'
    );
  });

  it('refuses a name the bundle does not serve without reading the legacy binding', async () => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, ['WORKOS_CLIENT_ID']));
    const env = { ...legacyEnv(store.secret, sts.binding), SECRETS_SOURCE: 'sts' };

    await expect(readScimSyncSecret(env, 'WORKOS_CLIENT_ID')).rejects.toBeInstanceOf(
      SecretUnavailableError
    );
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every read without the STS binding or on an unknown source', async () => {
    const store = storeSecret('legacy-value');
    const env = { ...legacyEnv(store.secret), SECRETS_SOURCE: 'sts' };

    await expect(readScimSyncSecret(env, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
    await expect(
      readScimSyncSecret({ ...env, SECRETS_SOURCE: 'infisical' }, 'INTERNAL_API_SECRET')
    ).rejects.toThrow(/SECRETS_SOURCE/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('fails closed when the legacy binding is absent', async () => {
    await expect(readScimSyncSecret({}, 'WORKOS_API_KEY')).rejects.toThrow(
      /WORKOS_API_KEY is not configured/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = { STS: sts.binding, SECRETS_SOURCE: 'sts' };

    expect(await readScimSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readScimSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});

describe('passive secret comparison', () => {
  it.each([
    ['synthetic-legacy', 'match'],
    ['synthetic-other', 'mismatch'],
    ['', 'unproven'],
    [undefined, 'unproven'],
  ] as const)('reports only the comparison result (%#)', async (other, result) => {
    const secret = 'WORKOS_API_KEY';
    const { binding, getBundle } = stsBinding(
      other === undefined ? okBundle({}, [secret]) : okBundle({ [secret]: other })
    );
    const env = { ENVIRONMENT: 'production', SECRETS_COMPARE_ENABLED: 'true', STS: binding };
    const work: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        work.push(promise);
      },
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      compareAdmittedSecret(env, ctx, secret, 'synthetic-legacy');
      compareAdmittedSecret(env, ctx, secret, 'synthetic-other');
      expect(work).toHaveLength(1);
      await Promise.all(work);
      expect(getBundle).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual([['scim_sync_secrets_compare', { secret, result }]]);
    } finally {
      log.mockRestore();
    }
  });

  it('does not read when off, in staging, or when waitUntil refuses the work', async () => {
    const { binding, getBundle } = stsBinding();
    const env = { ENVIRONMENT: 'production', SECRETS_COMPARE_ENABLED: 'true', STS: binding };
    const work: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        work.push(promise);
      },
    };
    const refused = {
      waitUntil(promise: Promise<unknown>) {
        work.push(promise);
        throw new Error('fixture refusal');
      },
    };
    compareAdmittedSecret(
      { ...env, SECRETS_COMPARE_ENABLED: 'false' },
      ctx,
      'WORKOS_API_KEY',
      'synthetic-legacy'
    );
    compareAdmittedSecret(
      { ...env, ENVIRONMENT: 'staging' },
      ctx,
      'WORKOS_API_KEY',
      'synthetic-legacy'
    );
    expect(work).toHaveLength(0);
    compareAdmittedSecret(env, refused, 'WORKOS_API_KEY', 'synthetic-legacy');
    expect(work).toHaveLength(1);
    await Promise.all(work);
    expect(getBundle).not.toHaveBeenCalled();
  });
});
