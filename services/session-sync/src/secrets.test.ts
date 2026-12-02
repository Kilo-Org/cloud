import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { readSessionSyncSecret, type SessionSyncSecretName } from './secrets';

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

describe('readSessionSyncSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(await readSessionSyncSecret({ STS: sts.binding }, name)).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['SESSION_SYNC_SECRET']));
    await expect(
      readSessionSyncSecret({ STS: sts.binding }, 'SESSION_SYNC_SECRET')
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without the STS binding', async () => {
    await expect(
      readSessionSyncSecret(
        { ENVIRONMENT: 'production', NEXTAUTH_SECRET: 'unused-local-value' },
        'NEXTAUTH_SECRET'
      )
    ).rejects.toThrow(/STS service binding is missing/);
  });

  it('ignores the local binding flag in production and reads the STS bundle', async () => {
    const sts = stsBinding();
    const get = vi.fn(async () => 'local-signing-key');
    const env = {
      ENVIRONMENT: 'production',
      SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
      SESSION_SYNC_SECRET: { get },
      STS: sts.binding,
    };
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET')).toBe('bundle-value');
    expect(get).not.toHaveBeenCalled();
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('keeps raw-local string bindings', async () => {
    const env = {
      ENVIRONMENT: 'development',
      SESSION_SYNC_LOCAL_SECRET_BINDINGS: 'true',
      SESSION_SYNC_SECRET: 'local-signing-key',
    };
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET')).toBe('local-signing-key');
  });

  it('does not pin a too-short staging signing key before it rotates', async () => {
    const get = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('short')
      .mockResolvedValueOnce('staging-signing-key');
    const env = { ENVIRONMENT: 'staging', SESSION_SYNC_SECRET: { get } };
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET', undefined, 12)).toBe('short');
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET', undefined, 12)).toBe(
      'staging-signing-key'
    );
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET', undefined, 12)).toBe(
      'staging-signing-key'
    );
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reads a rotated staging internal key without waiting for isolate replacement', async () => {
    const get = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('staging-one')
      .mockResolvedValueOnce('staging-two');
    const env = { ENVIRONMENT: 'staging', INTERNAL_API_SECRET_PROD: { get } };
    expect(await readSessionSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('staging-one');
    expect(await readSessionSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('staging-two');
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding();
    const env = { STS: sts.binding };

    expect(await readSessionSyncSecret(env, 'NEXTAUTH_SECRET')).toBe('bundle-value');
    expect(await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET')).toBe('bundle-value');
    expect(await readSessionSyncSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('returns a bundle value that is empty as stored', async () => {
    const sts = stsBinding(okBundle({ ...fullBundle, NEXTAUTH_SECRET: '' }));

    expect(await readSessionSyncSecret({ STS: sts.binding }, 'NEXTAUTH_SECRET')).toBe('');
  });
});
