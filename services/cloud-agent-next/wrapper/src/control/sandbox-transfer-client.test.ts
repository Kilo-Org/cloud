import { describe, expect, it, vi } from 'bun:test';
import {
  createSandboxTransferClient,
  sandboxTransferArchivePath,
  sandboxTransferPath,
  type SandboxTransferClientOptions,
  type SandboxTransferGrant,
} from './sandbox-transfer-client.js';

const baseUrl = 'https://worker.example/sandbox-transfer/a/b/c';
const encoder = new TextEncoder();

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function within<T>(promise: Promise<T>, ms = 1_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function withStubServer<T>(
  handler: (request: Request) => Response | Promise<Response>,
  run: (url: string) => Promise<T>
): Promise<T> {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
  try {
    return await run(`http://127.0.0.1:${server.port}`);
  } finally {
    await server.stop(true);
  }
}

function truncatedJsonResponse(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"status":"commit'));
        controller.close();
      },
    }),
    { headers: { 'content-type': 'application/json' } }
  );
}

function stalledJsonResponse(): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"status":"partial"'));
      },
    }),
    { headers: { 'content-type': 'application/json' } }
  );
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 4_294_967_296;
  };
}

type FakeTimer = {
  id: number;
  fn: () => void;
  ms: number;
  cleared: boolean;
};

function fakeTimers() {
  let nextId = 1;
  const timers: FakeTimer[] = [];
  const active = (): FakeTimer[] => timers.filter(timer => !timer.cleared);
  return {
    timers,
    active,
    run(timer: FakeTimer): void {
      timer.cleared = true;
      timer.fn();
    },
    setTimeout: ((fn: () => void, ms: number) => {
      const timer: FakeTimer = { id: nextId++, fn, ms, cleared: false };
      timers.push(timer);
      return timer;
    }) as unknown as typeof setTimeout,
    clearTimeout: ((handle: FakeTimer | undefined) => {
      if (handle !== undefined) handle.cleared = true;
    }) as unknown as typeof clearTimeout,
  };
}

function controlledRenewals() {
  const deferreds: Array<ReturnType<typeof deferred<SandboxTransferGrant>>> = [];
  const renewGrant = vi.fn(() => {
    const next = deferred<SandboxTransferGrant>();
    deferreds.push(next);
    return next.promise;
  });
  return { renewGrant, deferreds };
}

async function flushMicrotasks(turns = 20): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

function client(overrides: Partial<SandboxTransferClientOptions> = {}) {
  return createSandboxTransferClient({
    baseUrl,
    grant: 'grant-one',
    expiresAt: Date.now() + 4 * 60 * 60 * 1000,
    sleep: () => Promise.resolve(),
    random: () => 0,
    ...overrides,
  });
}

describe('sandbox transfer client', () => {
  it('puts a body and parses a JSON response', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const subject = client({
      fetch: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve(
          new Response(JSON.stringify({ status: 'committed', revision: 2 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        );
      },
    });
    const result = await subject.put('artifacts/objects?path=report.pdf', {
      body: new Uint8Array([1, 2, 3]),
      contentLength: 3,
      contentType: 'application/pdf',
      sha256: 'a'.repeat(64),
    });
    expect(result).toEqual({
      status: 'ok',
      statusCode: 200,
      body: { status: 'committed', revision: 2 },
    });
    expect(calls[0]?.url).toBe(`${baseUrl}/artifacts/objects?path=report.pdf`);
    expect(calls[0]?.init).toMatchObject({
      method: 'PUT',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer grant-one',
        'Content-Length': '3',
        'Content-Type': 'application/pdf',
        'X-Content-SHA256': 'a'.repeat(64),
      },
    });
  });

  it('deletes without a body', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: 'deleted', revision: 3 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const result = await client({ fetch }).delete('artifacts/objects?path=report.pdf&hash=abc');
    expect(result).toEqual({
      status: 'ok',
      statusCode: 200,
      body: { status: 'deleted', revision: 3 },
    });
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'DELETE' });
  });

  it('returns rejected with the status for a non-retryable response', async () => {
    const result = await client({
      fetch: () => Promise.resolve(new Response(null, { status: 409 })),
    }).put('artifacts/objects', { body: new Uint8Array() });
    expect(result).toEqual({ status: 'rejected', statusCode: 409, grant: 'grant-one' });
  });

  it('preserves rejected status when a non-2xx JSON body is empty or malformed', async () => {
    const cases: Array<[number, () => Response]> = [
      [
        409,
        () =>
          new Response('', {
            status: 409,
            headers: { 'content-type': 'application/json' },
          }),
      ],
      [
        422,
        () => {
          const response = truncatedJsonResponse();
          return new Response(response.body, {
            status: 422,
            headers: { 'content-type': 'application/json' },
          });
        },
      ],
    ];
    for (const [statusCode, makeResponse] of cases) {
      let attempts = 0;
      const subject = client({
        attempts: 3,
        fetch: () => {
          attempts += 1;
          return Promise.resolve(makeResponse());
        },
      });
      try {
        expect(await subject.put('artifacts/objects', { body: new Uint8Array([1]) })).toEqual({
          status: 'rejected',
          statusCode,
          grant: 'grant-one',
        });
      } finally {
        subject.stop();
      }
      expect(attempts).toBe(1);
    }
  });

  it('retries 5xx with a fresh body and gives up after the attempt bound', async () => {
    let attempts = 0;
    const bodies: BodyInit[] = [];
    const result = await client({
      attempts: 3,
      fetch: () => {
        attempts += 1;
        return Promise.resolve(new Response(null, { status: attempts === 3 ? 200 : 503 }));
      },
    }).put('artifacts/objects', {
      body: () => {
        const body = new Uint8Array([attempts]);
        bodies.push(body);
        return body;
      },
    });
    expect(result).toEqual({ status: 'ok', statusCode: 200 });
    expect(attempts).toBe(3);
    expect(bodies).toHaveLength(3);
  });

  it('reports unavailable after repeated network errors', async () => {
    let attempts = 0;
    const result = await client({
      attempts: 2,
      fetch: () => {
        attempts += 1;
        return Promise.reject(new Error('network down'));
      },
    }).put('logs/files.tar.gz', { body: new Uint8Array([1]) });
    expect(result).toEqual({ status: 'unavailable', reason: 'network' });
    expect(attempts).toBe(2);
  });

  it('bounds a request even when the fetch implementation ignores abort', async () => {
    const result = await client({
      timeoutMs: 5,
      fetch: () => new Promise<Response>(() => undefined),
    }).put('logs/files.tar.gz', { body: new Uint8Array([1]) });
    expect(result).toEqual({ status: 'unavailable', reason: 'timeout' });
  });

  it('renews once on 401 and retries without backing off before the renewed attempt', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const renewGrant = vi
      .fn()
      .mockResolvedValue({ grant: 'grant-two', expiresAt: Date.now() + 1000 });
    const subject = client({
      renewGrant,
      sleep: async ms => {
        sleeps.push(ms);
      },
      fetch: (_url, init) => {
        attempts += 1;
        if (attempts === 1) {
          expect((init.headers as Record<string, string>).Authorization).toBe('Bearer grant-one');
          return Promise.resolve(new Response(null, { status: 401 }));
        }
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer grant-two');
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    try {
      subject.setConnected(true);
      expect(await subject.put('logs/files.tar.gz', { body: new Uint8Array([1]) })).toEqual({
        status: 'ok',
        statusCode: 204,
      });
      expect(renewGrant).toHaveBeenCalledTimes(1);
      expect(attempts).toBe(2);
      expect(sleeps).toEqual([]);
    } finally {
      subject.stop();
    }
  });

  it('backs off when the attempt after a successful renewal fails transiently', async () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const renewGrant = vi
      .fn()
      .mockResolvedValue({ grant: 'grant-two', expiresAt: Date.now() + 1000 });
    const subject = client({
      attempts: 3,
      renewGrant,
      sleep: async ms => {
        sleeps.push(ms);
      },
      fetch: () => {
        attempts += 1;
        if (attempts === 1) return Promise.resolve(new Response(null, { status: 401 }));
        if (attempts === 2) return Promise.resolve(new Response(null, { status: 503 }));
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    try {
      subject.setConnected(true);
      expect(await subject.put('logs/files.tar.gz', { body: new Uint8Array([1]) })).toEqual({
        status: 'ok',
        statusCode: 204,
      });
      expect(renewGrant).toHaveBeenCalledTimes(1);
      expect(attempts).toBe(3);
      expect(sleeps).toEqual([500]);
    } finally {
      subject.stop();
    }
  });

  it('renews only once when the retry is also 401', async () => {
    const renewGrant = vi
      .fn()
      .mockResolvedValue({ grant: 'grant-two', expiresAt: Date.now() + 1000 });
    const subject = client({
      renewGrant,
      fetch: () => Promise.resolve(new Response(null, { status: 401 })),
    });
    try {
      subject.setConnected(true);
      expect(await subject.put('logs/files.tar.gz', { body: new Uint8Array([1]) })).toEqual({
        status: 'rejected',
        statusCode: 401,
        grant: 'grant-two',
      });
      expect(renewGrant).toHaveBeenCalledTimes(1);
    } finally {
      subject.stop();
    }
  });

  it('does not renew while disconnected', async () => {
    const renewGrant = vi.fn();
    const subject = client({
      renewGrant,
      fetch: () => Promise.resolve(new Response(null, { status: 401 })),
    });
    subject.setConnected(false);
    expect(await subject.put('logs/files.tar.gz', { body: new Uint8Array([1]) })).toEqual({
      status: 'rejected',
      statusCode: 401,
      grant: 'grant-one',
    });
    expect(renewGrant).not.toHaveBeenCalled();
  });

  it('backs off after an expired renewal instead of immediately renewing in a loop', async () => {
    const timers = fakeTimers();
    const random = seededRandom(0x51ed);
    const { renewGrant, deferreds } = controlledRenewals();
    const subject = createSandboxTransferClient({
      baseUrl,
      grant: 'launch-grant',
      expiresAt: 9_000,
      renewGrant,
      now: () => 10_000,
      random,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    try {
      subject.setConnected(true);
      expect(renewGrant).toHaveBeenCalledTimes(1);

      deferreds[0]?.resolve({ grant: 'expired-grant', expiresAt: 9_000 });
      await flushMicrotasks();

      expect(renewGrant).toHaveBeenCalledTimes(1);
      const scheduled = timers.active();
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.ms).toBeGreaterThanOrEqual(1_000);
      expect(scheduled[0]?.ms).toBeLessThan(2_000);

      subject.setConnected(false);
      expect(timers.active()).toHaveLength(0);

      subject.setConnected(true);
      expect(renewGrant).toHaveBeenCalledTimes(1);
      expect(timers.active()).toHaveLength(1);

      subject.setConnected(true);
      expect(renewGrant).toHaveBeenCalledTimes(1);
      expect(timers.active()).toHaveLength(1);
    } finally {
      subject.stop();
    }
    expect(timers.active()).toHaveLength(0);
  });

  it('does not schedule a zero-delay renewal for a nearly-expired launch grant', () => {
    const timers = fakeTimers();
    const { renewGrant } = controlledRenewals();
    const subject = createSandboxTransferClient({
      baseUrl,
      grant: 'launch-grant',
      expiresAt: 10_001,
      renewGrant,
      now: () => 10_000,
      random: seededRandom(0x1234),
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    try {
      subject.setConnected(true);
      expect(renewGrant).not.toHaveBeenCalled();
      const scheduled = timers.active();
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.ms).toBeGreaterThanOrEqual(1_000);
      expect(scheduled[0]?.ms).toBeLessThan(2_000);
    } finally {
      subject.stop();
    }
    expect(timers.active()).toHaveLength(0);
  });

  it('uses seeded jitter and caps exponential backoff across short renewals', async () => {
    const timers = fakeTimers();
    const rng = seededRandom(0xc0ffee);
    const randomValues: number[] = [];
    const random = (): number => {
      const value = rng();
      randomValues.push(value);
      return value;
    };
    const { renewGrant, deferreds } = controlledRenewals();
    const subject = createSandboxTransferClient({
      baseUrl,
      grant: 'launch-grant',
      expiresAt: 9_000,
      renewGrant,
      now: () => 10_000,
      random,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    const shortGrants: SandboxTransferGrant[] = [
      { grant: 'expired', expiresAt: 9_000 },
      { grant: 'nearly-expired', expiresAt: 10_001 },
      { grant: 'non-finite-nan', expiresAt: Number.NaN },
      { grant: 'non-finite-infinity', expiresAt: Number.POSITIVE_INFINITY },
      { grant: 'expired-again', expiresAt: 9_500 },
      { grant: 'nearly-expired-again', expiresAt: 10_001 },
      { grant: 'non-finite-again', expiresAt: Number.NEGATIVE_INFINITY },
    ];
    const expectedBaseDelays = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
    try {
      subject.setConnected(true);
      expect(renewGrant).toHaveBeenCalledTimes(1);

      for (let index = 0; index < shortGrants.length; index += 1) {
        deferreds[index]?.resolve(shortGrants[index]!);
        await flushMicrotasks();

        expect(renewGrant).toHaveBeenCalledTimes(index + 1);
        const scheduled = timers.active();
        expect(scheduled).toHaveLength(1);
        const expectedDelay = expectedBaseDelays[index]! + Math.floor(randomValues[index]! * 1_000);
        expect(scheduled[0]?.ms).toBe(expectedDelay);
        expect(scheduled[0]?.ms).toBeGreaterThanOrEqual(expectedBaseDelays[index]!);

        if (index < shortGrants.length - 1) {
          timers.run(scheduled[0]!);
          await flushMicrotasks();
          expect(renewGrant).toHaveBeenCalledTimes(index + 2);
        }
      }
    } finally {
      subject.stop();
    }
    expect(timers.active()).toHaveLength(0);
  });

  it('keeps the short-renewal backoff strictly positive when random returns zero', async () => {
    const timers = fakeTimers();
    const { renewGrant, deferreds } = controlledRenewals();
    const subject = createSandboxTransferClient({
      baseUrl,
      grant: 'launch-grant',
      expiresAt: 9_000,
      renewGrant,
      now: () => 10_000,
      random: () => 0,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    try {
      subject.setConnected(true);
      deferreds[0]?.resolve({ grant: 'expired', expiresAt: 9_000 });
      await flushMicrotasks();

      expect(renewGrant).toHaveBeenCalledTimes(1);
      const scheduled = timers.active();
      expect(scheduled).toHaveLength(1);
      expect(scheduled[0]?.ms).toBe(1_000);
    } finally {
      subject.stop();
    }
    expect(timers.active()).toHaveLength(0);
  });

  it('resumes half-lifetime scheduling and resets backoff after a healthy renewal', async () => {
    const timers = fakeTimers();
    const rng = seededRandom(0xbeef);
    const randomValues: number[] = [];
    const random = (): number => {
      const value = rng();
      randomValues.push(value);
      return value;
    };
    const { renewGrant, deferreds } = controlledRenewals();
    const subject = createSandboxTransferClient({
      baseUrl,
      grant: 'launch-grant',
      expiresAt: 9_000,
      renewGrant,
      now: () => 10_000,
      random,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    try {
      subject.setConnected(true);
      deferreds[0]?.resolve({ grant: 'expired-one', expiresAt: 9_000 });
      await flushMicrotasks();

      for (let index = 1; index <= 2; index += 1) {
        const scheduled = timers.active();
        expect(scheduled).toHaveLength(1);
        timers.run(scheduled[0]!);
        await flushMicrotasks();
        expect(renewGrant).toHaveBeenCalledTimes(index + 1);
        deferreds[index]?.resolve({
          grant: index === 2 ? 'nearly-expired' : 'non-finite',
          expiresAt: index === 2 ? 10_001 : Number.NaN,
        });
        await flushMicrotasks();
      }
      expect(renewGrant).toHaveBeenCalledTimes(3);
      const thirdShortTimer = timers.active();
      expect(thirdShortTimer).toHaveLength(1);
      expect(thirdShortTimer[0]?.ms).toBe(4_000 + Math.floor(randomValues[2]! * 1_000));

      timers.run(thirdShortTimer[0]!);
      await flushMicrotasks();
      expect(renewGrant).toHaveBeenCalledTimes(4);
      deferreds[3]?.resolve({ grant: 'healthy', expiresAt: 15_000 });
      await flushMicrotasks();

      const healthyTimer = timers.active();
      expect(healthyTimer).toHaveLength(1);
      expect(healthyTimer[0]?.ms).toBe(2_500);

      timers.run(healthyTimer[0]!);
      await flushMicrotasks();
      expect(renewGrant).toHaveBeenCalledTimes(5);
      deferreds[4]?.resolve({ grant: 'short-after-healthy', expiresAt: 9_000 });
      await flushMicrotasks();

      const resetBackoffTimer = timers.active();
      expect(resetBackoffTimer).toHaveLength(1);
      expect(resetBackoffTimer[0]?.ms).toBe(1_000 + Math.floor(randomValues[3]! * 1_000));
    } finally {
      subject.stop();
    }
    expect(timers.active()).toHaveLength(0);
  });

  it('renews at half of the grant lifetime while connected', async () => {
    const timers: Array<{ run: () => void; ms: number }> = [];
    const renewGrant = vi.fn().mockResolvedValue({ grant: 'grant-two', expiresAt: 20_000 });
    const subject = createSandboxTransferClient({
      baseUrl,
      grant: 'grant-one',
      expiresAt: 10_000,
      renewGrant,
      now: () => 0,
      setTimeout: ((run: () => void, ms: number) => {
        timers.push({ run, ms });
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeout: (() => undefined) as typeof clearTimeout,
    });
    subject.setConnected(true);
    expect(timers[0]?.ms).toBe(5_000);
    timers[0]?.run();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(renewGrant).toHaveBeenCalledTimes(1);
    expect(subject.currentGrant()?.grant).toBe('grant-two');
  });

  it('renews a grant before the first request when no launch grant is supplied', async () => {
    const renewGrant = vi
      .fn()
      .mockResolvedValue({ grant: 'current-grant', expiresAt: Date.now() + 1000 });
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const subject = createSandboxTransferClient({
      baseUrl,
      renewGrant,
      fetch: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    try {
      subject.setConnected(true);
      expect(
        await subject.put('artifacts/objects?path=report.txt', {
          body: new Uint8Array([1]),
        })
      ).toEqual({ status: 'ok', statusCode: 204 });
      expect(renewGrant).toHaveBeenCalled();
      expect(calls[0]?.url).toBe(`${baseUrl}/artifacts/objects?path=report.txt`);
      expect(new Headers(calls[0]?.init.headers).get('Authorization')).toBe('Bearer current-grant');
    } finally {
      subject.stop();
    }
  });

  it('waits for a grant while disconnected, then renews after reconnecting', async () => {
    const renewGrant = vi
      .fn()
      .mockResolvedValue({ grant: 'current-grant', expiresAt: Date.now() + 1000 });
    let fetches = 0;
    const subject = createSandboxTransferClient({
      baseUrl,
      renewGrant,
      fetch: () => {
        fetches += 1;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    try {
      subject.setConnected(false);
      expect(await subject.put('events', { body: new Uint8Array([1]) })).toEqual({
        status: 'unavailable',
        reason: 'network',
      });
      expect(renewGrant).not.toHaveBeenCalled();
      expect(fetches).toBe(0);

      subject.setConnected(true);
      expect(await subject.put('events', { body: new Uint8Array([1]) })).toEqual({
        status: 'ok',
        statusCode: 204,
      });
      expect(renewGrant).toHaveBeenCalledTimes(1);
      expect(fetches).toBe(1);
    } finally {
      subject.stop();
    }
  });

  it('uses the launch fallback when renewal is unavailable', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fallbackBase = 'https://worker.example/sandbox-transfer/a/b/launch';
    const subject = createSandboxTransferClient({
      baseUrl,
      fallback: { baseUrl: fallbackBase, grant: 'launch-grant' },
      fetch: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    try {
      expect(await subject.put('logs/files.tar.gz', { body: new Uint8Array([1]) })).toEqual({
        status: 'ok',
        statusCode: 204,
      });
      expect(calls[0]?.url).toBe(`${fallbackBase}/logs/files.tar.gz`);
      expect(new Headers(calls[0]?.init.headers).get('Authorization')).toBe('Bearer launch-grant');
    } finally {
      subject.stop();
    }
  });

  it('uses the launch fallback when a connected renewal fails', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fallbackBase = 'https://worker.example/sandbox-transfer/a/b/launch';
    const subject = createSandboxTransferClient({
      baseUrl,
      fallback: { baseUrl: fallbackBase, grant: 'launch-grant' },
      renewGrant: () => Promise.reject(new Error('renewal unavailable')),
      fetch: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    try {
      subject.setConnected(true);
      expect(await subject.put('logs/files.tar.gz', { body: new Uint8Array([1]) })).toEqual({
        status: 'ok',
        statusCode: 204,
      });
      expect(calls[0]?.url).toBe(`${fallbackBase}/logs/files.tar.gz`);
      expect(new Headers(calls[0]?.init.headers).get('Authorization')).toBe('Bearer launch-grant');
    } finally {
      subject.stop();
    }
  });

  it('reuses the renewed grant after a reconnect while it is still valid', async () => {
    const renewGrant = vi
      .fn()
      .mockResolvedValue({ grant: 'current-grant', expiresAt: Date.now() + 10_000 });
    const authorizations: string[] = [];
    const subject = createSandboxTransferClient({
      baseUrl,
      renewGrant,
      fetch: (_url, init) => {
        authorizations.push((init.headers as Record<string, string>).Authorization ?? '');
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    try {
      subject.setConnected(true);
      expect(await subject.put('events', { body: new Uint8Array([1]) })).toEqual({
        status: 'ok',
        statusCode: 204,
      });
      expect(renewGrant).toHaveBeenCalledTimes(1);

      subject.setConnected(false);
      subject.setConnected(true);
      expect(await subject.put('events', { body: new Uint8Array([1]) })).toEqual({
        status: 'ok',
        statusCode: 204,
      });
      expect(renewGrant).toHaveBeenCalledTimes(1);
      expect(authorizations).toEqual(['Bearer current-grant', 'Bearer current-grant']);
    } finally {
      subject.stop();
    }
  });

  it('recovers a grantless client after a failed renewal when it reconnects', async () => {
    const renewGrant = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection closed'))
      .mockResolvedValue({ grant: 'current-grant', expiresAt: Date.now() + 10_000 });
    let fetches = 0;
    const subject = createSandboxTransferClient({
      baseUrl,
      renewGrant,
      fetch: () => {
        fetches += 1;
        return Promise.resolve(new Response(null, { status: 204 }));
      },
    });
    try {
      subject.setConnected(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(subject.currentGrant()).toBeUndefined();

      subject.setConnected(false);
      subject.setConnected(true);
      expect(await subject.put('events', { body: new Uint8Array([1]) })).toEqual({
        status: 'ok',
        statusCode: 204,
      });
      expect(renewGrant).toHaveBeenCalledTimes(2);
      expect(fetches).toBe(1);
    } finally {
      subject.stop();
    }
  });

  it('recovers across injected 429, 502, and truncated JSON responses', async () => {
    const faults = ['429', '502', 'truncated', 'ok'] as const;
    let requests = 0;
    await withStubServer(
      () => {
        const fault = faults[requests];
        requests += 1;
        if (fault === '429') {
          return new Response(JSON.stringify({ error: 'rate limited' }), {
            status: 429,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (fault === '502') {
          return new Response(JSON.stringify({ error: 'bad gateway' }), {
            status: 502,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (fault === 'truncated') return truncatedJsonResponse();
        return new Response(JSON.stringify({ status: 'committed', revision: 4 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      async url => {
        const subject = client({
          baseUrl: url,
          attempts: 4,
          baseDelayMs: 0,
          maxDelayMs: 0,
          fetch: (target, init) => fetch(target, init),
        });
        try {
          expect(
            await within(
              subject.put('artifacts/objects', { body: () => new Uint8Array([requests]) })
            )
          ).toEqual({
            status: 'ok',
            statusCode: 200,
            body: { status: 'committed', revision: 4 },
          });
        } finally {
          subject.stop();
        }
      }
    );
    expect(requests).toBe(4);
  });

  it('classifies stream-failed JSON reads as network and exhausts retries', async () => {
    let requests = 0;
    const fetch = vi.fn(() => {
      requests += 1;
      let pulled = false;
      return Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (!pulled) {
                pulled = true;
                controller.enqueue(encoder.encode('{"status":"commit'));
                return;
              }
              controller.error(new Error('injected stream failure'));
            },
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      );
    });
    const subject = client({
      attempts: 2,
      baseDelayMs: 0,
      maxDelayMs: 0,
      fetch,
    });
    try {
      expect(await within(subject.put('events', { body: new Uint8Array([1]) }))).toEqual({
        status: 'unavailable',
        reason: 'network',
      });
    } finally {
      subject.stop();
    }
    expect(requests).toBe(2);
  });

  it('times out a stalled local JSON response stream', async () => {
    await withStubServer(
      () => stalledJsonResponse(),
      async url => {
        const subject = client({
          baseUrl: url,
          timeoutMs: 100,
          attempts: 1,
          fetch: (target, init) => fetch(target, init),
        });
        try {
          expect(await within(subject.put('events', { body: new Uint8Array([1]) }))).toEqual({
            status: 'unavailable',
            reason: 'timeout',
          });
        } finally {
          subject.stop();
        }
      }
    );
  });

  it('bounds stalled JSON body reads even when fetch ignores abort', async () => {
    let cancelled = false;
    const fetch = vi.fn((_url: string, _init: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('{"status":"partial"'));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      )
    );
    const subject = client({ fetch, timeoutMs: 25, attempts: 1 });
    const result = await within(subject.put('events', { body: new Uint8Array([1]) }));
    expect(result).toEqual({ status: 'unavailable', reason: 'timeout' });
    expect(cancelled).toBe(true);
  });

  it('aborts a stalled local JSON body promptly on caller cancellation', async () => {
    const headersReceived = deferred();
    await withStubServer(
      () => stalledJsonResponse(),
      async url => {
        const subject = client({
          baseUrl: url,
          timeoutMs: 5_000,
          attempts: 1,
          fetch: async (target, init) => {
            const response = await fetch(target, init);
            headersReceived.resolve();
            return response;
          },
        });
        const controller = new AbortController();
        try {
          const pending = subject.put('events', {
            body: new Uint8Array([1]),
            signal: controller.signal,
          });
          await within(headersReceived.promise);
          await new Promise(resolve => setTimeout(resolve, 20));
          controller.abort();
          expect(await within(pending)).toEqual({ status: 'unavailable', reason: 'aborted' });
        } finally {
          subject.stop();
        }
      }
    );
  });

  it('stop aborts an in-flight transfer stalled mid-body', async () => {
    const headersReceived = deferred();
    await withStubServer(
      () => stalledJsonResponse(),
      async url => {
        const subject = client({
          baseUrl: url,
          timeoutMs: 5_000,
          attempts: 1,
          fetch: async (target, init) => {
            const response = await fetch(target, init);
            headersReceived.resolve();
            return response;
          },
        });
        try {
          const pending = subject.put('events', { body: new Uint8Array([1]) });
          await within(headersReceived.promise);
          await new Promise(resolve => setTimeout(resolve, 20));
          subject.stop();
          expect(await within(pending)).toEqual({ status: 'unavailable', reason: 'aborted' });
        } finally {
          subject.stop();
        }
      }
    );
  });

  it('aborts during retry backoff and clears the pending timer', async () => {
    const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
    let fetches = 0;
    const fetch = vi.fn(() => {
      fetches += 1;
      return Promise.resolve(new Response(null, { status: 503 }));
    });
    const subject = client({
      fetch,
      attempts: 3,
      baseDelayMs: 250,
      sleep: undefined,
      setTimeout: ((fn: () => void, ms: number) => {
        const timer = { fn, ms, cleared: false };
        timers.push(timer);
        return timer;
      }) as unknown as typeof setTimeout,
      clearTimeout: ((handle: { cleared?: boolean } | undefined) => {
        if (handle !== undefined) handle.cleared = true;
      }) as unknown as typeof clearTimeout,
    });
    try {
      const controller = new AbortController();
      const pending = subject.put('events', {
        body: new Uint8Array([1]),
        signal: controller.signal,
      });
      const backoffTimer = await within(
        (async () => {
          while (!timers.some(timer => !timer.cleared && timer.ms === 250)) {
            await new Promise(resolve => setTimeout(resolve, 0));
          }
          return timers.find(timer => !timer.cleared && timer.ms === 250)!;
        })()
      );
      expect(backoffTimer.ms).toBe(250);
      controller.abort();
      expect(await within(pending)).toEqual({ status: 'unavailable', reason: 'aborted' });
      expect(backoffTimer.cleared).toBe(true);
      expect(fetches).toBe(1);
    } finally {
      subject.stop();
    }
  });

  it('aborts during initial grant renewal without falling back to launch credentials', async () => {
    const renewalStarted = deferred();
    const renewGrant = vi.fn(() => {
      renewalStarted.resolve();
      return new Promise<never>(() => undefined);
    });
    const fetch = vi.fn();
    const subject = createSandboxTransferClient({
      baseUrl,
      renewGrant,
      fallback: { baseUrl: 'https://worker.example/fallback', grant: 'launch-grant' },
      fetch,
    });
    const controller = new AbortController();
    try {
      subject.setConnected(true);
      const pending = subject.put('events', {
        body: new Uint8Array([1]),
        signal: controller.signal,
      });
      await within(renewalStarted.promise);
      controller.abort();
      expect(await within(pending)).toEqual({ status: 'unavailable', reason: 'aborted' });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      subject.stop();
    }
  });

  it('aborts during 401 grant renewal without issuing another fetch', async () => {
    const renewalStarted = deferred();
    const renewGrant = vi.fn(() => {
      renewalStarted.resolve();
      return new Promise<never>(() => undefined);
    });
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 401 })));
    const subject = client({ renewGrant, fetch });
    const controller = new AbortController();
    try {
      subject.setConnected(true);
      const pending = subject.put('events', {
        body: new Uint8Array([1]),
        signal: controller.signal,
      });
      await within(renewalStarted.promise);
      controller.abort();
      expect(await within(pending)).toEqual({ status: 'unavailable', reason: 'aborted' });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      subject.stop();
    }
  });

  it('aborts during body factory execution without fetching', async () => {
    const factoryStarted = deferred();
    const fetch = vi.fn();
    const subject = client({ fetch });
    const controller = new AbortController();
    try {
      const pending = subject.put('events', {
        body: () => {
          factoryStarted.resolve();
          return new Promise<BodyInit>(() => undefined);
        },
        signal: controller.signal,
      });
      await within(factoryStarted.promise);
      controller.abort();
      expect(await within(pending)).toEqual({ status: 'unavailable', reason: 'aborted' });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      subject.stop();
    }
  });

  it('does not fetch when the caller signal is already aborted', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
    const subject = client({ fetch });
    const controller = new AbortController();
    controller.abort();
    try {
      expect(
        await subject.put('events', {
          body: new Uint8Array([1]),
          signal: controller.signal,
        })
      ).toEqual({ status: 'unavailable', reason: 'aborted' });
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      subject.stop();
    }
  });

  it('builds log and artifact paths relative to the base URL', () => {
    expect(sandboxTransferArchivePath('logs')).toBe('logs/files.tar.gz');
    expect(sandboxTransferArchivePath('')).toBe('files.tar.gz');
    expect(sandboxTransferPath('logs', 'batch-id')).toBe('logs/batch-id');
  });
});
