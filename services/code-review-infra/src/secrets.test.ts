import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import {
  readCodeReviewInfraSecret,
  type CodeReviewInfraSecretName,
} from './secrets';

const NAMES: CodeReviewInfraSecretName[] = [
  'INTERNAL_API_SECRET',
  'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
  'CODE_REVIEW_WORKER_AUTH_TOKEN',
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

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(bundle = okBundle({ INTERNAL_API_SECRET: 'bundle-internal' })) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readCodeReviewInfraSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding(okBundle({ [name]: 'bundle-value' }));
    expect(await readCodeReviewInfraSecret({ STS: sts.binding }, name)).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses a name the bundle does not serve', async () => {
    const sts = stsBinding(okBundle({}, ['CODE_REVIEW_WORKER_AUTH_TOKEN']));
    await expect(
      readCodeReviewInfraSecret({ STS: sts.binding }, 'CODE_REVIEW_WORKER_AUTH_TOKEN')
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('fails closed without the STS binding', async () => {
    await expect(readCodeReviewInfraSecret({}, 'INTERNAL_API_SECRET')).rejects.toThrow(
      /STS service binding is missing/
    );
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding(okBundle({ INTERNAL_API_SECRET: 'bundle-internal' }));
    const env = { STS: sts.binding };

    expect(await readCodeReviewInfraSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(await readCodeReviewInfraSecret(env, 'INTERNAL_API_SECRET')).toBe('bundle-internal');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });
});
