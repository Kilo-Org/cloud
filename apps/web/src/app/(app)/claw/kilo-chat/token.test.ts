import {
  clearKiloChatToken,
  getKiloChatEventServiceToken,
  getKiloChatToken,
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

function tokenResponse(
  token: string,
  lifetimeMs: number,
  extra: { issuer?: string; chatIssuer?: string } = {}
) {
  return Response.json({
    token,
    expiresAt: new Date(NOW + lifetimeMs).toISOString(),
    userId: 'synthetic-user',
    ...extra,
  });
}

const legacy = (token: string, chatIssuer?: string) =>
  tokenResponse(token, 60 * 60 * 1000, {
    issuer: 'legacy',
    ...(chatIssuer === undefined ? {} : { chatIssuer }),
  });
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

it('while Chat is legacy, one mint serves both clients sequentially in either order', async () => {
  mockFetch.mockResolvedValue(legacy('legacy-token', 'legacy'));
  expect(await getKiloChatToken()).toBe('legacy-token');
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT]);

  clearKiloChatToken();
  mockFetch.mockClear();
  mockFetch.mockResolvedValue(legacy('legacy-token', 'legacy'));
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
  expect(await getKiloChatToken()).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT]);
});

it('coalesces a cold start into one mint in either order when Chat is legacy', async () => {
  const chat = deferred();
  mockFetch.mockReturnValue(chat.promise);

  const both = Promise.all([getKiloChatToken('legacy'), getKiloChatEventServiceToken('legacy')]);
  chat.resolve(legacy('legacy-token', 'legacy'));
  expect(await both).toEqual(['legacy-token', 'legacy-token']);
  expect(mockFetch).toHaveBeenCalledTimes(1);

  clearKiloChatToken();
  mockFetch.mockClear();
  const event = deferred();
  mockFetch.mockReturnValue(event.promise);
  const bothReverse = Promise.all([
    getKiloChatEventServiceToken('legacy'),
    getKiloChatToken('legacy'),
  ]);
  event.resolve(legacy('legacy-token', 'legacy'));
  expect(await bothReverse).toEqual(['legacy-token', 'legacy-token']);
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it('with Chat opted in, Event never waits for the UTS mint and mints legacy independently', async () => {
  const chat = deferred();
  const event = deferred();
  mockFetch.mockImplementation((path: string) => (path === CHAT ? chat.promise : event.promise));

  const chatPromise = getKiloChatToken('uts');
  const eventPromise = getKiloChatEventServiceToken('uts');
  event.resolve(legacy('legacy-token', 'uts'));
  expect(await eventPromise).toBe('legacy-token');
  chat.resolve(uts('uts-token'));
  expect(await chatPromise).toBe('uts-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('drops the previous mode caches when the server hint changes', async () => {
  // Minted while the server said legacy: both clients shared one legacy token.
  mockFetch.mockResolvedValue(legacy('legacy-token', 'legacy'));
  expect(await getKiloChatToken('legacy')).toBe('legacy-token');
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-token');
  expect(mockFetch).toHaveBeenCalledTimes(1);

  // The server now says UTS: neither stale legacy token may satisfy either client.
  mockFetch.mockReset();
  mockFetch
    .mockResolvedValueOnce(uts('uts-token'))
    .mockResolvedValueOnce(legacy('legacy-token-2', 'uts'));
  expect(await getKiloChatToken('uts')).toBe('uts-token');
  expect(await getKiloChatEventServiceToken('uts')).toBe('legacy-token-2');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('a stale legacy hint never shares a UTS Chat result with Event', async () => {
  mockFetch
    .mockResolvedValueOnce(uts('uts-token'))
    .mockResolvedValueOnce(legacy('legacy-token', 'uts'));
  expect(await getKiloChatToken('legacy')).toBe('uts-token');
  expect(await getKiloChatEventServiceToken('uts')).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('a Chat refusal before or during Event never blocks or becomes Event legacy', async () => {
  // Before: Chat is already failing; Event still gets its own legacy mint.
  mockFetch.mockRejectedValueOnce(new Error('Failed to fetch kilo-chat token: 503'));
  mockFetch.mockResolvedValueOnce(legacy('legacy-token', 'uts'));
  await expect(getKiloChatToken()).rejects.toThrow('Failed to fetch kilo-chat token');
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');

  // During: a cold start with a legacy hint; the Chat mint rejects and Event falls through.
  clearKiloChatToken();
  mockFetch.mockClear();
  const chat = deferred();
  mockFetch.mockImplementation((path: string) =>
    path === CHAT ? chat.promise : Promise.resolve(legacy('legacy-token', 'uts'))
  );
  const chatPromise = getKiloChatToken('legacy');
  const eventPromise = getKiloChatEventServiceToken('legacy');
  chat.reject(new Error('Failed to fetch kilo-chat token: 401'));
  await expect(chatPromise).rejects.toThrow('Failed to fetch kilo-chat token');
  expect(await eventPromise).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('a stale off-mode mint cannot publish or satisfy Chat after the mode changes', async () => {
  const oldChat = deferred();
  mockFetch.mockReturnValueOnce(oldChat.promise);
  const stale = getKiloChatToken('legacy');

  mockFetch.mockReturnValueOnce(Promise.resolve(uts('uts-token')));
  expect(await getKiloChatToken('uts')).toBe('uts-token');

  oldChat.resolve(legacy('legacy-old', 'legacy'));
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

  oldChat.resolve(legacy('legacy-old', 'legacy'));
  newChat.resolve(uts('uts-token'));
  expect(await fresh).toBe('uts-token');
  expect(await stale).toBe('uts-token');

  // A later caller still sees the cached new-mode token; no third mint.
  expect(await getKiloChatToken('uts')).toBe('uts-token');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('a resumed share restarts when the mode changes while it waited', async () => {
  const event = deferred();
  mockFetch
    .mockReturnValueOnce(event.promise)
    .mockReturnValueOnce(Promise.resolve(uts('uts-token')))
    .mockReturnValueOnce(Promise.resolve(legacy('legacy-new', 'legacy')));
  const cold = getKiloChatEventServiceToken('legacy');
  const chat = getKiloChatToken('uts');

  event.resolve(legacy('legacy-old', 'legacy'));
  expect(await chat).toBe('uts-token');
  expect(await cold).toBe('legacy-new');
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it('fails closed on pins without the issuer hints', async () => {
  mockFetch.mockResolvedValueOnce(tokenResponse('untagged-chat', 10 * 60 * 1000));
  expect(await getKiloChatToken()).toBe('untagged-chat');

  mockFetch.mockResolvedValueOnce(tokenResponse('untagged-event', 60 * 60 * 1000));
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('was not a legacy token');
});
