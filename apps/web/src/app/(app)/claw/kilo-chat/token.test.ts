import {
  clearKiloChatToken,
  getKiloChatEventServiceToken,
  getKiloChatToken,
  kiloChatRefreshAt,
  setKiloChatIssuerHint,
} from './token';

const NOW = 1_700_000_000_000;
const CHAT = '/api/kilo-chat/token';
const EVENT = '/api/kilo-chat/event-token';
const mockFetch = jest.fn();

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
  clearKiloChatToken();
  setKiloChatIssuerHint(null);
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
  route({
    [CHAT]: () => tokenResponse('uts-token-1', 10 * 60 * 1000, { issuer: 'uts' }) as Response,
  });
  mockFetch
    .mockReturnValueOnce(
      Promise.resolve(tokenResponse('uts-token-1', 10 * 60 * 1000, { issuer: 'uts' }))
    )
    .mockReturnValueOnce(
      Promise.resolve(tokenResponse('uts-token-2', 10 * 60 * 1000, { issuer: 'uts' }))
    );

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
  setKiloChatIssuerHint('legacy');
  const chat = deferred();
  mockFetch.mockReturnValue(chat.promise);

  const both = Promise.all([getKiloChatToken(), getKiloChatEventServiceToken()]);
  chat.resolve(legacy('legacy-token', 'legacy'));
  expect(await both).toEqual(['legacy-token', 'legacy-token']);
  expect(mockFetch).toHaveBeenCalledTimes(1);

  clearKiloChatToken();
  mockFetch.mockClear();
  const event = deferred();
  mockFetch.mockReturnValue(event.promise);
  const bothReverse = Promise.all([getKiloChatEventServiceToken(), getKiloChatToken()]);
  event.resolve(legacy('legacy-token', 'legacy'));
  expect(await bothReverse).toEqual(['legacy-token', 'legacy-token']);
  expect(mockFetch).toHaveBeenCalledTimes(1);
});

it('a failed Chat mint never turns into Event legacy or a Chat fallback', async () => {
  route({
    [CHAT]: () => Response.json({ error: 'kilo_chat_token_unavailable' }, { status: 503 }),
    [EVENT]: () =>
      tokenResponse('legacy-token', 60 * 60 * 1000, { issuer: 'legacy', chatIssuer: 'uts' }),
  });

  const chatPromise = getKiloChatToken();
  const eventPromise = getKiloChatEventServiceToken();
  event.resolve(legacy('legacy-token', 'uts'));
  expect(await eventPromise).toBe('legacy-token');
  chat.resolve(uts('uts-token'));
  expect(await chatPromise).toBe('uts-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('a stale legacy hint never shares a UTS Chat result with Event', async () => {
  setKiloChatIssuerHint('legacy');
  mockFetch
    .mockResolvedValueOnce(uts('uts-token'))
    .mockResolvedValueOnce(legacy('legacy-token', 'uts'));
  expect(await getKiloChatToken()).toBe('uts-token');
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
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
  setKiloChatIssuerHint('legacy');
  mockFetch.mockClear();
  const chat = deferred();
  mockFetch.mockImplementation((path: string) =>
    path === CHAT ? chat.promise : Promise.resolve(legacy('legacy-token', 'uts'))
  );
  const chatPromise = getKiloChatToken();
  const eventPromise = getKiloChatEventServiceToken();
  chat.reject(new Error('Failed to fetch kilo-chat token: 401'));
  await expect(chatPromise).rejects.toThrow('Failed to fetch kilo-chat token');
  expect(await eventPromise).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('fails closed on pins without the issuer hints', async () => {
  mockFetch.mockResolvedValueOnce(tokenResponse('untagged-chat', 10 * 60 * 1000));
  expect(await getKiloChatToken()).toBe('untagged-chat');

  mockFetch.mockResolvedValueOnce(tokenResponse('untagged-event', 60 * 60 * 1000));
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('was not a legacy token');
});
