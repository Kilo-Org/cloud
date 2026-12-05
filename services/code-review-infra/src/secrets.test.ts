import { describe, expect, it, vi } from 'vitest';
import { SecretUnavailableError, type BundleBinding } from '@kilocode/secrets-client';
import { readCodeReviewInfraSecret, type CodeReviewInfraSecretName } from './secrets';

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

const fullBundle = Object.fromEntries(NAMES.map(name => [name, 'bundle-value']));

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function stsBinding(bundle = okBundle(fullBundle)) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

describe('readCodeReviewInfraSecret', () => {
  it.each(NAMES)('reads %s from the bundle', async name => {
    const sts = stsBinding();
    expect(await readCodeReviewInfraSecret({ STS: sts.binding }, name)).toBe('bundle-value');
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('refuses every read without the STS binding', async () => {
    await expect(readCodeReviewInfraSecret({}, 'CODE_REVIEW_WORKER_AUTH_TOKEN')).rejects.toThrow(
      /STS service binding is missing/
    );
  });

  it.each(NAMES)('refuses %s when the bundle does not serve it', async name => {
    const sts = stsBinding(okBundle({}, [name]));
    await expect(
      readCodeReviewInfraSecret({ STS: sts.binding }, name)
    ).rejects.toBeInstanceOf(SecretUnavailableError);
  });

  it('serves every read in an isolate from one bundle call', async () => {
    const sts = stsBinding();
    const env = { STS: sts.binding };

    for (const name of NAMES) {
      expect(await readCodeReviewInfraSecret(env, name)).toBe('bundle-value');
    }
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('returns an empty value as stored', async () => {
    const sts = stsBinding(okBundle({ ...fullBundle, CODE_REVIEW_WORKER_AUTH_TOKEN: '' }));

    // The middleware applies its own empty-value policy (it refuses an empty token); the reader
    // must not substitute anything.
    expect(
      await readCodeReviewInfraSecret({ STS: sts.binding }, 'CODE_REVIEW_WORKER_AUTH_TOKEN')
    ).toBe('');
  });
});
