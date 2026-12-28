import { StsTransportError, type BundleRequest, type BundleResult } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEEP_ALIVE_MS, POLL_START_MS, createSecrets, type SecretsOptions } from '../src/client';
import { SecretUnavailableError } from '../src/errors';

const ETAG_1 = '"0123456789abcdef"';
const ETAG_2 = '"fedcba9876543210"';
const ETAG_3 = '"0011223344556677"';
const SECRET = 'O11Y_CF_AE_API_TOKEN';

function ok(etag = ETAG_1, value = 'ae-token'): Extract<BundleResult, { status: 'ok' }> {
  return {
    status: 'ok',
    workload: 'o11y',
    environment: 'production',
    etag,
    stale: false,
    fetchedAt: '2026-11-25T00:00:00.000Z',
    secrets: { [SECRET]: { value, version: 3 } },
    missing: [],
  };
}

function notModified(
  etag: string,
  stale = false,
  fetchedAt = '2026-11-25T00:05:00.000Z'
): BundleResult {
  return { status: 'not_modified', etag, stale, fetchedAt };
}

function denied(
  reason: 'identity_rejected' | 'unknown_workload' = 'unknown_workload'
): BundleResult {
  return { status: 'denied', reason };
}

function unavailable(
  retryAfterSeconds = 30,
  reason: 'manager_unreachable_no_copy' | 'internal' = 'manager_unreachable_no_copy'
): BundleResult {
  return { status: 'unavailable', reason, retryAfterSeconds };
}

type Transport = (request: BundleRequest) => Promise<BundleResult>;

function hung(): Promise<BundleResult> {
  return new Promise<BundleResult>(() => {});
}

function context() {
  const scheduled: Promise<unknown>[] = [];
  return {
    scheduled,
    waitUntil(promise: Promise<unknown>) {
      scheduled.push(promise);
    },
  };
}

function track<T>(promise: Promise<T>) {
  const state: { settled: boolean } = { settled: false };
  const settledPromise = promise.then(
    value => {
      state.settled = true;
      return value;
    },
    (error: unknown) => {
      state.settled = true;
      throw error;
    }
  );
  settledPromise.catch(() => {});
  return { state, promise: settledPromise };
}

async function advance(seconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
}

/** Lets a cold read run through its first-load window and returns what it rejected with. */
async function failureWithin(read: Promise<unknown>, seconds: number): Promise<unknown> {
  const tracked = track(read);
  await advance(seconds);
  expect(tracked.state.settled).toBe(true);
  return tracked.promise.catch((err: unknown) => err);
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('createSecrets', () => {
  it('shares one bundle fetch between concurrent readers', async () => {
    const transport = vi.fn<Transport>(async () => ok());
    const secrets = createSecrets(transport);

    const reads = Promise.all([secrets.get(SECRET), secrets.get(SECRET), secrets.getMany([])]);
    // The two readers that did not start the fetch see its answer on their next poll.
    await advance(1);
    const [value, again, snapshot] = await reads;

    expect(value).toBe('ae-token');
    expect(again).toBe('ae-token');
    expect(snapshot.etag).toBe(ETAG_1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][0]).toEqual({});
  });

  it('serves from memory for the first 240 seconds', async () => {
    const transport = vi.fn<Transport>(async () => ok());
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(239);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('revalidates in the background after 240 seconds with ifNoneMatch', async () => {
    const pending = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockReturnValueOnce(pending.promise);
    const secrets = createSecrets(transport);
    const ctx = context();

    await secrets.get(SECRET);
    await advance(241);

    expect(await secrets.get(SECRET, ctx)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1][0]).toEqual({ ifNoneMatch: ETAG_1 });
    expect(ctx.scheduled).toHaveLength(1);

    pending.resolve(ok(ETAG_2, 'rotated-token'));
    await ctx.scheduled[0];

    expect(await secrets.get(SECRET)).toBe('rotated-token');
    expect((await secrets.getMany([])).etag).toBe(ETAG_2);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('hands waitUntil only the revalidation that the same read started', async () => {
    const pending = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockReturnValueOnce(pending.promise);
    const secrets = createSecrets(transport);
    const first = context();
    const second = context();

    await secrets.get(SECRET);
    await advance(241);

    expect(await secrets.get(SECRET, first)).toBe('ae-token');
    expect(await secrets.get(SECRET, second)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(first.scheduled).toHaveLength(1);
    // The second read may belong to another request, which must not hold the first one's call.
    expect(second.scheduled).toHaveLength(0);
  });

  it('waits for revalidation once the 300 second cache expires', async () => {
    const pending = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockReturnValueOnce(pending.promise);
    const secrets = createSecrets(transport);
    const ctx = context();

    await secrets.get(SECRET);
    await advance(301);

    const read = track(secrets.get(SECRET, ctx));
    await advance(2);
    expect(read.state.settled).toBe(false);
    expect(ctx.scheduled).toHaveLength(0);

    pending.resolve(ok(ETAG_2, 'rotated-token'));
    expect(await read.promise).toBe('rotated-token');
  });

  it('serves the held bundle as stale when a revalidation hangs for 5 seconds', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockImplementation(hung);
    const secrets = createSecrets(transport);
    const ctx = context();

    await secrets.get(SECRET);
    await advance(301);

    const read = track(secrets.get(SECRET, ctx));
    await advance(4.9);
    expect(read.state.settled).toBe(false);

    await advance(0.1);
    expect(read.state.settled).toBe(true);
    expect(await read.promise).toBe('ae-token');
    expect((await secrets.getMany([])).stale).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);

    await advance(4.9);
    expect(await secrets.get(SECRET, ctx)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(2);

    await advance(0.1);
    expect(await secrets.get(SECRET, ctx)).toBe('ae-token');
    expect(await secrets.get(SECRET, ctx)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(3);
    expect(transport.mock.calls[2][0]).toEqual({ ifNoneMatch: ETAG_1 });
  });

  it('keeps a reader with no bundle waiting for 25 seconds while STS hangs, then fails retryable', async () => {
    const transport = vi.fn<Transport>(hung);
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(24.9);
    expect(read.state.settled).toBe(false);

    await advance(0.1);
    const error = await read.promise.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    expect(transport).toHaveBeenCalledTimes(2);

    const late = track(secrets.get(SECRET));
    await advance(5);
    expect(await late.promise.catch((err: unknown) => err)).toMatchObject({ retryable: true });
    expect(transport).toHaveBeenCalledTimes(3);

    const fast = track(secrets.get(SECRET));
    await advance(0);
    expect(fast.state.settled).toBe(true);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('hands its unanswered attempts to waitUntil when a cold read gives up', async () => {
    const transport = vi.fn<Transport>(hung);
    const secrets = createSecrets(transport);
    const ctx = context();

    const error = await failureWithin(secrets.get(SECRET, ctx), 25);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    expect(transport).toHaveBeenCalledTimes(2);
    // The request ends with the read; without waitUntil its calls would be cancelled.
    expect(ctx.scheduled).toHaveLength(2);
  });

  it('keeps a never-answering call alive for at most the keep-alive bound', async () => {
    const transport = vi.fn<Transport>(hung);
    const secrets = createSecrets(transport);
    const ctx = context();

    await failureWithin(secrets.get(SECRET, ctx), 25);
    const kept = ctx.scheduled.map(track);
    expect(kept).toHaveLength(2);

    await advance(KEEP_ALIVE_MS / 1000 - 0.1);
    expect(kept.map(k => k.state.settled)).toEqual([false, false]);
    await advance(0.1);
    expect(kept.map(k => k.state.settled)).toEqual([true, true]);
  });

  it('widens the gap between attempts while STS keeps failing', async () => {
    const calledAt: number[] = [];
    const transport = vi.fn<Transport>(async () => {
      calledAt.push(Date.now());
      if (calledAt.length === 1) return ok();
      throw new Error('STS down');
    });
    const secrets = createSecrets(transport);

    for (let second = 0; second < 1100; second++) {
      expect(await secrets.get(SECRET)).toBe('ae-token');
      await advance(1);
    }

    const gaps = calledAt.slice(1).map((at, index) => (at - calledAt[index]) / 1000);
    expect(gaps).toEqual([240, 5, 10, 20, 40, 80, 160, 240, 240]);
  });

  it('spreads retries by up to a quarter of the step', async () => {
    vi.mocked(Math.random).mockReturnValue(1);
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockRejectedValue(new Error('STS down'));
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(240);
    await secrets.get(SECRET);
    expect(transport).toHaveBeenCalledTimes(2);

    await advance(3.7);
    await secrets.get(SECRET);
    expect(transport).toHaveBeenCalledTimes(2);

    await advance(0.05);
    await secrets.get(SECRET);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('bounds the calls of a cold isolate while STS hangs for 10 minutes', async () => {
    const transport = vi.fn<Transport>(hung);
    const secrets = createSecrets(transport);

    const reads: { state: { settled: boolean } }[] = [];
    for (let second = 0; second < 600; second++) {
      reads.push(track(secrets.get(SECRET)));
      await advance(1);
    }

    expect(transport).toHaveBeenCalledTimes(8);
    expect(reads.slice(0, 595).every(read => read.state.settled)).toBe(true);
  });

  it('starts the backoff over after a success', async () => {
    const calledAt: number[] = [];
    const answers: (BundleResult | Error)[] = [
      ok(),
      new Error('STS down'),
      new Error('STS down'),
      ok(ETAG_2, 'recovered-token'),
    ];
    const transport = vi.fn<Transport>(async () => {
      calledAt.push(Date.now());
      const answer = answers.shift() ?? new Error('STS down');
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const secrets = createSecrets(transport);

    for (let second = 0; second <= 500; second++) {
      await secrets.get(SECRET);
      await advance(1);
    }

    const start = calledAt[0];
    expect(calledAt.map(at => (at - start) / 1000)).toEqual([0, 240, 245, 255, 495, 500]);
  });

  it('lets a first load that takes 10 seconds succeed', async () => {
    const slow = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockReturnValueOnce(slow.promise).mockImplementation(hung);
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(5);
    expect(read.state.settled).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);

    await advance(5);
    slow.resolve(ok(ETAG_1, 'slow-token'));
    expect(await read.promise).toBe('slow-token');
    expect(await secrets.get(SECRET)).toBe('slow-token');
  });

  it('keeps values when STS answers not_modified and takes its stale flag', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockResolvedValueOnce(notModified(ETAG_1, true));
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(301);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    const snapshot = await secrets.getMany([]);
    expect(snapshot.etag).toBe(ETAG_1);
    expect(snapshot.fetchedAt).toBe('2026-11-25T00:05:00.000Z');
    expect(snapshot.stale).toBe(true);
    expect(transport.mock.calls[1][0]).toEqual({ ifNoneMatch: ETAG_1 });
  });

  it('refuses a not_modified for an ETag it did not send', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockResolvedValueOnce(notModified(ETAG_2));
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(301);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect((await secrets.getMany([])).stale).toBe(true);
  });

  it('serves the last good bundle while STS is unavailable, then fails after 24 hours', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockResolvedValue(unavailable(30));
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(301);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect((await secrets.getMany([])).stale).toBe(true);

    await advance(24 * 60 * 60 - 301);
    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
  });

  it('keeps the held bundle when the identity provider is unavailable', async () => {
    const transport = vi.fn<Transport>();
    transport
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(unavailable(30, 'internal'))
      .mockResolvedValueOnce(ok(ETAG_2, 'recovered-token'));
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(301);
    expect(await secrets.get(SECRET)).toBe('ae-token');

    await advance(31);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(0);
    expect(await secrets.get(SECRET)).toBe('recovered-token');
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('retries a cold start that the identity provider made unavailable', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(unavailable(30, 'internal')).mockResolvedValueOnce(ok());
    const secrets = createSecrets(transport);

    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    // A binding answer has no HTTP status, so the cause names none.
    expect((error as SecretUnavailableError).cause).toMatchObject({
      name: 'StsTransportError',
      status: undefined,
      retryAfterSeconds: 30,
    });

    await advance(20);
    expect(await secrets.get(SECRET).catch((err: unknown) => err)).toBe(error);
    expect(transport).toHaveBeenCalledTimes(1);

    await advance(9);
    expect(await secrets.get(SECRET).catch((err: unknown) => err)).toBe(error);
    expect(transport).toHaveBeenCalledTimes(1);

    await advance(1);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('recovers a cold isolate at 11 seconds from a late 5 second hint instead of waiting out 30', async () => {
    // The broker answers a connection-loss failure at 6 s with `retryAfterSeconds: 5`. The
    // attempt already timed out at 5 s (retryAt 10 s from the first backoff), and the late
    // hint extends that to 6 + 5 = 11 s, inside the 25 s first-load window. A 30 s hint
    // would extend it to 36 s and fail this read at once instead.
    const first = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockReturnValueOnce(first.promise).mockResolvedValueOnce(ok());
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(6);
    first.resolve(unavailable(5, 'internal'));
    await advance(0);
    expect(read.state.settled).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);

    await advance(4.9);
    expect(read.state.settled).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);

    await advance(0.1);
    expect(await read.promise).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1][0]).toEqual({});
  });

  it('keeps doubling its backoff past a repeated 5 second hint during a cold outage', async () => {
    const first = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(unavailable(5, 'internal'))
      .mockResolvedValueOnce(ok());
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(6);
    first.resolve(unavailable(5, 'internal'));
    await advance(5);
    // Second attempt at 11 s fails at once: the doubled 10 s backoff, not the 5 s hint,
    // sets the next attempt, so a repeated outage cannot make the isolate hammer STS.
    expect(transport).toHaveBeenCalledTimes(2);
    expect(read.state.settled).toBe(false);

    await advance(9.9);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(read.state.settled).toBe(false);

    await advance(0.1);
    expect(await read.promise).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('honours retryAfterSeconds before calling STS again', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockResolvedValue(unavailable(30));
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(301);
    await secrets.get(SECRET);
    expect(transport).toHaveBeenCalledTimes(2);

    await advance(10);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(2);

    await advance(21);
    await secrets.get(SECRET);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('waits out a transport failure’s Retry-After before calling STS again', async () => {
    const transport = vi.fn<Transport>();
    transport
      .mockResolvedValueOnce(ok())
      .mockRejectedValueOnce(
        new StsTransportError('upstream_unavailable', 'STS answered 503 without a contract', {
          status: 503,
          retryAfterSeconds: 60,
        })
      )
      .mockResolvedValueOnce(ok(ETAG_2, 'recovered-token'));
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(241);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(0);
    expect(transport).toHaveBeenCalledTimes(2);

    // Past the 5 s backoff but inside the 60 s Retry-After: the held bundle serves, STS waits.
    await advance(30);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(2);

    await advance(31);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(0);
    expect(transport).toHaveBeenCalledTimes(3);
    expect(await secrets.get(SECRET)).toBe('recovered-token');
  });

  it('throws non-retryable when STS denies and stops serving held values', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockResolvedValue(denied());
    const secrets = createSecrets(transport);

    await secrets.get(SECRET);
    await advance(301);

    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'denied', retryable: false });

    await advance(3600);
    await expect(secrets.get(SECRET)).rejects.toThrow(/denied/);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('applies a denial newer than a late success that landed before it', async () => {
    const first = Promise.withResolvers<BundleResult>();
    const second = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const secrets = createSecrets(transport);
    const ctx = context();

    // The first attempt times out at 5 s; the second starts after the 5 s backoff.
    const read = track(secrets.get(SECRET, ctx));
    await advance(10.1);
    expect(transport).toHaveBeenCalledTimes(2);

    // The first attempt's late success serves the read while its second attempt is unanswered.
    first.resolve(ok());
    await advance(0.1);
    expect(await read.promise).toBe('ae-token');

    second.resolve(denied());
    await advance(0);
    await expect(secrets.get(SECRET)).rejects.toMatchObject({ reason: 'denied', retryable: false });
    // The read returned before its second attempt answered, so it kept that call alive.
    expect(ctx.scheduled).toHaveLength(1);
  });

  it('treats an identity rejection as non-retryable on a cold start', async () => {
    const transport = vi.fn<Transport>(async () => denied('identity_rejected'));
    const secrets = createSecrets(transport);

    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'denied', retryable: false });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('separates a missing secret from a name the policy does not grant', async () => {
    const transport = vi.fn<Transport>(async () => ({
      status: 'ok',
      workload: 'o11y',
      environment: 'production',
      etag: ETAG_1,
      stale: false,
      fetchedAt: '2026-11-25T00:00:00.000Z',
      secrets: {},
      missing: [SECRET],
    }));
    const secrets = createSecrets(transport);

    const missing = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(missing).toBeInstanceOf(SecretUnavailableError);
    expect(missing).toMatchObject({ reason: 'missing', retryable: false });

    const notGranted = await secrets.get('O11Y_SLACK_WEBHOOK_PAGE').catch((err: unknown) => err);
    expect(notGranted).toBeInstanceOf(SecretUnavailableError);
    expect(notGranted).toMatchObject({ reason: 'not_granted', retryable: false });
  });

  it('drops a late answer from an attempt that a newer success replaced', async () => {
    const late = Promise.withResolvers<BundleResult>();
    const lateConfirmation = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport
      .mockResolvedValueOnce(ok(ETAG_1, 'old-token'))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(ok(ETAG_2, 'new-token'))
      .mockReturnValueOnce(lateConfirmation.promise)
      .mockImplementation(hung);
    const secrets = createSecrets(transport);
    const ctx = context();

    await secrets.get(SECRET);
    await advance(241);
    expect(await secrets.get(SECRET, ctx)).toBe('old-token');

    await advance(69);
    expect(await secrets.get(SECRET, ctx)).toBe('old-token');
    await advance(0);
    expect(await secrets.get(SECRET)).toBe('new-token');
    expect(transport).toHaveBeenCalledTimes(3);

    late.resolve(ok(ETAG_3, 'late-token'));
    await ctx.scheduled[0];
    expect(await secrets.get(SECRET)).toBe('new-token');
    expect((await secrets.getMany([])).etag).toBe(ETAG_2);

    await advance(301);
    const read = track(secrets.get(SECRET, ctx));
    await advance(5);
    expect(await read.promise).toBe('new-token');
    expect(transport).toHaveBeenCalledTimes(4);
    // That timed-out attempt is still newer than the held bundle, so its denial applies.
    lateConfirmation.resolve(denied());
    await advance(0);
    await expect(secrets.get(SECRET)).rejects.toMatchObject({ reason: 'denied' });
  });

  it('drops a denial from an attempt older than the held bundle', async () => {
    const first = Promise.withResolvers<BundleResult>();
    const second = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(10.1);
    second.resolve(ok());
    await advance(0.1);
    expect(await read.promise).toBe('ae-token');

    first.resolve(denied());
    await advance(0);
    expect(await secrets.get(SECRET)).toBe('ae-token');
  });

  it('retries a rejected transport inside the first-load window, then fails retryable', async () => {
    const transport = vi.fn<Transport>(async () => {
      throw new Error('binding threw');
    });
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(14.9);
    expect(read.state.settled).toBe(false);
    await advance(0.1);
    const error = await read.promise.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('rejects a bundle a validating transport flags as malformed', async () => {
    const transport = vi.fn<Transport>(async () => {
      throw new StsTransportError('malformed_response', 'broken contract');
    });
    const secrets = createSecrets(transport);

    const error = await failureWithin(secrets.get(SECRET), 25);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ retryable: true });
  });

  it('does not let an older timed-out denial discard a newer success', async () => {
    const first = Promise.withResolvers<BundleResult>();
    const second = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(10.1);
    expect(transport).toHaveBeenCalledTimes(2);

    // The first attempt times out and answers denied after the second, newer attempt started;
    // that newer attempt's success is the answer the cache keeps.
    first.resolve(denied());
    second.resolve(ok(ETAG_2, 'new-token'));
    await advance(0.1);

    expect(await read.promise).toBe('new-token');
    expect((await secrets.getMany([])).etag).toBe(ETAG_2);
  });

  it('ages a stale not_modified confirmation from fetchedAt, not its receipt', async () => {
    const fetchedAt = new Date(Date.now() - (24 * 60 * 60 * 1000 - 5 * 60 * 1000)).toISOString();
    const transport = vi.fn<Transport>();
    transport
      .mockResolvedValueOnce({ ...ok(), stale: true, fetchedAt })
      .mockResolvedValueOnce(notModified(ETAG_1, true, fetchedAt))
      .mockResolvedValueOnce(unavailable(30));
    const secrets = createSecrets(transport);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(241);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(0);
    expect((await secrets.getMany([])).stale).toBe(true);

    // The confirmation reset receivedAt; fetchedAt is what keeps the 24 hour limit. The expired
    // bundle refreshes, and that refresh fails, so the stale copy still never serves.
    await advance(60);
    const error = await secrets.get(SECRET).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    expect(transport).toHaveBeenCalledTimes(3);
    expect(transport.mock.calls[2][0]).toEqual({ ifNoneMatch: ETAG_1 });
  });

  it('refreshes a stale bundle past the 24 hour limit instead of fast-pathing to its refusal', async () => {
    const fetchedAt = new Date(Date.now() - (24 * 60 * 60 * 1000 - 5 * 60 * 1000)).toISOString();
    const transport = vi.fn<Transport>();
    transport
      .mockResolvedValueOnce({ ...ok(), stale: true, fetchedAt })
      .mockResolvedValueOnce(notModified(ETAG_1, true, fetchedAt))
      .mockResolvedValueOnce(ok(ETAG_2, 'recovered-token'));
    const secrets = createSecrets(transport);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(241);
    // The 304 resets the receipt age, so the bundle would fast-path for another 4 minutes.
    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(60);
    // Past the 24 hour limit the read refreshes at once and takes the fresh bundle STS sends.
    expect(await secrets.get(SECRET)).toBe('recovered-token');
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('fails fast without refreshing per read while STS keeps serving an expired stale 304', async () => {
    const fetchedAt = new Date(Date.now() - (24 * 60 * 60 * 1000 - 5 * 60 * 1000)).toISOString();
    const transport = vi.fn<Transport>();
    transport
      .mockResolvedValueOnce({ ...ok(), stale: true, fetchedAt })
      .mockResolvedValueOnce(notModified(ETAG_1, true, fetchedAt))
      .mockResolvedValue(notModified(ETAG_1, true, fetchedAt));
    const secrets = createSecrets(transport);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(241);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(60);

    // Crossing the limit forces exactly one refresh; STS answers with the same expired copy.
    const first = await secrets.get(SECRET).catch((caught: unknown) => caught);
    expect(first).toBeInstanceOf(SecretUnavailableError);
    expect(transport).toHaveBeenCalledTimes(3);

    // That receipt is younger than the limit, so later reads fail fast without a refresh each.
    for (let read = 0; read < 3; read += 1) {
      const error = await secrets.get(SECRET).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SecretUnavailableError);
    }
    await advance(100);
    const later = await secrets.get(SECRET).catch((caught: unknown) => caught);
    expect(later).toBeInstanceOf(SecretUnavailableError);
    expect(transport).toHaveBeenCalledTimes(3);

    // The normal 240 s cadence still revalidates.
    await advance(140);
    await secrets.get(SECRET).catch(() => undefined);
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it('waits for the recovery attempt when a non-stale bundle crosses the 24 hour limit', async () => {
    const recovery = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok()).mockReturnValueOnce(recovery.promise);
    const secrets = createSecrets(transport);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(24 * 60 * 60);

    const read = track(secrets.get(SECRET));
    await advance(1);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(read.state.settled).toBe(false);

    recovery.resolve(ok(ETAG_2, 'recovered-token'));
    await advance(0.1);
    expect(await read.promise).toBe('recovered-token');
  });

  it('refuses a cold-start stale bundle older than the 24 hour limit', async () => {
    const fetchedAt = new Date(Date.now() - 24 * 60 * 60 * 1000 - 1_000).toISOString();
    const transport = vi.fn<Transport>(async () => ({ ...ok(), stale: true, fetchedAt }));
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(0.1);
    expect(read.state.settled).toBe(true);
    const error = await read.promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
  });

  it('extends a backoff with a late Retry-After from the attempt that timed out', async () => {
    const first = Promise.withResolvers<BundleResult>();
    const transport = vi.fn<Transport>();
    transport.mockReturnValueOnce(first.promise).mockResolvedValue(ok(ETAG_2, 'recovered-token'));
    const secrets = createSecrets(transport);

    const read = track(secrets.get(SECRET));
    await advance(6);
    // The attempt timed out at 5 s and its backoff would retry at 10 s; its late answer raises
    // STS's Retry-After, which moves the next attempt to 36 s.
    first.resolve(unavailable(30));
    await advance(0);
    await advance(18);
    expect(transport).toHaveBeenCalledTimes(1);

    await advance(1.1);
    expect(read.state.settled).toBe(true);
    await advance(11);
    const next = track(secrets.get(SECRET));
    await advance(1);
    expect(await next.promise).toBe('recovered-token');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('does not read Object.prototype keys as secrets', async () => {
    const transport = vi.fn<Transport>(async () => ({ ...ok(), secrets: {} }));
    const secrets = createSecrets(transport);

    const error = await secrets.get('constructor').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'not_granted' });
  });

  it('reads several names and their metadata from one bundle version', async () => {
    const transport = vi.fn<Transport>(async () => ({
      ...ok(),
      secrets: {
        [SECRET]: { value: 'ae-token', version: 3 },
        O11Y_OTHER_TOKEN: { value: 'other-token', version: 1 },
      },
      missing: ['O11Y_MISSING_TOKEN'],
    }));
    const secrets = createSecrets(transport);

    expect(
      await secrets.getMany([SECRET, 'O11Y_OTHER_TOKEN', 'O11Y_MISSING_TOKEN', 'constructor'])
    ).toEqual({
      etag: ETAG_1,
      fetchedAt: '2026-11-25T00:00:00.000Z',
      stale: false,
      values: { [SECRET]: 'ae-token', O11Y_OTHER_TOKEN: 'other-token' },
      missing: new Set(['O11Y_MISSING_TOKEN']),
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('classifies a name the bundle does not hold as a configuration failure', async () => {
    const transport = vi.fn<Transport>(async () => ({ ...ok(), secrets: {} }));
    const secrets = createSecrets(transport);

    const error = await secrets.get(SECRET).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reason: 'not_granted', code: 'configuration' });
  });

  it('classifies a validating transport\u2019s malformed answer as malformed', async () => {
    const transport = vi.fn<Transport>(async () => {
      throw new StsTransportError('malformed_response', 'broken contract');
    });
    const secrets = createSecrets(transport);

    const error = await failureWithin(secrets.get(SECRET), 25);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'malformed_response',
    });
  });
});

describe('a read that waits on another read\u2019s attempt', () => {
  /** STS answers this long after the call: past the first poll, well before the second. */
  const ANSWER_MS = POLL_START_MS + 5;

  /** Two concurrent cold reads; the second joins the attempt the first one owns. */
  function concurrent(answer: () => BundleResult, options?: SecretsOptions) {
    const transport = vi.fn<Transport>(async () => {
      const delay = Promise.withResolvers<void>();
      setTimeout(delay.resolve, ANSWER_MS);
      await delay.promise;
      return answer();
    });
    const secrets = createSecrets(transport, options);
    return { transport, owner: track(secrets.get(SECRET)), joined: track(secrets.get(SECRET)) };
  }

  it('wakes as soon as the answer lands with notifyWaiters', async () => {
    const { transport, owner, joined } = concurrent(() => ok(), { notifyWaiters: true });
    await vi.advanceTimersByTimeAsync(ANSWER_MS + 1);
    expect(owner.state.settled).toBe(true);
    expect(joined.state.settled).toBe(true);
    expect(await joined.promise).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('wakes on a failed answer too, failing at once like the owner', async () => {
    const { transport, owner, joined } = concurrent(() => unavailable(), { notifyWaiters: true });
    await vi.advanceTimersByTimeAsync(ANSWER_MS + 1);
    expect(owner.state.settled).toBe(true);
    expect(joined.state.settled).toBe(true);
    await expect(joined.promise).rejects.toMatchObject({
      reason: 'unavailable',
      code: 'upstream_unavailable',
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('without notifyWaiters sees the answer only on its next poll, as a Worker must', async () => {
    const { transport, owner, joined } = concurrent(() => ok());
    await vi.advanceTimersByTimeAsync(ANSWER_MS + 1);
    expect(owner.state.settled).toBe(true);
    expect(joined.state.settled).toBe(false);
    // The second poll ends 25 + 50 ms after the read began.
    await vi.advanceTimersByTimeAsync(POLL_START_MS * 3 - ANSWER_MS);
    expect(joined.state.settled).toBe(true);
    expect(await joined.promise).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
