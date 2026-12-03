import {
  clearKiloChatToken,
  getKiloChatEventServiceToken,
  getKiloChatToken,
  invalidateKiloChatEventServiceToken,
  invalidateKiloChatToken,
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

/** The off Chat mint: main's unchanged `token`, `expiresAt`, `userId` with no `issuer`. */
const chatLegacy = (token: string) => tokenResponse(token, 60 * 60 * 1000);
const uts = (token: string) => tokenResponse(token, 10 * 60 * 1000, { issuer: 'uts' });

function deferred() {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  return { promise, resolve, reject };
}

it('keeps the legacy five-minute buffer on a one-hour token', () => {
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

it.each(['legacy', 'uts'] as const)(
  'does not use a warmed %s Chat token for Event',
  async issuer => {
    mockFetch
      .mockResolvedValueOnce(issuer === 'legacy' ? chatLegacy('chat-token') : uts('chat-token'))
      .mockResolvedValueOnce(uts('event-token'));

    expect(await getKiloChatToken(issuer)).toBe('chat-token');
    expect(await getKiloChatEventServiceToken()).toBe('event-token');
    expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
  }
);

it('coalesces Event callers without waiting for the Chat mint', async () => {
  const chat = deferred();
  const event = deferred();
  mockFetch.mockImplementation((path: string) => (path === CHAT ? chat.promise : event.promise));

  const chatRequest = getKiloChatToken('legacy');
  const first = getKiloChatEventServiceToken();
  const second = getKiloChatEventServiceToken();
  event.resolve(uts('event-token'));
  expect(await Promise.all([first, second])).toEqual(['event-token', 'event-token']);
  chat.resolve(chatLegacy('chat-token'));
  expect(await chatRequest).toBe('chat-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('does not replace a refused Chat mint with a cached Event credential', async () => {
  mockFetch
    .mockResolvedValueOnce(uts('event-token'))
    .mockResolvedValueOnce(Response.json({ error: 'uts_session_stale' }, { status: 401 }));

  expect(await getKiloChatEventServiceToken()).toBe('event-token');
  await expect(getKiloChatToken('uts')).rejects.toThrow('uts_session_stale');
  expect(await getKiloChatEventServiceToken()).toBe('event-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
});

it('a stale off-mode mint cannot publish or satisfy Chat after the mode changes', async () => {
  const oldChat = deferred();
  mockFetch.mockReturnValueOnce(oldChat.promise);
  const stale = getKiloChatToken('legacy');

  mockFetch.mockReturnValueOnce(Promise.resolve(uts('uts-token')));
  expect(await getKiloChatToken('uts')).toBe('uts-token');

  oldChat.resolve(chatLegacy('legacy-old'));
  expect(await stale).toBe('uts-token');
  expect(await getKiloChatToken('uts')).toBe('uts-token');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('an old flight settling cannot clear the newer flight', async () => {
  const oldChat = deferred();
  const newChat = deferred();
  mockFetch.mockReturnValueOnce(oldChat.promise).mockReturnValueOnce(newChat.promise);
  const stale = getKiloChatToken('legacy');
  const fresh = getKiloChatToken('uts');

  oldChat.resolve(chatLegacy('legacy-old'));
  newChat.resolve(uts('uts-token'));
  expect(await fresh).toBe('uts-token');
  expect(await stale).toBe('uts-token');

  // A later caller still sees the cached new-mode token; no third mint.
  expect(await getKiloChatToken('uts')).toBe('uts-token');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('a Chat issuer hint change does not restart an Event mint', async () => {
  const event = deferred();
  mockFetch
    .mockReturnValueOnce(event.promise)
    .mockResolvedValueOnce(chatLegacy('legacy-chat'))
    .mockResolvedValueOnce(uts('uts-chat'));

  const eventRequest = getKiloChatEventServiceToken();
  expect(await getKiloChatToken('legacy')).toBe('legacy-chat');
  expect(await getKiloChatToken('uts')).toBe('uts-chat');
  event.resolve(uts('event-token'));
  expect(await eventRequest).toBe('event-token');
  expect(await getKiloChatEventServiceToken()).toBe('event-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT, CHAT]);
});

it('rejects an untagged Event response', async () => {
  mockFetch.mockResolvedValueOnce(tokenResponse('event-token', 60 * 60 * 1000));
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('Unexpected token issuer');
});

it('uses a legacy credential only when the Event server issues it', async () => {
  mockFetch.mockResolvedValueOnce(
    tokenResponse('legacy-event-token', 60 * 60 * 1000, { issuer: 'legacy' })
  );
  expect(await getKiloChatEventServiceToken()).toBe('legacy-event-token');
  expect(mockFetch).toHaveBeenCalledWith(EVENT, { method: 'POST' });
});

it('does not replace a refused Event mint with a cached legacy Chat credential', async () => {
  mockFetch
    .mockResolvedValueOnce(chatLegacy('legacy-chat-token'))
    .mockResolvedValueOnce(Response.json({ error: 'uts_session_stale' }, { status: 401 }));

  expect(await getKiloChatToken()).toBe('legacy-chat-token');
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('uts_session_stale');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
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
    .mockResolvedValueOnce(chatLegacy('chat-token'))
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
  [CHAT, invalidateKiloChatToken, getKiloChatToken, getKiloChatEventServiceToken],
  [EVENT, invalidateKiloChatEventServiceToken, getKiloChatEventServiceToken, getKiloChatToken],
] as const)(
  'invalidating %s preserves the other service credential',
  async (path, invalidate, get, other) => {
    mockFetch
      .mockResolvedValueOnce(uts('old-token'))
      .mockResolvedValueOnce(uts('other-token'))
      .mockResolvedValueOnce(uts('new-token'));

    expect(await get()).toBe('old-token');
    expect(await other()).toBe('other-token');
    invalidate();
    expect(await other()).toBe('other-token');
    expect(await get()).toBe('new-token');
    expect(mockFetch).toHaveBeenLastCalledWith(path, { method: 'POST' });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  }
);

it('returns a fresh Event credential to callers waiting on an invalidated mint', async () => {
  const oldEvent = deferred();
  const freshEvent = deferred();
  mockFetch.mockReturnValueOnce(oldEvent.promise).mockReturnValueOnce(freshEvent.promise);

  const stale = getKiloChatEventServiceToken();
  invalidateKiloChatEventServiceToken();
  const fresh = getKiloChatEventServiceToken();

  oldEvent.resolve(uts('event-old'));
  freshEvent.resolve(uts('event-new'));
  expect(await Promise.all([stale, fresh])).toEqual(['event-new', 'event-new']);
  expect(await getKiloChatEventServiceToken()).toBe('event-new');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});
