import { afterEach, describe, expect, it, vi } from 'vitest';
import { PendingIdentityDenialError, type BundleResult } from '@kilocode/sts-contracts';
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

  it('keeps a newer running fetch slot when an older attempt disputes an ETag', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const oldAttempt = Promise.withResolvers<BundleResult>();
    const newerAttempt = Promise.withResolvers<BundleResult>();
    const flush = async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    let calls = 0;
    const transport = vi.fn<BundleTransport>(async () => {
      calls += 1;
      if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
      if (calls === 2) return await oldAttempt.promise;
      if (calls === 3) {
        return {
          status: 'not_modified',
          etag: '"0123456789abcdef"',
          stale: false,
          fetchedAt: '2026-12-13T00:00:00.000Z',
        } as BundleResult;
      }
      if (calls === 4) return await newerAttempt.promise;
      return okBundle('"0011223344556677"', 'duplicate');
    });
    const secrets = createSecrets(transport, { notifyWaiters: true });
    await expect(secrets.get('FOO')).resolves.toBe('one');

    // Start the older attempt (id=2), let it time out, then confirm the held ETag with a
    // newer not_modified attempt (id=3).
    vi.setSystemTime(Date.now() + 241_000);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    vi.setSystemTime(Date.now() + 5_000);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    vi.setSystemTime(Date.now() + 10_000);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    await flush();

    // Past the revalidate age, a newer revalidation (id=4) is in flight while the held copy
    // serves this read.
    vi.setSystemTime(Date.now() + 241_000);
    await expect(secrets.get('FOO')).resolves.toBe('one');
    expect(calls).toBe(4);

    let pendingRead: Promise<string> | undefined;
    try {
      // The stale attempt (id=2) lands with a different ETag while attempt 4 is still running.
      oldAttempt.resolve(okBundle('"fedcba9876543210"', 'two'));
      await flush();

      // A read after the dispute must coalesce on the running revalidation (attempt 4) rather
      // than clobbering its fetch slot and starting a duplicate transport call.
      pendingRead = secrets.get('FOO');
      await flush();
      expect(calls).toBe(4);

      newerAttempt.resolve(okBundle('"0011223344556677"', 'three'));
      await expect(pendingRead).resolves.toBe('three');
      expect(calls).toBe(4);
    } finally {
      oldAttempt.resolve(okBundle('"fedcba9876543210"', 'two'));
      newerAttempt.resolve(okBundle('"0011223344556677"', 'three'));
      await pendingRead?.catch(() => undefined);
    }
  });

  it.each(['ok', 'not_modified'] as const)(
    'drops a higher-id overlapping %s answer started before identity rejection, while letting the retry recover',
    async overlapKind => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
      const attempt2Refusal = Promise.withResolvers<void>();
      const attempt2Rejected = Promise.withResolvers<void>();
      const attempt2Retry = Promise.withResolvers<BundleResult>();
      const attempt3Started = Promise.withResolvers<void>();
      const attempt3Answer = Promise.withResolvers<BundleResult>();
      let calls = 0;
      const transport: BundleTransport = async (_request, hooks) => {
        calls += 1;
        if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
        if (calls === 2) {
          await attempt2Refusal.promise;
          hooks?.onIdentityRejected?.();
          attempt2Rejected.resolve();
          return await attempt2Retry.promise;
        }
        attempt3Started.resolve();
        return await attempt3Answer.promise;
      };
      const secrets = createSecrets(transport);
      const attempt3Settled: Promise<unknown>[] = [];

      try {
        await expect(secrets.get('FOO')).resolves.toBe('one');
        // Start attempt 2 (id=2) under the initial identity generation.
        vi.setSystemTime(Date.now() + 241_000);
        await expect(secrets.get('FOO')).resolves.toBe('one');
        // Time out attempt 2 (5 s) into backing_off, then advance past max backoff (5 s) so a
        // higher-id overlapping attempt 3 (id=3) starts under the same pre-rejection generation.
        vi.setSystemTime(Date.now() + 5_000);
        await expect(secrets.get('FOO')).resolves.toBe('one');
        vi.setSystemTime(Date.now() + 6_000);
        await expect(
          secrets.get('FOO', { waitUntil: promise => void attempt3Settled.push(promise) })
        ).resolves.toBe('one');
        await attempt3Started.promise;
        expect(calls).toBe(3);
        expect(attempt3Settled).toHaveLength(1);

        // Attempt 2 hears identity rejection and suspends the cache.
        attempt2Refusal.resolve();
        await attempt2Rejected.promise;
        await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

        // Attempt 3 (higher id, but started under the rejected generation) resolves after
        // suspension: it must NOT repopulate or unsuspend the cache.
        attempt3Answer.resolve(
          overlapKind === 'ok'
            ? okBundle('"fedcba9876543210"', 'stale-higher-id')
            : ({
                status: 'not_modified',
                etag: '"0123456789abcdef"',
                stale: false,
                fetchedAt: '2026-12-13T00:05:00.000Z',
              } as BundleResult)
        );
        await attempt3Settled[0];
        await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

        // Attempt 2's post-invalidation retry succeeds under the fresh generation and recovers.
        attempt2Retry.resolve(okBundle('"0011223344556677"', 'fresh-retry'));
        await vi.waitFor(async () => {
          await expect(secrets.get('FOO')).resolves.toBe('fresh-retry');
        });
      } finally {
        attempt2Refusal.resolve();
        attempt2Retry.resolve(okBundle('"0011223344556677"', 'fresh-retry'));
        attempt3Answer.resolve(okBundle('"fedcba9876543210"', 'stale-higher-id'));
        await Promise.allSettled(attempt3Settled);
      }
    }
  );

  it.each(['ok', 'not_modified'] as const)(
    'lets a newer-generation lower-id %s retry override an older higher-id eager suspension',
    async retryKind => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
      const attempt2Refusal = Promise.withResolvers<void>();
      const attempt2Rejected = Promise.withResolvers<void>();
      const attempt2Retry = Promise.withResolvers<BundleResult>();
      const attempt3Suspended = Promise.withResolvers<void>();
      const attempt3Answer = Promise.withResolvers<BundleResult>();
      let calls = 0;
      const transport: BundleTransport = async (_request, hooks) => {
        calls += 1;
        if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
        if (calls === 2) {
          await attempt2Refusal.promise;
          hooks?.onIdentityRejected?.();
          attempt2Rejected.resolve();
          return await attempt2Retry.promise;
        }
        hooks?.onSuspendBundle?.();
        attempt3Suspended.resolve();
        return await attempt3Answer.promise;
      };
      const secrets = createSecrets(transport);
      const attempt2Settled: Promise<unknown>[] = [];
      const attempt3Settled: Promise<unknown>[] = [];

      try {
        await expect(secrets.get('FOO')).resolves.toBe('one');
        // Start attempt 2 (id=2) under generation 0.
        vi.setSystemTime(Date.now() + 241_000);
        await expect(
          secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
        ).resolves.toBe('one');
        // Time out attempt 2, then start higher-id attempt 3 (id=3) under generation 0.
        vi.setSystemTime(Date.now() + 5_000);
        await expect(secrets.get('FOO')).resolves.toBe('one');
        vi.setSystemTime(Date.now() + 6_000);
        await expect(
          secrets.get('FOO', { waitUntil: p => void attempt3Settled.push(p) })
        ).resolves.toBe('one');
        await attempt3Suspended.promise;
        expect(calls).toBe(3);
        await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

        // Attempt 2's identity rejection advances generation 0 -> 1; its retry beats the older
        // (0, 3) suspension watermark even though attempt 2 has the lower id.
        attempt2Refusal.resolve();
        await attempt2Rejected.promise;
        attempt2Retry.resolve(
          retryKind === 'ok'
            ? okBundle('"0011223344556677"', 'fresh-retry')
            : ({
                status: 'not_modified',
                etag: '"0123456789abcdef"',
                stale: false,
                fetchedAt: '2026-12-13T00:05:00.000Z',
              } as BundleResult)
        );
        await attempt2Settled[0];
        const restored = retryKind === 'ok' ? 'fresh-retry' : 'one';
        await expect(secrets.get('FOO')).resolves.toBe(restored);

        // Attempt 3's late generation-0 success must not replace the restored bundle.
        attempt3Answer.resolve(okBundle('"fedcba9876543210"', 'stale-higher-id'));
        await attempt3Settled[0];
        await expect(secrets.get('FOO')).resolves.toBe(restored);
        expect(calls).toBe(3);
      } finally {
        attempt2Refusal.resolve();
        attempt2Retry.resolve(okBundle('"0011223344556677"', 'fresh-retry'));
        attempt3Answer.resolve(okBundle('"fedcba9876543210"', 'stale-higher-id'));
        await Promise.allSettled([...attempt2Settled, ...attempt3Settled]);
      }
    }
  );

  it.each(['ok', 'not_modified'] as const)(
    'fences a higher-id overlapping %s answer when a hookless transport reports identity rejection',
    async overlapKind => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
      const attempt2Answer = Promise.withResolvers<BundleResult>();
      const attempt3Started = Promise.withResolvers<void>();
      const attempt3Answer = Promise.withResolvers<BundleResult>();
      let calls = 0;
      const transport: BundleTransport = async () => {
        calls += 1;
        if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
        if (calls === 2) return await attempt2Answer.promise;
        if (calls === 3) {
          attempt3Started.resolve();
          return await attempt3Answer.promise;
        }
        return okBundle('"0011223344556677"', 'fresh');
      };
      const secrets = createSecrets(transport);
      const attempt3Settled: Promise<unknown>[] = [];

      try {
        await expect(secrets.get('FOO')).resolves.toBe('one');
        // Attempt 2 (id=2) starts under generation 0 and hangs.
        vi.setSystemTime(Date.now() + 241_000);
        await expect(secrets.get('FOO')).resolves.toBe('one');
        // Time out attempt 2, then start overlapping attempt 3 (id=3) under the same generation.
        vi.setSystemTime(Date.now() + 5_000);
        await expect(secrets.get('FOO')).resolves.toBe('one');
        vi.setSystemTime(Date.now() + 6_000);
        await expect(
          secrets.get('FOO', { waitUntil: promise => void attempt3Settled.push(promise) })
        ).resolves.toBe('one');
        await attempt3Started.promise;
        expect(calls).toBe(3);

        // A hookless transport returns a bare identity_rejected result: no hooks callback fires.
        attempt2Answer.resolve({ status: 'denied', reason: 'identity_rejected' });
        await vi.waitFor(async () => {
          await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'denied' });
        });

        // Attempt 3 started before the rejection and answers without a generation; it must be dropped.
        attempt3Answer.resolve(
          overlapKind === 'ok'
            ? okBundle('"fedcba9876543210"', 'stale-higher-id')
            : ({
                status: 'not_modified',
                etag: '"0123456789abcdef"',
                stale: false,
                fetchedAt: '2026-12-13T00:05:00.000Z',
              } as BundleResult)
        );
        await attempt3Settled[0];
        await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'denied' });

        // After the bounded retry window, a new attempt under the incremented generation recovers.
        vi.setSystemTime(Date.now() + 6_000);
        await expect(secrets.get('FOO')).resolves.toBe('fresh');
        expect(calls).toBe(4);
      } finally {
        attempt2Answer.resolve({ status: 'denied', reason: 'identity_rejected' });
        attempt3Answer.resolve(okBundle('"fedcba9876543210"', 'stale-higher-id'));
        await Promise.allSettled(attempt3Settled);
      }
    }
  );

  it('keeps onIdentityRejected idempotent so repeated calls for one try do not fence a fresh-generation attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const secondHookCall = Promise.withResolvers<void>();
    const attempt2Done = Promise.withResolvers<BundleResult>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<BundleResult>();
    let calls = 0;

    const transport: BundleTransport = async (_request, hooks) => {
      calls += 1;
      if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
      if (calls === 2) {
        hooks?.onIdentityRejected?.();
        await secondHookCall.promise;
        // Repeated notification for the same rejected try must be idempotent.
        hooks?.onIdentityRejected?.();
        return await attempt2Done.promise;
      }
      attempt3Started.resolve();
      return await attempt3Answer.promise;
    };

    const secrets = createSecrets(transport, { notifyWaiters: true });
    const attempt2Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');

      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      // After the pending denial retry delay, attempt 3 starts under the fresh generation (g+1).
      vi.setSystemTime(Date.now() + 6_000);
      const attempt3Read = secrets.get('FOO');
      await attempt3Started.promise;

      // Attempt 2 fires onIdentityRejected a second time for its original try: must NOT bump to g+2.
      secondHookCall.resolve();
      await Promise.resolve();
      attempt3Answer.resolve(okBundle('"fedcba9876543210"', 'fresh-gen'));
      await expect(attempt3Read).resolves.toBe('fresh-gen');
      expect(calls).toBe(3);

      attempt2Done.resolve({ status: 'denied', reason: 'identity_rejected' });
      await attempt2Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('fresh-gen');
      expect(calls).toBe(3);
    } finally {
      secondHookCall.resolve();
      attempt2Done.resolve({ status: 'denied', reason: 'identity_rejected' });
      attempt3Answer.resolve(okBundle('"fedcba9876543210"', 'fresh-gen'));
      await Promise.allSettled(attempt2Settled);
    }
  });

  it('does not fence a concurrent fresh-generation attempt when the older retry answers a 503 pending denial', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const attempt2Rejected = Promise.withResolvers<void>();
    const attempt2Retry503 = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<BundleResult>();
    let calls = 0;

    const transport: BundleTransport = async (_request, hooks) => {
      calls += 1;
      if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
      if (calls === 2) {
        hooks?.getIdentityGeneration?.();
        hooks?.onIdentityRejected?.();
        attempt2Rejected.resolve();
        await attempt2Retry503.promise;
        throw new PendingIdentityDenialError(30);
      }
      attempt3Started.resolve();
      return await attempt3Answer.promise;
    };

    const secrets = createSecrets(transport);
    const attempt2Settled: Promise<unknown>[] = [];
    let attempt3Read: Promise<unknown> | undefined;

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      await attempt2Rejected.promise;
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      // The pending-denial retry window ends while attempt 2's post-invalidation retry is
      // still in flight: attempt 3 starts under the fresh identity generation.
      vi.setSystemTime(Date.now() + 6_000);
      attempt3Read = secrets.get('FOO');
      await attempt3Started.promise;
      expect(calls).toBe(3);

      // Attempt 2's retry answers 503: it is attributed to the rejected generation, so it
      // does not advance identityGeneration again or fence out attempt 3.
      attempt2Retry503.resolve();
      await attempt2Settled[0];

      attempt3Answer.resolve(okBundle('"0011223344556677"', 'fresh-gen'));
      await expect(attempt3Read).resolves.toBe('fresh-gen');
      await expect(secrets.get('FOO')).resolves.toBe('fresh-gen');
      expect(calls).toBe(3);
    } finally {
      attempt2Retry503.resolve();
      attempt3Answer.resolve(okBundle('"0011223344556677"', 'fresh-gen'));
      await Promise.allSettled([...(attempt3Read ? [attempt3Read] : []), ...attempt2Settled]);
    }
  });

  it('drops an older retry 503 pending denial after a fresh-generation attempt restored the cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const attempt2Rejected = Promise.withResolvers<void>();
    const attempt2Retry503 = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<BundleResult>();
    let calls = 0;

    const transport: BundleTransport = async (_request, hooks) => {
      calls += 1;
      if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
      if (calls === 2) {
        hooks?.getIdentityGeneration?.();
        hooks?.onIdentityRejected?.();
        attempt2Rejected.resolve();
        await attempt2Retry503.promise;
        throw new PendingIdentityDenialError(30);
      }
      attempt3Started.resolve();
      return await attempt3Answer.promise;
    };

    const secrets = createSecrets(transport);
    const attempt2Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      await attempt2Rejected.promise;
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      vi.setSystemTime(Date.now() + 6_000);
      const attempt3Read = secrets.get('FOO');
      await attempt3Started.promise;
      attempt3Answer.resolve(okBundle('"0011223344556677"', 'fresh-gen'));
      await expect(attempt3Read).resolves.toBe('fresh-gen');

      // Attempt 2's late 503 must not overwrite the healthy bundle attempt 3 restored.
      attempt2Retry503.resolve();
      await attempt2Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('fresh-gen');
      expect(calls).toBe(3);
    } finally {
      attempt2Retry503.resolve();
      attempt3Answer.resolve(okBundle('"0011223344556677"', 'fresh-gen'));
      await Promise.allSettled(attempt2Settled);
    }
  });

  it('does not promote an untagged ok answer when a stale attempt calls onIdentityRejected', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const attempt2Refusal = Promise.withResolvers<void>();
    const attempt2Rejected = Promise.withResolvers<void>();
    const attempt2Retry = Promise.withResolvers<BundleResult>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Reject = Promise.withResolvers<void>();
    let calls = 0;

    const transport: BundleTransport = async (_request, hooks) => {
      calls += 1;
      if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
      if (calls === 2) {
        await attempt2Refusal.promise;
        hooks?.onIdentityRejected?.();
        attempt2Rejected.resolve();
        return await attempt2Retry.promise;
      }
      attempt3Started.resolve();
      await attempt3Reject.promise;
      // Stale generation (0 < 1): calling onIdentityRejected must NOT promote this untagged ok.
      hooks?.onIdentityRejected?.();
      return okBundle('"fedcba9876543210"', 'stale-promoted');
    };

    const secrets = createSecrets(transport);
    const attempt3Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 5_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 6_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt3Settled.push(p) })
      ).resolves.toBe('one');
      await attempt3Started.promise;

      attempt2Refusal.resolve();
      await attempt2Rejected.promise;
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      attempt3Reject.resolve();
      await attempt3Settled[0];
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      attempt2Retry.resolve(okBundle('"0011223344556677"', 'fresh-retry'));
      await vi.waitFor(async () => {
        await expect(secrets.get('FOO')).resolves.toBe('fresh-retry');
      });
    } finally {
      attempt2Refusal.resolve();
      attempt2Retry.resolve(okBundle('"0011223344556677"', 'fresh-retry'));
      attempt3Reject.resolve();
      await Promise.allSettled(attempt3Settled);
    }
  });

  it('clears the cold-phase running fetch slot when a stale-generation bundle is dropped', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const attempt1Refusal = Promise.withResolvers<void>();
    const attempt1Rejected = Promise.withResolvers<void>();
    const attempt1Retry = Promise.withResolvers<BundleResult>();
    const attempt2Started = Promise.withResolvers<void>();
    const attempt2Answer = Promise.withResolvers<BundleResult>();
    let calls = 0;

    const transport = vi.fn<BundleTransport>(async (_request, hooks) => {
      calls += 1;
      if (calls === 1) {
        await attempt1Refusal.promise;
        hooks?.onIdentityRejected?.();
        attempt1Rejected.resolve();
        return await attempt1Retry.promise;
      }
      if (calls === 2) {
        attempt2Started.resolve();
        return await attempt2Answer.promise;
      }
      return okBundle('"0011223344556677"', 'fresh-cold');
    });

    const secrets = createSecrets(transport, { notifyWaiters: true });
    const coldRead = secrets.get('FOO');
    // Attempt 1 times out at 5 s and backs off (<= 5 s) so attempt 2 starts in cold phase.
    await vi.advanceTimersByTimeAsync(10_500);
    await attempt2Started.promise;
    expect(calls).toBe(2);

    // Attempt 1 advances identityGeneration (0 -> 1); attempt 2 returns a stale gen-0 bundle.
    attempt1Refusal.resolve();
    await attempt1Rejected.promise;
    attempt2Answer.resolve(okBundle('"fedcba9876543210"', 'stale-cold'));

    // Cold fetch slot resets to idle immediately, so coldRead starts attempt 3 without stalling 5 s.
    await vi.advanceTimersByTimeAsync(0);
    await expect(coldRead).resolves.toBe('fresh-cold');
    expect(Date.now()).toBe(Date.parse('2026-12-13T00:00:00Z') + 10_500);
    expect(calls).toBe(3);

    attempt1Retry.resolve(okBundle('"0123456789abcdef"', 'late-retry'));
    await vi.advanceTimersByTimeAsync(0);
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

  it('blocks a higher-id overlapping HTTP request started with the rejected identity from unsuspending the cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const dropped = Promise.withResolvers<boolean>();
    const invalidate = vi.fn((_token: string) => dropped.promise);
    let token = 'old-identity';
    const getIdentityToken = Object.assign(() => token, { invalidate });

    const attempt2Refusal = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const seenAuthHeaders: (string | null)[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      fetchCalls += 1;
      seenAuthHeaders.push(new Headers(init?.headers).get('Authorization'));
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        await attempt2Refusal.promise;
        return new Response(null, { status: 401 });
      }
      if (fetchCalls === 3) {
        attempt3Started.resolve();
        await attempt3Answer.promise;
        return Response.json(okBundle('"fedcba9876543210"', 'stale-from-old-identity'));
      }
      return Response.json(okBundle('"0011223344556677"', 'fresh-after-retry'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });
    const attempt3Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      // Start attempt 2 with old-identity.
      vi.setSystemTime(Date.now() + 241_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      // Let attempt 2 time out and back off so attempt 3 (higher id) also starts with old-identity.
      vi.setSystemTime(Date.now() + 5_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 6_000);
      await expect(
        secrets.get('FOO', { waitUntil: promise => void attempt3Settled.push(promise) })
      ).resolves.toBe('one');
      await attempt3Started.promise;
      expect(fetchCalls).toBe(3);
      expect(attempt3Settled).toHaveLength(1);

      // Attempt 2 gets 401 -> suspends cache and invalidates old-identity.
      attempt2Refusal.resolve();
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith('old-identity'));
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      // Attempt 3 (started before rejection with old-identity) lands 200 ok: must be fenced out.
      attempt3Answer.resolve();
      await attempt3Settled[0];
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      // Invalidation completes and attempt 2's retry runs with fresh-identity: service recovers.
      token = 'fresh-identity';
      dropped.resolve(true);
      await vi.waitFor(async () => {
        await expect(secrets.get('FOO')).resolves.toBe('fresh-after-retry');
      });
      expect(seenAuthHeaders).toEqual([
        'Bearer old-identity',
        'Bearer old-identity',
        'Bearer old-identity',
        'Bearer fresh-identity',
      ]);
    } finally {
      attempt2Refusal.resolve();
      attempt3Answer.resolve();
      dropped.resolve(false);
      await Promise.allSettled(attempt3Settled);
    }
  });

  it('lets a lower-id HTTP retry under a fresh identity generation restore the cache over a higher-id eager 403 suspension', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    let token = 'old-identity';
    const invalidate = vi.fn(async (_rejected: string) => {
      token = 'fresh-identity';
      return true;
    });
    const getIdentityToken = Object.assign(() => token, { invalidate });

    const attempt2Started = Promise.withResolvers<void>();
    const attempt2Refusal = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Pulled = vi.fn();
    const attempt3Controller = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const attempt3Body = new ReadableStream(
      {
        start(controller) {
          attempt3Controller.resolve(controller);
        },
        pull: attempt3Pulled,
      },
      { highWaterMark: 0 }
    );
    const seenAuthHeaders: (string | null)[] = [];
    let fetchCalls = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      fetchCalls += 1;
      seenAuthHeaders.push(new Headers(init?.headers).get('Authorization'));
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        attempt2Started.resolve();
        await attempt2Refusal.promise;
        return new Response(null, { status: 401 });
      }
      if (fetchCalls === 3) {
        attempt3Started.resolve();
        return new Response(attempt3Body, { status: 403 });
      }
      return Response.json(okBundle('"0011223344556677"', 'fresh-after-401'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });
    const attempt2Settled: Promise<unknown>[] = [];
    const attempt3Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      // Start attempt 2 (id=2) under generation 0.
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      await attempt2Started.promise;
      // Time out attempt 2, then start higher-id attempt 3 (id=3) under generation 0.
      vi.setSystemTime(Date.now() + 5_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 6_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt3Settled.push(p) })
      ).resolves.toBe('one');
      await attempt3Started.promise;
      await vi.waitFor(() => expect(attempt3Pulled).toHaveBeenCalledOnce());
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      // Attempt 2's 401 invalidates the old identity and its retry succeeds under generation 1.
      attempt2Refusal.resolve();
      await attempt2Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('fresh-after-401');

      // Attempt 3's streaming 403 ends as a generation-0 contract denial: the restored bundle stays.
      const stream = await attempt3Controller.promise;
      stream.enqueue(
        new TextEncoder().encode(JSON.stringify({ status: 'denied', reason: 'unknown_workload' }))
      );
      stream.close();
      await attempt3Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('fresh-after-401');
      expect(fetchCalls).toBe(4);
      expect(seenAuthHeaders).toEqual([
        'Bearer old-identity',
        'Bearer old-identity',
        'Bearer old-identity',
        'Bearer fresh-identity',
      ]);
    } finally {
      attempt2Refusal.resolve();
      try {
        (await attempt3Controller.promise).error(new Error('test finished'));
      } catch {
        // Stream already closed on the happy path.
      }
      await Promise.allSettled([...attempt2Settled, ...attempt3Settled]);
    }
  });

  it('does not bump identityGeneration on a contract 403 policy denial so a newer attempt can still land', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const attempt2Forbidden = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<void>();
    let fetchCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        await attempt2Forbidden.promise;
        return Response.json({ status: 'denied', reason: 'unknown_workload' }, { status: 403 });
      }
      attempt3Started.resolve();
      await attempt3Answer.promise;
      return Response.json(okBundle('"fedcba9876543210"', 'newer-healthy'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken: () => 'identity-token',
      fetch: fetchFn,
    });
    const attempt2Settled: Promise<unknown>[] = [];
    const attempt3Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 5_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 6_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt3Settled.push(p) })
      ).resolves.toBe('one');
      await attempt3Started.promise;

      // Attempt 2 returns a contract 403 policy denial (unknown_workload): must NOT bump
      // identityGeneration, so newer attempt 3 still replaces it.
      attempt2Forbidden.resolve();
      await attempt2Settled[0];
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'denied' });

      attempt3Answer.resolve();
      await attempt3Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('newer-healthy');
    } finally {
      attempt2Forbidden.resolve();
      attempt3Answer.resolve();
      await Promise.allSettled([...attempt2Settled, ...attempt3Settled]);
    }
  });

  it('fences a concurrent HTTP call started during an async invalidate() window that still receives the rejected token', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const dropped = Promise.withResolvers<boolean>();
    const invalidate = vi.fn((_token: string) => dropped.promise);
    let token = 'old-identity';
    let tokenReads = 0;
    const getIdentityToken = Object.assign(
      () => {
        tokenReads += 1;
        return token;
      },
      { invalidate }
    );

    const attempt2Refusal = Promise.withResolvers<void>();
    let fetchCalls = 0;
    const seenAuthHeaders: (string | null)[] = [];

    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      fetchCalls += 1;
      const auth = new Headers(init?.headers).get('Authorization');
      seenAuthHeaders.push(auth);
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        await attempt2Refusal.promise;
        return new Response(null, { status: 401 });
      }
      if (auth === 'Bearer old-identity') {
        return Response.json(okBundle('"fedcba9876543210"', 'stale-during-invalidate'));
      }
      return Response.json(okBundle('"0011223344556677"', 'fresh-after-invalidate'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');

      // Attempt 2 hears 401 and begins async invalidate('old-identity') which has NOT settled yet.
      attempt2Refusal.resolve();
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith('old-identity'));
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      // Pending denial retry window expires while invalidate() is STILL pending: a new call
      // starts and still receives 'old-identity' from the source. It must wait for invalidation
      // rather than sending 'old-identity' and restoring the cache with a rejected token.
      vi.setSystemTime(Date.now() + 6_000);
      const readsBefore = tokenReads;
      const duringInvalidateRead = secrets.get('FOO');
      await vi.waitFor(() => expect(tokenReads).toBeGreaterThan(readsBefore));
      await Promise.resolve();
      expect(fetchCalls).toBe(2);

      // Finish invalidation with a fresh token -> restores the cache with 'fresh-after-invalidate'.
      token = 'fresh-identity';
      dropped.resolve(true);
      await expect(duringInvalidateRead).resolves.toBe('fresh-after-invalidate');
      expect(seenAuthHeaders.slice(2).every(h => h === 'Bearer fresh-identity')).toBe(true);
    } finally {
      attempt2Refusal.resolve();
      dropped.resolve(false);
    }
  });

  it('fences an older overlapping ok answer while an eager HTTP 403 suspension is streaming', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const dropped = Promise.withResolvers<boolean>();
    const invalidate = vi.fn((_token: string) => dropped.promise);
    let token = 'old-identity';
    const getIdentityToken = Object.assign(() => token, { invalidate });

    const attempt2Answer = Promise.withResolvers<void>();
    const attempt3Pulled = vi.fn();
    const attempt3Controller = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
    const attempt3Body = new ReadableStream(
      { start: attempt3Controller.resolve, pull: attempt3Pulled },
      { highWaterMark: 0 }
    );
    let fetchCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        await attempt2Answer.promise;
        return Response.json(okBundle('"fedcba9876543210"', 'older-attempt-2'));
      }
      if (fetchCalls === 3) return new Response(attempt3Body, { status: 403 });
      return Response.json(okBundle('"0011223344556677"', 'fresh-after-403'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });
    const attempt2Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 5_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 6_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      await vi.waitFor(() => expect(attempt3Pulled).toHaveBeenCalledOnce());
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      // Older attempt 2 resolves 200 ok while attempt 3's eager 403 body is still streaming:
      // must NOT undo the eager suspension!
      attempt2Answer.resolve();
      await attempt2Settled[0];
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      const stream = await attempt3Controller.promise;
      stream.enqueue(new TextEncoder().encode('<html>forbidden</html>'));
      stream.close();
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith('old-identity'));
      token = 'fresh-identity';
      dropped.resolve(true);
      await vi.waitFor(async () => {
        await expect(secrets.get('FOO')).resolves.toBe('fresh-after-403');
      });
    } finally {
      attempt2Answer.resolve();
      dropped.resolve(false);
      await Promise.allSettled(attempt2Settled);
      try {
        (await attempt3Controller.promise).error(new Error('test finished'));
      } catch {
        // Stream already closed on the happy path.
      }
    }
  });

  it('preserves this receiver on identity.invalidate and fences an in-flight POST whose token is rejected concurrently', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const dropped = Promise.withResolvers<boolean>();
    let token = 'old-identity';
    let observedThisTag: string | undefined;
    const identitySource = Object.assign(() => token, {
      tag: 'bound-source',
      invalidate(this: { tag?: string }, _rejected: string) {
        observedThisTag = this?.tag;
        return dropped.promise;
      },
    });

    const attempt2Refusal = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<void>();
    let fetchCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        await attempt2Refusal.promise;
        return new Response(null, { status: 401 });
      }
      if (fetchCalls === 3) {
        attempt3Started.resolve();
        await attempt3Answer.promise;
        return Response.json(okBundle('"fedcba9876543210"', 'stale-in-flight'));
      }
      return Response.json(okBundle('"0011223344556677"', 'fresh-retry'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken: identitySource,
      fetch: fetchFn,
    });
    const attempt3Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 5_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 6_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt3Settled.push(p) })
      ).resolves.toBe('one');
      await attempt3Started.promise;

      attempt2Refusal.resolve();
      await vi.waitFor(() => expect(observedThisTag).toBe('bound-source'));

      attempt3Answer.resolve();
      await attempt3Settled[0];
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      token = 'fresh-identity';
      dropped.resolve(true);
      await vi.waitFor(async () => {
        await expect(secrets.get('FOO')).resolves.toBe('fresh-retry');
      });
    } finally {
      attempt2Refusal.resolve();
      attempt3Answer.resolve();
      dropped.resolve(false);
      await Promise.allSettled(attempt3Settled);
    }
  });

  it('disputes a not_modified bundle when an older attempt below the suspended watermark lands a rotated ETag', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const attempt2Answer = Promise.withResolvers<BundleResult>();
    const attempt3Suspend = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<BundleResult>();
    let calls = 0;

    const transport: BundleTransport = async (_request, hooks) => {
      calls += 1;
      if (calls === 1) return okBundle('"0123456789abcdef"', 'one');
      if (calls === 2) return await attempt2Answer.promise;
      if (calls === 3) {
        hooks?.onSuspendBundle?.();
        attempt3Suspend.resolve();
        return await attempt3Answer.promise;
      }
      return okBundle('"fedcba9876543210"', 'rotated');
    };

    const secrets = createSecrets(transport);
    const attempt2Settled: Promise<unknown>[] = [];
    const attempt3Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      // Start attempt 2 (id=2), time out + back off so attempt 3 (id=3) starts.
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 5_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 6_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt3Settled.push(p) })
      ).resolves.toBe('one');
      await attempt3Suspend.promise;

      // Attempt 3 confirms the pre-rotation ETag via not_modified (sets suspendedAttemptId=3).
      attempt3Answer.resolve({
        status: 'not_modified',
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-12-13T00:00:00.000Z',
      });
      await attempt3Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('one');
      expect(calls).toBe(3);

      // Older attempt 2 (id=2 < suspendedAttemptId=3) lands a rotated ETag: must dispute the held
      // not_modified copy so the very next read revalidates instead of serving it fresh.
      attempt2Answer.resolve(okBundle('"fedcba9876543210"', 'rotated'));
      await attempt2Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('rotated');
      expect(calls).toBe(4);
    } finally {
      attempt2Answer.resolve(okBundle('"fedcba9876543210"', 'rotated'));
      attempt3Answer.resolve({
        status: 'not_modified',
        etag: '"0123456789abcdef"',
        stale: false,
        fetchedAt: '2026-12-13T00:00:00.000Z',
      });
      await Promise.allSettled([...attempt2Settled, ...attempt3Settled]);
    }
  });

  it('does not fence a concurrent fresh-generation HTTP attempt when an older retry answers 503', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    let token = 'old-identity';
    const invalidate = vi.fn(async (_rejected: string) => {
      token = 'fresh-identity';
      return true;
    });
    const getIdentityToken = Object.assign(() => token, { invalidate });

    const attempt2Started = Promise.withResolvers<void>();
    const attempt2FirstAnswer = Promise.withResolvers<void>();
    const attempt2RetryStarted = Promise.withResolvers<void>();
    const attempt2Retry503 = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<void>();
    let fetchCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        attempt2Started.resolve();
        await attempt2FirstAnswer.promise;
        return Response.json({ status: 'denied', reason: 'identity_rejected' }, { status: 401 });
      }
      if (fetchCalls === 3) {
        attempt2RetryStarted.resolve();
        await attempt2Retry503.promise;
        return Response.json(
          { status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 },
          { status: 503 }
        );
      }
      attempt3Started.resolve();
      await attempt3Answer.promise;
      return Response.json(okBundle('"0011223344556677"', 'fresh-gen'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });
    const attempt2Settled: Promise<unknown>[] = [];
    const attempt3Settled: Promise<unknown>[] = [];
    let attempt3Observed: Promise<unknown> | undefined;

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      await attempt2Started.promise;
      attempt2FirstAnswer.resolve();
      await attempt2RetryStarted.promise;
      expect(invalidate).toHaveBeenCalledWith('old-identity');
      expect(fetchCalls).toBe(3);

      vi.setSystemTime(Date.now() + 6_000);
      const attempt3Read = secrets.get('FOO', {
        waitUntil: p => void attempt3Settled.push(p),
      });
      attempt3Observed = attempt3Read.catch((error: unknown) => error);
      await attempt3Started.promise;
      expect(fetchCalls).toBe(4);

      // The older retry's valid 503 becomes a pending denial attributed to the rejected
      // generation, so it does not advance identityGeneration again or fence out attempt 3.
      attempt2Retry503.resolve();
      await attempt2Settled[0];
      await expect(attempt3Observed).resolves.toMatchObject({ reason: 'unavailable' });
      expect(attempt3Settled).toHaveLength(1);

      attempt3Answer.resolve();
      await attempt3Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('fresh-gen');
      expect(fetchFn).toHaveBeenCalledTimes(4);
    } finally {
      attempt2FirstAnswer.resolve();
      attempt2Retry503.resolve();
      attempt3Answer.resolve();
      await Promise.allSettled([
        ...(attempt3Observed ? [attempt3Observed] : []),
        ...attempt2Settled,
        ...attempt3Settled,
      ]);
    }
  });

  it('drops an older HTTP retry 503 pending denial after a fresh-generation attempt restored the cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    let token = 'old-identity';
    const invalidate = vi.fn(async (_rejected: string) => {
      token = 'fresh-identity';
      return true;
    });
    const getIdentityToken = Object.assign(() => token, { invalidate });

    const attempt2Started = Promise.withResolvers<void>();
    const attempt2FirstAnswer = Promise.withResolvers<void>();
    const attempt2RetryStarted = Promise.withResolvers<void>();
    const attempt2Retry503 = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<void>();
    let fetchCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        attempt2Started.resolve();
        await attempt2FirstAnswer.promise;
        return Response.json({ status: 'denied', reason: 'identity_rejected' }, { status: 401 });
      }
      if (fetchCalls === 3) {
        attempt2RetryStarted.resolve();
        await attempt2Retry503.promise;
        return Response.json(
          { status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 },
          { status: 503 }
        );
      }
      attempt3Started.resolve();
      await attempt3Answer.promise;
      return Response.json(okBundle('"0011223344556677"', 'fresh-gen'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });
    const attempt2Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      await attempt2Started.promise;
      attempt2FirstAnswer.resolve();
      await attempt2RetryStarted.promise;

      vi.setSystemTime(Date.now() + 6_000);
      const attempt3Read = secrets.get('FOO');
      await attempt3Started.promise;
      attempt3Answer.resolve();
      await expect(attempt3Read).resolves.toBe('fresh-gen');

      // Attempt 2's late 503 must not overwrite the healthy bundle attempt 3 restored.
      attempt2Retry503.resolve();
      await attempt2Settled[0];
      await expect(secrets.get('FOO')).resolves.toBe('fresh-gen');
      expect(fetchFn).toHaveBeenCalledTimes(4);
    } finally {
      attempt2FirstAnswer.resolve();
      attempt2Retry503.resolve();
      attempt3Answer.resolve();
      await Promise.allSettled(attempt2Settled);
    }
  });

  it('clamps a generation-1 HTTP retry answer to the generation of a token concurrently rejected by an older attempt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-13T00:00:00Z'));
    const droppedOld = Promise.withResolvers<boolean>();
    const invalidate = vi.fn((rejected: string) =>
      rejected === 'identity-b' ? Promise.resolve(true) : droppedOld.promise
    );
    let token = 'identity-a';
    const getIdentityToken = Object.assign(() => token, { invalidate });

    const attempt2Started = Promise.withResolvers<void>();
    const attempt2Refusal = Promise.withResolvers<void>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Refusal = Promise.withResolvers<void>();
    const attempt3RetryStarted = Promise.withResolvers<void>();
    const attempt3RetryAnswer = Promise.withResolvers<void>();
    const seenAuthHeaders: (string | null)[] = [];
    let fetchCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async (_input, init) => {
      fetchCalls += 1;
      seenAuthHeaders.push(new Headers(init?.headers).get('Authorization'));
      if (fetchCalls === 1) return Response.json(okBundle('"0123456789abcdef"', 'one'));
      if (fetchCalls === 2) {
        attempt2Started.resolve();
        await attempt2Refusal.promise;
        return new Response(null, { status: 401 });
      }
      if (fetchCalls === 3) {
        attempt3Started.resolve();
        await attempt3Refusal.promise;
        return new Response(null, { status: 401 });
      }
      if (fetchCalls === 4) {
        attempt3RetryStarted.resolve();
        await attempt3RetryAnswer.promise;
        return Response.json(okBundle('"fedcba9876543210"', 'stale-from-identity-a'));
      }
      return Response.json(okBundle('"0011223344556677"', 'fresh-after-retry'));
    });

    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });
    const attempt2Settled: Promise<unknown>[] = [];
    const attempt3Settled: Promise<unknown>[] = [];

    try {
      await expect(secrets.get('FOO')).resolves.toBe('one');
      // Start attempt 2 under generation 0 with identity-a.
      vi.setSystemTime(Date.now() + 241_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt2Settled.push(p) })
      ).resolves.toBe('one');
      await attempt2Started.promise;
      // Time out attempt 2, then start higher-id attempt 3 under generation 0 with identity-b.
      vi.setSystemTime(Date.now() + 5_000);
      await expect(secrets.get('FOO')).resolves.toBe('one');
      token = 'identity-b';
      vi.setSystemTime(Date.now() + 6_000);
      await expect(
        secrets.get('FOO', { waitUntil: p => void attempt3Settled.push(p) })
      ).resolves.toBe('one');
      await attempt3Started.promise;

      // Attempt 3 rejects identity-b (advancing generation 0 -> 1), then retries with
      // identity-a at tryGeneration 1 while older attempt 2 still holds identity-a in flight.
      token = 'identity-a';
      attempt3Refusal.resolve();
      await attempt3RetryStarted.promise;
      expect(fetchCalls).toBe(4);

      // Older attempt 2 rejects identity-a at generation 0 while attempt 3's retry is in flight.
      attempt2Refusal.resolve();
      await vi.waitFor(() => expect(invalidate).toHaveBeenCalledWith('identity-a'));

      // Attempt 3's 200 OK was acquired under generation 1, but identity-a was concurrently
      // rejected at generation 0: its answer must be clamped to generation 0 and dropped.
      attempt3RetryAnswer.resolve();
      await attempt3Settled[0];
      await expect(secrets.get('FOO')).rejects.toMatchObject({ reason: 'unavailable' });

      // Once identity-a's invalidation completes, a retry with a fresh token under the current
      // generation restores the cache.
      token = 'fresh-identity';
      droppedOld.resolve(true);
      await vi.waitFor(async () => {
        await expect(secrets.get('FOO')).resolves.toBe('fresh-after-retry');
      });
      await attempt2Settled[0];
      expect(seenAuthHeaders).toEqual([
        'Bearer identity-a',
        'Bearer identity-a',
        'Bearer identity-b',
        'Bearer identity-a',
        'Bearer fresh-identity',
      ]);
    } finally {
      attempt2Refusal.resolve();
      attempt3Refusal.resolve();
      attempt3RetryAnswer.resolve();
      droppedOld.resolve(false);
      await Promise.allSettled([...attempt2Settled, ...attempt3Settled]);
    }
  });
});
