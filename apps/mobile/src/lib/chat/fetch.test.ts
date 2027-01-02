import { afterEach, expect, it, vi } from 'vitest';

import { chatFetch, remoteChatFetch } from './fetch';

const nativeFetch = vi.hoisted(() => vi.fn());
vi.mock('expo/fetch', () => ({ fetch: nativeFetch }));
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('expo-crypto', () => ({ randomUUID: vi.fn() }));
vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn().mockResolvedValue(null),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  nativeFetch.mockReset();
});

it('sends the canonical lowercase feature header while preserving caller headers', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve('ok'),
    body: null,
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await chatFetch('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer token', 'content-type': 'application/json' },
    body: '{"model":"kilo"}',
    credentials: 'omit',
  });

  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('https://gateway.example/v1/chat/completions');
  expect(init.method).toBe('POST');
  expect(init.body).toBe('{"model":"kilo"}');
  expect(init.signal).toBeNull();
  expect(init.credentials).toBe('omit');
  expect(init.headers).toEqual({
    authorization: 'Bearer token',
    'content-type': 'application/json',
    'x-kilocode-feature': 'mobile-chat',
  });
  expect(Object.keys(init.headers as Record<string, string>)).toContain('x-kilocode-feature');
  expect(result).toMatchObject({ ok: true, status: 200 });
  await expect(result.text()).resolves.toBe('ok');
});

it('forwards request.redirect when defined and omits it when undefined', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve('ok'),
    body: null,
  });
  vi.stubGlobal('fetch', fetchMock);

  await chatFetch('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers: {},
    body: '{}',
    redirect: 'error',
  });
  const [, withRedirect] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(withRedirect.redirect).toBe('error');

  await chatFetch('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers: {},
    body: '{}',
  });
  const [, withoutRedirect] = fetchMock.mock.calls[1] as [string, RequestInit];
  expect('redirect' in withoutRedirect).toBe(false);
});

it('cancels the body and releases the lock when the consumer stops early', async () => {
  const cancel = vi.fn().mockResolvedValue(undefined);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('first'));
      controller.enqueue(new TextEncoder().encode('second'));
    },
    cancel,
  });
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve('unused'),
    body,
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await chatFetch('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers: {},
    body: '{}',
  });
  const stream = result.stream;
  if (!stream) {
    throw new Error('expected chatFetch to return a stream');
  }
  const seen: string[] = [];
  const iterator = stream()[Symbol.asyncIterator]();
  const first = await iterator.next();
  expect(first.done).toBe(false);
  if (!first.done) {
    seen.push(first.value);
  }
  await iterator.return?.();

  expect(seen).toEqual(['first']);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(body.locked).toBe(false);
});

it('preserves a clean early exit when cancelling the body rejects', async () => {
  const cancel = vi.fn().mockRejectedValue(new Error('already errored'));
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('first'));
      controller.enqueue(new TextEncoder().encode('second'));
    },
    cancel,
  });
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve('unused'),
    body,
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await chatFetch('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers: {},
    body: '{}',
  });
  const stream = result.stream;
  if (!stream) {
    throw new Error('expected chatFetch to return a stream');
  }
  const iterator = stream()[Symbol.asyncIterator]();
  const first = await iterator.next();
  expect(first.done).toBe(false);
  await expect(iterator.return?.()).resolves.toEqual({ done: true, value: undefined });

  expect(cancel).toHaveBeenCalledTimes(1);
  expect(body.locked).toBe(false);
});

it('overrides a caller-supplied lowercase feature header without duplicates', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve(''),
    body: null,
  });
  vi.stubGlobal('fetch', fetchMock);

  await chatFetch('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers: { 'x-kilocode-feature': 'web-chat', 'x-request-id': 'req-1' },
    body: '{}',
  });

  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  const headers = init.headers as Record<string, string>;
  expect(headers).toEqual({
    'x-kilocode-feature': 'mobile-chat',
    'x-request-id': 'req-1',
  });
  expect(Object.keys(headers).filter(key => key.toLowerCase() === 'x-kilocode-feature')).toEqual([
    'x-kilocode-feature',
  ]);
});

it('forwards the abort signal and streams response chunks', async () => {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    text: () => Promise.resolve('unused'),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('hel'));
        controller.enqueue(new TextEncoder().encode('lo'));
        controller.close();
      },
    }),
  });
  vi.stubGlobal('fetch', fetchMock);

  const controller = new AbortController();
  const result = await chatFetch('https://gateway.example/v1/chat/completions', {
    method: 'POST',
    headers: {},
    body: '{}',
    signal: controller.signal,
  });

  const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(init.signal).toBe(controller.signal);
  const stream = result.stream;
  expect(stream).toBeTypeOf('function');
  if (!stream) {
    throw new Error('expected chatFetch to return a stream');
  }
  const chunks: string[] = [];
  for await (const chunk of stream()) {
    chunks.push(chunk);
  }
  expect(chunks.join('')).toBe('hello');
});

it('remoteChatFetch omits feature headers and credentials while rejecting redirects', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  nativeFetch.mockImplementation((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve('response'),
      body: null,
    });
  });

  const result = await remoteChatFetch('https://custom.example/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer custom-key', 'x-custom': 'value' },
    body: '{}',
  });

  const call = calls[0];
  if (!call) {
    throw new Error('expected remoteChatFetch to call expo fetch');
  }
  const { url, init } = call;
  expect(url).toBe('https://custom.example/v1/chat/completions');
  expect(init).toMatchObject({
    method: 'POST',
    headers: { authorization: 'Bearer custom-key', 'x-custom': 'value' },
    body: '{}',
    credentials: 'omit',
    redirect: 'error',
  });
  expect(init.signal).toBeNull();
  expect(Object.keys(init.headers as Record<string, string>)).not.toContain('x-kilocode-feature');
  expect(result).toMatchObject({ ok: true, status: 200 });
  await expect(result.text()).resolves.toBe('response');
});
