import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  compareAdmittedSecret,
  readSessionSyncSecret,
  secretsSource,
  type SessionSyncSecretName,
} from './secrets';

const NAMES: SessionSyncSecretName[] = [
  'NEXTAUTH_SECRET',
  'SESSION_SYNC_SECRET',
  'INTERNAL_API_SECRET',
];
const ETAG = '"0123456789abcdef"';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'session-sync',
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

const fullBundle = Object.fromEntries(NAMES.map(name => [name, 'bundle-value']));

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
    NEXTAUTH_SECRET: secret,
    SESSION_SYNC_SECRET: secret,
    INTERNAL_API_SECRET_PROD: secret,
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

describe('readSessionSyncSecret', () => {
  it.each(NAMES)(
    'reads %s from its binding by default and from the bundle under sts',
    async name => {
      const store = storeSecret('legacy-value');
      const sts = stsBinding();
      const env = { ...legacyEnv(store.secret), STS: sts.binding };

      expect(await readSessionSyncSecret(env, name)).toBe('legacy-value');
      expect(sts.getBundle).not.toHaveBeenCalled();

      expect(await readSessionSyncSecret({ ...env, SECRETS_SOURCE: 'sts' }, name)).toBe(
        'bundle-value'
      );
      expect(store.get).toHaveBeenCalledOnce();
      expect(sts.getBundle).toHaveBeenCalledOnce();

      // Flipping the variable back reads the legacy binding: the two signing secrets are held for the
      // isolate, the erase route's secret is read every time.
      expect(await readSessionSyncSecret({ ...env, SECRETS_SOURCE: 'secrets-store' }, name)).toBe(
        'legacy-value'
      );
      expect(store.get).toHaveBeenCalledTimes(name === 'INTERNAL_API_SECRET' ? 2 : 1);
      expect(sts.getBundle).toHaveBeenCalledOnce();
    }
  );

  const HELD_NAMES = NAMES.filter(name => name !== 'INTERNAL_API_SECRET');

  it.each(HELD_NAMES)('holds the resolved %s for the isolate, not the pending read', async name => {
    const store = storeSecret('legacy-value');
    const env = legacyEnv(store.secret);

    expect(await readSessionSyncSecret(env, name)).toBe('legacy-value');
    expect(await readSessionSyncSecret(env, name)).toBe('legacy-value');
    expect(store.get).toHaveBeenCalledOnce();
  });

  it('reads a plain Worker secret, which arrives as a string', async () => {
    expect(await readSessionSyncSecret({ NEXTAUTH_SECRET: 'plain-value' }, 'NEXTAUTH_SECRET')).toBe(
      'plain-value'
    );
  });

  it.each(NAMES)('refuses %s when the bundle does not serve it', async name => {
    const store = storeSecret('legacy-value');
    const sts = stsBinding(okBundle({}, [name]));
    const env = { ...legacyEnv(store.secret), STS: sts.binding, SECRETS_SOURCE: 'sts' };

    await expect(readSessionSyncSecret(env, name)).rejects.toBeInstanceOf(SecretUnavailableError);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('refuses every read without the STS binding or on an unknown source', async () => {
    const store = storeSecret('legacy-value');
    const env = { ...legacyEnv(store.secret), SECRETS_SOURCE: 'sts' };

    await expect(readSessionSyncSecret(env, 'NEXTAUTH_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
    await expect(
      readSessionSyncSecret({ ...env, SECRETS_SOURCE: 'infisical' }, 'NEXTAUTH_SECRET')
    ).rejects.toThrow(/SECRETS_SOURCE/);
    expect(store.get).not.toHaveBeenCalled();
  });

  it('fails closed when the legacy binding is absent', async () => {
    await expect(readSessionSyncSecret({}, 'SESSION_SYNC_SECRET')).rejects.toThrow(
      /SESSION_SYNC_SECRET is not configured/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding();
    const env = { STS: sts.binding, SECRETS_SOURCE: 'sts' };

    expect(await readSessionSyncSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-value');
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET')).toBe('bundle-value');
    expect(await readSessionSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('returns an empty value as stored, and does not hold it for the isolate', async () => {
    const store = storeSecret('');
    const env = legacyEnv(store.secret);

    // The caller applies its own empty-value policy; the reader must not substitute anything.
    expect(await readSessionSyncSecret(env, 'NEXTAUTH_SECRET')).toBe('');
    // Holding the empty value would pin a not-yet-populated item for the isolate's lifetime.
    expect(await readSessionSyncSecret(env, 'NEXTAUTH_SECRET')).toBe('');
    expect(store.get).toHaveBeenCalledTimes(2);
  });

  it('returns a bundle value that is empty as stored', async () => {
    const sts = stsBinding(okBundle({ ...fullBundle, NEXTAUTH_SECRET: '' }));

    expect(
      await readSessionSyncSecret({ STS: sts.binding, SECRETS_SOURCE: 'sts' }, 'NEXTAUTH_SECRET')
    ).toBe('');
  });

  it('does not hold a value under the caller minimum, so the next read sees the fix', async () => {
    const fixed = 'a'.repeat(32);
    const get = vi.fn().mockResolvedValueOnce('short').mockResolvedValue(fixed);
    const env = { NEXTAUTH_SECRET: { get } };

    // The caller refuses the short value; holding it would pin the misconfiguration.
    expect(await readSessionSyncSecret(env, 'NEXTAUTH_SECRET', undefined, 32)).toBe('short');
    expect(await readSessionSyncSecret(env, 'NEXTAUTH_SECRET', undefined, 32)).toBe(fixed);
    // The valid value is held from then on.
    expect(await readSessionSyncSecret(env, 'NEXTAUTH_SECRET', undefined, 32)).toBe(fixed);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reads the erase route secret on every call, so a rotation takes effect at once', async () => {
    const get = vi.fn().mockResolvedValue('internal-value');
    const env = { INTERNAL_API_SECRET_PROD: { get } };

    expect(await readSessionSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('internal-value');
    expect(await readSessionSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('internal-value');
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe('passive secret comparison', () => {
  it.each([
    ['synthetic-legacy', 'match'],
    ['synthetic-other', 'mismatch'],
    ['', 'unproven'],
    [undefined, 'unproven'],
    ['short', 'unproven'],
  ] as const)('reports only the comparison result (%#)', async (other, result) => {
    const secret = 'SESSION_SYNC_SECRET';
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
      compareAdmittedSecret(env, ctx, secret, 'synthetic-legacy', 8);
      compareAdmittedSecret(env, ctx, secret, 'synthetic-other', 8);
      expect(work).toHaveLength(1);
      await Promise.all(work);
      expect(getBundle).toHaveBeenCalledTimes(1);
      expect(log.mock.calls).toEqual([['session_sync_secrets_compare', { secret, result }]]);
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
      'SESSION_SYNC_SECRET',
      'synthetic-legacy',
      8
    );
    compareAdmittedSecret(
      { ...env, ENVIRONMENT: 'staging' },
      ctx,
      'SESSION_SYNC_SECRET',
      'synthetic-legacy',
      8
    );
    expect(work).toHaveLength(0);
    compareAdmittedSecret(env, refused, 'SESSION_SYNC_SECRET', 'synthetic-legacy', 8);
    expect(work).toHaveLength(1);
    await Promise.all(work);
    expect(getBundle).not.toHaveBeenCalled();
  });
});
