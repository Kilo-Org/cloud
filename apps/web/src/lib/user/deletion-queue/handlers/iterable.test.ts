import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import { UserDeletionStepKey } from '@kilocode/db/schema-types';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';
import {
  handleIterable,
  resolveIterableApiBase,
} from '@/lib/user/deletion-queue/handlers/iterable';

const API_BASE = 'http://127.0.0.1:4010';
const TARGET_EMAIL = 'user-1@example.com';

describe('resolveIterableApiBase', () => {
  it('accepts an https origin and strips trailing slashes', () => {
    expect(resolveIterableApiBase(' https://api.iterable.com/ ')).toBe('https://api.iterable.com');
  });

  it('accepts loopback http outside production', () => {
    expect(resolveIterableApiBase('http://127.0.0.1:4010')).toBe('http://127.0.0.1:4010');
    expect(resolveIterableApiBase('http://localhost:4010')).toBe('http://localhost:4010');
  });

  it.each([
    '',
    'not a url',
    'ftp://api.iterable.com',
    'http://api.iterable.com',
    'https://api.iterable.com/api',
    'https://api.iterable.com?region=eu',
  ])('rejects %j', input => {
    expect(resolveIterableApiBase(input)).toBeNull();
  });
});

describe('handleIterable', () => {
  const originalBase = process.env.ITERABLE_API_BASE;
  const originalApiKey = process.env.ITERABLE_API_KEY;

  beforeEach(() => {
    process.env.ITERABLE_API_BASE = API_BASE;
    process.env.ITERABLE_API_KEY = 'test-api-key';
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

  it.each([
    ['ITERABLE_API_BASE', ''],
    ['ITERABLE_API_BASE', 'http://api.iterable.com'],
  ])('fails closed when %s is %j', async (name, value) => {
    process.env[name] = value;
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
