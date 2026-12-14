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

  it('keeps a newer healthy bundle after a timed-out attempt reports identity rejection', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const lateRefusal = Promise.withResolvers<void>();
    const refused = Promise.withResolvers<void>();
    const transport = vi
      .fn<BundleTransport>()
      .mockResolvedValueOnce(okBundle('"0123456789abcdef"', 'old'))
      .mockImplementationOnce(async (_request, hooks) => {
        await lateRefusal.promise;
        hooks?.onIdentityRejected?.();
        refused.resolve();
        return { status: 'denied', reason: 'identity_rejected' };
      })
      .mockResolvedValueOnce(okBundle('"fedcba9876543210"', 'healthy'));
    const secrets = createSecrets(transport);
    await expect(secrets.get('FOO')).resolves.toBe('old');
    vi.setSystemTime(Date.now() + 241_000);
    await expect(secrets.get('FOO')).resolves.toBe('old');
    vi.setSystemTime(Date.now() + 10_000);
    await secrets.get('FOO');
    await expect(secrets.get('FOO')).resolves.toBe('healthy');

    lateRefusal.resolve();
    await refused.promise;
    await expect(secrets.get('FOO')).resolves.toBe('healthy');
    expect(transport).toHaveBeenCalledTimes(3);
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
  it.each([401, 403])(
    'suspends the bundle and retries a non-contract HTTP %s refusal',
    async status => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
      const dropped = Promise.withResolvers<boolean>();
      const invalidate = vi.fn((_token: string) => dropped.promise);
      let token = 'first';
      const getIdentityToken = Object.assign(() => token, { invalidate });
      const pulled = vi.fn();
      const controller = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      const body = new ReadableStream(
        { start: controller.resolve, pull: pulled },
        { highWaterMark: 0 }
      );
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json(okBundle('"0123456789abcdef"', 'one')))
        .mockResolvedValueOnce(new Response(body, { status }))
        .mockResolvedValueOnce(Response.json(okBundle('"fedcba9876543210"', 'two')));
      const secrets = createHttpSecrets({
        stsUrl: 'https://sts.test',
        getIdentityToken,
        fetch: fetchFn,
      });

      try {
        await expect(secrets.get('FOO')).resolves.toBe('one');
        vi.setSystemTime(Date.now() + 241_000);
        await expect(secrets.get('FOO')).resolves.toBe('one');
        await vi.waitFor(() => {
          expect(status === 401 ? invalidate : pulled).toHaveBeenCalledOnce();
        });
        await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

        if (status === 403) {
          const stream = await controller.promise;
          stream.enqueue(new TextEncoder().encode('<html>access denied</html>'));
          stream.close();
        }
        await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith('first'));
        token = 'fresh';
        dropped.resolve(true);
        await vi.waitFor(async () => {
          await expect(secrets.get('FOO')).resolves.toBe('two');
        });
        expect(fetchFn).toHaveBeenLastCalledWith(
          'https://sts.test/v1/bundle',
          expect.objectContaining({
            headers: expect.objectContaining({ Authorization: 'Bearer fresh' }),
          })
        );
      } finally {
        dropped.resolve(false);
        // End a pending body without leaking the transport's deadline timer when an assertion fails.
        (await controller.promise).error(new Error('test finished'));
      }
    }
  );
});
