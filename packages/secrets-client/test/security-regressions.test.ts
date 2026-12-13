import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleResult } from '@kilocode/sts-contracts';
import { createSecrets, type BundleTransport } from '../src/client';
import { createHttpSecrets } from '../src/http';

const okBundle = (etag: string, value: string): BundleResult =>
  ({
    status: 'ok',
    workload: 'web',
    environment: 'production',
    etag,
    stale: false,
    fetchedAt: '2026-12-13T00:00:00.000Z',
    secrets: { FOO: { value, version: 1 } },
    missing: [],
  }) as BundleResult;

afterEach(() => {
  vi.useRealTimers();
});

describe('identity rejection suspension', () => {
  it('suspends the held bundle as soon as the first verified refusal lands', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const retry = Promise.withResolvers<BundleResult>();
    let calls = 0;
    const transport: BundleTransport = async (_request, hooks) => {
      calls += 1;
      if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
      hooks?.onIdentityRejected?.();
      return await retry.promise;
    };
    const secrets = createSecrets(transport);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    // Past the revalidate-after age: this read starts a revalidation whose transport reports
    // the refusal before its retry settles; it still answers the held copy for that read.
    vi.setSystemTime(Date.now() + 241_000);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    // The verified refusal has landed: the held bundle must no longer serve.
    await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });
    retry.resolve(okBundle('"0123456789abcde0"', 'two'));
  });

  it('gives identity_rejected denials a bounded retry instead of a terminal latch', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    let denied = true;
    const transport: BundleTransport = async () =>
      denied
        ? ({ status: 'denied', reason: 'identity_rejected' } as BundleResult)
        : okBundle('"0123456789abcdef"', 'recovered');
    const secrets = createSecrets(transport);
    await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'denied' });
    denied = false;
    vi.setSystemTime(Date.now() + 6_000);
    await expect(secrets.get('FOO')).resolves.toBe('recovered');
  });

  it('disputes a held bundle when an older attempt returns a different ETag', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const oldAttempt = Promise.withResolvers<BundleResult>();
    let calls = 0;
    const transport: BundleTransport = async request => {
      calls += 1;
      if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
      if (calls === 2) {
        // The older overlapping attempt: lands last with the rotated bundle.
        return await oldAttempt.promise;
      }
      // The newer attempt confirms the pre-rotation ETag.
      void request;
      return {
        status: 'not_modified',
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-12-13T00:00:00.000Z',
      } as BundleResult;
    };
    const secrets = createSecrets(transport);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    vi.setSystemTime(Date.now() + 241_000);
    // Start the older attempt (serves held copy), then let it time out at the attempt
    // deadline so this read starts the newer attempt, which confirms the old ETag.
    await expect(secrets.get('FOO')).resolves.toBe('one');
    vi.setSystemTime(Date.now() + 6_000);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    oldAttempt.resolve(okBundle('"fedcba9876543210"', 'two'));
    await Promise.resolve();
    await Promise.resolve();
    // The rotated winner is disputed, not served fresh: values stay the held copy until a
    // fresh revalidation settles, and the next read must revalidate rather than trust age.
    await expect(secrets.get('FOO')).resolves.toBe('one');
  });
});

describe('HTTP 401/403 handling', () => {
  it('treats a non-contract 401 body as an immediate pending denial, dropping the cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    let calls = 0;
    const fetchFn = async () => {
      calls += 1;
      return calls === 1
        ? new Response(JSON.stringify(okBundle('"0123456789abcdef"', 'one')), { status: 200 })
        : new Response('<html>access denied</html>', { status: 401 });
    };
    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken: async () => 'token',
      fetch: fetchFn as typeof fetch,
    });
    await expect(secrets.get('FOO')).resolves.toBe('one');
    vi.setSystemTime(Date.now() + 241_000);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    await vi.waitFor(async () => {
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });
    });
  });
});
