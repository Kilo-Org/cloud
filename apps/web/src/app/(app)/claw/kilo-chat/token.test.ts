import { EventServiceClient, WebSocketAuthError } from '@kilocode/event-service';
import {
  clearKiloChatToken,
  getKiloChatEventServiceToken,
  getKiloChatToken,
  recoverKiloChatEventServiceToken,
  recoverKiloChatToken,
  kiloChatRefreshAt,
} from './token';

const NOW = 1_700_000_000_000;
const CHAT = '/api/kilo-chat/token';
const EVENT = '/api/kilo-chat/event-token';
const mockFetch = jest.fn();

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  clearKiloChatToken();
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  jest.useRealTimers();
});

function tokenResponse(token: string, lifetimeMs: number, extra: { issuer?: string } = {}) {
  return Response.json({
    token,
    expiresAt: new Date(NOW + lifetimeMs).toISOString(),
    userId: 'synthetic-user',
    ...extra,
  });
}

/** Both mints answer the same UTS shape: ten minutes and an explicit `issuer`. */
const uts = (token: string) => tokenResponse(token, 10 * 60 * 1000, { issuer: 'uts' });

function deferred() {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  return { promise, resolve, reject };
}

it('keeps the five-minute buffer on a one-hour token', () => {
  expect(kiloChatRefreshAt(0, 60 * 60 * 1000)).toBe(60 * 60 * 1000 - 5 * 60 * 1000);
});

it('bounds the early refresh to a fraction of a short-lived token', () => {
  expect(kiloChatRefreshAt(0, 10 * 60 * 1000)).toBe(10 * 60 * 1000 - 100 * 1000);
});

it('reuses a ten-minute UTS token instead of refetching it on every call', async () => {
  mockFetch.mockResolvedValueOnce(uts('uts-token-1')).mockResolvedValueOnce(uts('uts-token-2'));

  expect(await getKiloChatToken()).toBe('uts-token-1');

  jest.setSystemTime(NOW + 499_000);
  expect(await getKiloChatToken()).toBe('uts-token-1');
  expect(mockFetch).toHaveBeenCalledTimes(1);

  jest.setSystemTime(NOW + 501_000);
  expect(await getKiloChatToken()).toBe('uts-token-2');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('does not use a warmed Chat token for Event', async () => {
  mockFetch.mockResolvedValueOnce(uts('chat-token')).mockResolvedValueOnce(uts('event-token'));

  expect(await getKiloChatToken()).toBe('chat-token');
  expect(await getKiloChatEventServiceToken()).toBe('event-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('coalesces Event callers without waiting for the Chat mint', async () => {
  const chat = deferred();
  const event = deferred();
  mockFetch.mockImplementation((path: string) => (path === CHAT ? chat.promise : event.promise));

  const chatRequest = getKiloChatToken();
  const first = getKiloChatEventServiceToken();
  const second = getKiloChatEventServiceToken();
  event.resolve(uts('event-token'));
  expect(await Promise.all([first, second])).toEqual(['event-token', 'event-token']);
  chat.resolve(uts('chat-token'));
  expect(await chatRequest).toBe('chat-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('does not replace a refused Chat mint with a cached Event credential', async () => {
  mockFetch
    .mockResolvedValueOnce(uts('event-token'))
    .mockResolvedValueOnce(Response.json({ error: 'uts_session_stale' }, { status: 401 }));

  expect(await getKiloChatEventServiceToken()).toBe('event-token');
  await expect(getKiloChatToken()).rejects.toThrow('uts_session_stale');
  expect(await getKiloChatEventServiceToken()).toBe('event-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
});

it('does not replace a refused Event mint with a cached Chat credential', async () => {
  mockFetch
    .mockResolvedValueOnce(uts('chat-token'))
    .mockResolvedValueOnce(Response.json({ error: 'uts_session_stale' }, { status: 401 }));

  expect(await getKiloChatToken()).toBe('chat-token');
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('uts_session_stale');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('keeps accepting the legacy untagged Chat response until installed clients drain', async () => {
  mockFetch.mockResolvedValueOnce(tokenResponse('chat-token', 60 * 60 * 1000));
  await expect(getKiloChatToken()).resolves.toBe('chat-token');
});

it('rejects an untagged Event response', async () => {
  mockFetch.mockResolvedValueOnce(tokenResponse('event-token', 60 * 60 * 1000));
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('Unexpected token issuer');
});

it.each([
  ['60', 60_000],
  ['1', 5_000],
  [null, 5_000],
] as const)('backs off the Event mint with Retry-After %s', async (header, delayMs) => {
  mockFetch
    .mockResolvedValueOnce(
      new Response(null, { status: 503, headers: header === null ? {} : { 'Retry-After': header } })
    )
    .mockResolvedValueOnce(uts('chat-token'))
    .mockResolvedValueOnce(uts('event-token'));

  await expect(getKiloChatEventServiceToken()).rejects.toThrow('503');
  expect(await getKiloChatToken()).toBe('chat-token');
  jest.setSystemTime(NOW + delayMs - 1);
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('cooldown');
  jest.setSystemTime(NOW + delayMs);
  expect(await getKiloChatEventServiceToken()).toBe('event-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT, EVENT]);
});

it.each([
  [CHAT, recoverKiloChatToken, getKiloChatToken, getKiloChatEventServiceToken],
  [EVENT, recoverKiloChatEventServiceToken, getKiloChatEventServiceToken, getKiloChatToken],
] as const)(
  'invalidating %s preserves the other service credential',
  async (path, invalidate, get, other) => {
    mockFetch
      .mockResolvedValueOnce(uts('old-token'))
      .mockResolvedValueOnce(uts('other-token'))
      .mockResolvedValueOnce(uts('new-token'));

    expect(await get()).toBe('old-token');
    expect(await other()).toBe('other-token');
    expect(invalidate()).toBe('retry');
    expect(await other()).toBe('other-token');
    expect(await get()).toBe('new-token');
    expect(mockFetch).toHaveBeenLastCalledWith(path, { method: 'POST' });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  }
);

const stale = () => Response.json({ error: 'uts_session_stale' }, { status: 401 });
const denied = () => Response.json({ error: 'denied' }, { status: 403 });

it('latches a 403 Chat refusal instead of refetching on every call', async () => {
  mockFetch.mockImplementation(() => Promise.resolve(denied()));

  await expect(getKiloChatToken()).rejects.toThrow('403');
  jest.setSystemTime(NOW + 60 * 60 * 1000);
  await expect(getKiloChatToken()).rejects.toThrow('403');
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it('latches a 403 Event refusal as a WebSocket auth failure', async () => {
  mockFetch.mockImplementation(() => Promise.resolve(denied()));

  await expect(getKiloChatEventServiceToken()).rejects.toThrow(WebSocketAuthError);
  jest.setSystemTime(NOW + 60 * 60 * 1000);
  await expect(getKiloChatEventServiceToken()).rejects.toThrow(WebSocketAuthError);
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it.each([
  [CHAT, getKiloChatToken, recoverKiloChatToken],
  [EVENT, getKiloChatEventServiceToken, recoverKiloChatEventServiceToken],
] as const)(
  'stops %s after the first auth refusal until the viewer changes',
  async (path, get, recover) => {
    for (const refusal of [
      stale(),
      Response.json({ error: 'uts_session_unscoped' }, { status: 401 }),
      new Response(null, { status: 401 }),
      denied(),
    ]) {
      clearKiloChatToken();
      mockFetch.mockReset().mockResolvedValueOnce(refusal).mockResolvedValueOnce(uts('fresh'));
      await expect(get()).rejects.toThrow(String(refusal.status));
      expect(recover()).toBe('stop');
      jest.setSystemTime(Date.now() + 60 * 60 * 1000);
      await expect(get()).rejects.toThrow(String(refusal.status));
      expect(mockFetch).toHaveBeenCalledTimes(1);
      clearKiloChatToken();
      expect(await get()).toBe('fresh');
      expect(mockFetch.mock.calls.map(call => call[0])).toEqual([path, path]);
    }
  }
);

it('recovers when another tab finishes writing the session authority', async () => {
  mockFetch
    .mockResolvedValueOnce(
      Response.json(
        { error: 'kilo_chat_token_unavailable' },
        { status: 503, headers: { 'Retry-After': '5' } }
      )
    )
    .mockResolvedValueOnce(uts('chat-token'));

  await expect(getKiloChatToken()).rejects.toThrow('503');
  jest.setSystemTime(NOW + 4_999);
  await expect(getKiloChatToken()).rejects.toThrow('cooldown');
  jest.setSystemTime(NOW + 5_000);
  expect(await getKiloChatToken()).toBe('chat-token');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('escalates the transient backoff, honoring Retry-After, until a mint succeeds', async () => {
  mockFetch
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockRejectedValueOnce(new TypeError('network down'))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '60' } }))
    .mockResolvedValueOnce(uts('chat-token'));

  await expect(getKiloChatToken()).rejects.toThrow('500');
  jest.setSystemTime(NOW + 4_999);
  await expect(getKiloChatToken()).rejects.toThrow('cooldown');
  jest.setSystemTime(NOW + 5_000);
  await expect(getKiloChatToken()).rejects.toThrow('network down');
  jest.setSystemTime(NOW + 14_999);
  await expect(getKiloChatToken()).rejects.toThrow('cooldown');
  jest.setSystemTime(NOW + 15_000);
  await expect(getKiloChatToken()).rejects.toThrow('429');
  jest.setSystemTime(NOW + 74_999);
  await expect(getKiloChatToken()).rejects.toThrow('cooldown');
  jest.setSystemTime(NOW + 75_000);
  expect(await getKiloChatToken()).toBe('chat-token');
  expect(mockFetch).toHaveBeenCalledTimes(4);
});

it('stops an Event Service client without re-minting when the session is refused', async () => {
  mockFetch.mockImplementation(() => Promise.resolve(stale()));
  const client = new EventServiceClient({
    url: 'https://events.invalid',
    getToken: getKiloChatEventServiceToken,
    onUnauthorized: recoverKiloChatEventServiceToken,
  });

  await client.connect();
  await jest.advanceTimersByTimeAsync(60 * 60 * 1000);

  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT]);
  client.disconnect();
});

it('still replaces a cached Event credential rejected by the ticket service once', async () => {
  mockFetch
    .mockResolvedValueOnce(uts('old'))
    .mockResolvedValueOnce(denied())
    .mockResolvedValueOnce(uts('new'))
    .mockResolvedValueOnce(denied());
  const client = new EventServiceClient({
    url: 'https://events.invalid',
    getToken: getKiloChatEventServiceToken,
    onUnauthorized: recoverKiloChatEventServiceToken,
  });

  await client.connect();
  await jest.advanceTimersByTimeAsync(60 * 60 * 1000);

  const ticket = 'https://events.invalid/connect-ticket';
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, ticket, EVENT, ticket]);
  expect(mockFetch.mock.calls[3][1].headers.authorization).toBe('Bearer new');
  client.disconnect();
});

it('returns a fresh Event credential to callers waiting on an invalidated mint', async () => {
  const oldEvent = deferred();
  const freshEvent = deferred();
  mockFetch.mockReturnValueOnce(oldEvent.promise).mockReturnValueOnce(freshEvent.promise);

  const stale = getKiloChatEventServiceToken();
  recoverKiloChatEventServiceToken();
  const fresh = getKiloChatEventServiceToken();

  oldEvent.resolve(uts('event-old'));
  freshEvent.resolve(uts('event-new'));
  expect(await Promise.all([stale, fresh])).toEqual(['event-new', 'event-new']);
  expect(await getKiloChatEventServiceToken()).toBe('event-new');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});
