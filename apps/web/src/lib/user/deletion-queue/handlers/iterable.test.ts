jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: jest.fn(),
}));

import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { UserDeletionStepKey } from '@kilocode/db/schema-types';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { markStsTransportLoadFailure } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import {
  handleIterable,
  resolveIterableApiBase,
} from '@/lib/user/deletion-queue/handlers/iterable';

const API_BASE = 'http://127.0.0.1:4010';
const TARGET_EMAIL = 'user-1@example.com';
const failureLog = logExceptInTest as jest.Mock;

describe('resolveIterableApiBase', () => {
  it.each(['https://api.iterable.com', 'https://api.eu.iterable.com'])(
    'accepts the Iterable origin %s and strips trailing slashes',
    host => {
      expect(resolveIterableApiBase(` ${host}/ `)).toBe(host);
    }
  );

  it('accepts loopback http outside production', () => {
    expect(resolveIterableApiBase('http://127.0.0.1:4010')).toBe('http://127.0.0.1:4010');
    expect(resolveIterableApiBase('http://localhost:4010')).toBe('http://localhost:4010');
  });

  it('accepts an explicit default https port', () => {
    expect(resolveIterableApiBase('https://api.iterable.com:443')).toBe('https://api.iterable.com');
  });

  it.each([
    '',
    'not a url',
    'ftp://api.iterable.com',
    'http://api.iterable.com',
    'https://api.iterable.com/api',
    'https://api.iterable.com?region=eu',
    'https://localhost',
    'https://127.0.0.1',
    'https://api.example.com',
    'https://api.iterable.com:8443',
  ])('rejects %j', input => {
    expect(resolveIterableApiBase(input)).toBeNull();
  });

  it('rejects loopback http in production', () => {
    const env = process.env as Record<string, string | undefined>;
    const originalNodeEnv = env.NODE_ENV;
    env.NODE_ENV = 'production';
    try {
      expect(resolveIterableApiBase('http://127.0.0.1:4010')).toBeNull();
      expect(resolveIterableApiBase('http://localhost:4010')).toBeNull();
    } finally {
      if (originalNodeEnv === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = originalNodeEnv;
    }
  });
});

describe('handleIterable', () => {
  const originalBase = process.env.ITERABLE_API_BASE;
  const originalApiKey = process.env.ITERABLE_API_KEY;

  beforeEach(() => {
    process.env.ITERABLE_API_BASE = API_BASE;
    process.env.ITERABLE_API_KEY = 'test-api-key';
    failureLog.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalBase === undefined) delete process.env.ITERABLE_API_BASE;
    else process.env.ITERABLE_API_BASE = originalBase;
    if (originalApiKey === undefined) delete process.env.ITERABLE_API_KEY;
    else process.env.ITERABLE_API_KEY = originalApiKey;
  });

  it('posts the target email to the forget endpoint and treats 2xx as accepted', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'succeeded' });
    expect(fetchSpy).toHaveBeenCalledWith(
      `${API_BASE}/api/users/forget`,
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Api-Key': 'test-api-key',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email: TARGET_EMAIL }),
      })
    );
  });

  it('rejects redirects without following them', async () => {
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 302 }));

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'iterable_redirect_blocked' });
    expect(fetchSpy).toHaveBeenCalledWith(
      `${API_BASE}/api/users/forget`,
      expect.objectContaining({ redirect: 'manual' })
    );
  });

  it('maps 429 to rate_limited with the provider retry delay', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 429, headers: { 'retry-after': '30' } }));

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'rate_limited', retryAfterMs: 30_000 });
  });

  it('maps 5xx to a retry with a stable error code and status class', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'retry', errorCode: 'http_503', httpStatusClass: '5xx' });
  });

  it.each([401, 403, 400])('maps %i to needs_attention', async status => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }));

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: `http_${status}` });
  });

  it('maps a network failure to a retry', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed: network down'));

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({
      kind: 'retry',
      errorCode: 'connection_failure',
      httpStatusClass: 'network',
    });
  });

  it.each([undefined, '   '])(
    'uses the US project origin when ITERABLE_API_BASE is %p',
    async value => {
      if (value === undefined) delete process.env.ITERABLE_API_BASE;
      else process.env.ITERABLE_API_BASE = value;
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 202 }));

      const outcome = await handleIterable(handlerInput());

      expect(outcome).toEqual({ kind: 'succeeded' });
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://api.iterable.com/api/users/forget',
        expect.objectContaining({ method: 'POST' })
      );
    }
  );

  it('accepts a configured default origin with a trailing slash', async () => {
    process.env.ITERABLE_API_BASE = 'https://api.iterable.com/';
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 202 }));

    const outcome = await handleIterable(handlerInput());

    expect(outcome).toEqual({ kind: 'succeeded' });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://api.iterable.com/api/users/forget',
      expect.objectContaining({ method: 'POST' })
    );
  });

  it.each([
    'not a url',
    'http://api.iterable.com',
    'https://api.example.com',
    'https://api.iterable.com/api',
  ])('fails closed when ITERABLE_API_BASE is %j', async value => {
    process.env.ITERABLE_API_BASE = value;
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fails closed when ITERABLE_API_KEY is unset', async () => {
    delete process.env.ITERABLE_API_KEY;
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('requires a target email', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const outcome = await handleIterable({
      request: { target_email: null } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(),
    });

    expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'target_email_missing' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('retries a transient secret read failure instead of failing as configuration', async () => {
    const originalRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(async () => {
      throw new Error('sts transport down');
    });
    try {
      const outcome = await handleIterable(handlerInput());

      expect(outcome).toEqual({
        kind: 'retry',
        errorCode: 'secret_read_failed',
        httpStatusClass: 'error',
      });
    } finally {
      globalThis.__kilocodeServerSecretRead = originalRead;
    }
  });

  it('retries when the STS transport module fails to load', async () => {
    const originalRead = globalThis.__kilocodeServerSecretRead;
    const loadFailure = new Error('transport module did not load');
    markStsTransportLoadFailure(loadFailure);
    installServerSecretRead(async () => {
      throw loadFailure;
    });
    try {
      const outcome = await handleIterable(handlerInput());

      expect(outcome).toEqual({
        kind: 'retry',
        errorCode: 'secret_read_failed',
        httpStatusClass: 'error',
      });
    } finally {
      globalThis.__kilocodeServerSecretRead = originalRead;
    }
  });

  it('succeeds on a later attempt after a transient secret read failure', async () => {
    const originalRead = globalThis.__kilocodeServerSecretRead;
    let failing = true;
    installServerSecretRead(async (_name, fallback) => {
      if (failing) throw new Error('sts transport down');
      return fallback;
    });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 200 }));
    try {
      const first = await handleIterable(handlerInput());
      expect(first).toEqual({
        kind: 'retry',
        errorCode: 'secret_read_failed',
        httpStatusClass: 'error',
      });

      failing = false;
      const second = await handleIterable(handlerInput());

      expect(second).toEqual({ kind: 'succeeded' });
    } finally {
      globalThis.__kilocodeServerSecretRead = originalRead;
    }
  });

  it('fails closed when the selected secret is reported absent', async () => {
    const originalRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(async () => {
      throw Object.assign(new Error('missing'), { reason: 'missing' });
    });
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    try {
      const outcome = await handleIterable(handlerInput());

      expect(outcome).toEqual({ kind: 'needs_attention', errorCode: 'configuration_missing' });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.__kilocodeServerSecretRead = originalRead;
    }
  });

  it('emits one countable code per failure class without the address or key', async () => {
    delete process.env.ITERABLE_API_KEY;
    await handleIterable(handlerInput());
    process.env.ITERABLE_API_KEY = 'test-api-key';

    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValue(new Response(null, { status: 302 }));
    await handleIterable(handlerInput());

    fetchSpy.mockResolvedValue(new Response(null, { status: 429 }));
    await handleIterable(handlerInput());

    fetchSpy.mockResolvedValue(new Response(null, { status: 503 }));
    await handleIterable(handlerInput());

    fetchSpy.mockRejectedValue(new TypeError('fetch failed: network down'));
    await handleIterable(handlerInput());

    expect(failureLog.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: 'user_deletion.iterable_failure', code: 'configuration_missing' },
      { event: 'user_deletion.iterable_failure', code: 'iterable_redirect_blocked' },
      { event: 'user_deletion.iterable_failure', code: 'rate_limited' },
      { event: 'user_deletion.iterable_failure', code: 'http_503' },
      { event: 'user_deletion.iterable_failure', code: 'connection_failure' },
    ]);
    for (const [line] of failureLog.mock.calls) {
      expect(String(line)).not.toContain(TARGET_EMAIL);
      expect(String(line)).not.toContain('test-api-key');
    }
  });

  it('continues without fetching when the task has too little time left', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    const outcome = await handleIterable({
      request: { target_email: TARGET_EMAIL } as UserDeletionRequest,
      step: {} as UserDeletionStep,
      context: handlerContext(0),
    });

    expect(outcome).toEqual({ kind: 'continue', progress: undefined });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

function handlerInput(email: string | null = TARGET_EMAIL) {
  return {
    request: { target_email: email } as UserDeletionRequest,
    step: {} as UserDeletionStep,
    context: handlerContext(),
  };
}

function handlerContext(remainingMs = 60_000): DeletionHandlerContext {
  return {
    requestId: 'req-iterable',
    stepKey: UserDeletionStepKey.Iterable,
    claimToken: 'claim',
    deadlineAt: Date.now() + remainingMs,
    remainingMs: () => remainingMs,
    signal: new AbortController().signal,
  };
}
