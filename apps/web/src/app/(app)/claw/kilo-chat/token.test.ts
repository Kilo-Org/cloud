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

/** The off Chat mint: main's unchanged `token`, `expiresAt`, `userId` with no `issuer`. */
const chatLegacy = (token: string) => tokenResponse(token, 60 * 60 * 1000);
/** The new Event mint: the legacy JWT plus both issuer facts. */
const eventLegacy = (token: string, chatIssuer?: string) =>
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

it('while Chat is legacy, Chat-first then Event costs one Chat mint', async () => {
  mockFetch.mockResolvedValue(chatLegacy('legacy-token'));
  expect(await getKiloChatToken('legacy')).toBe('legacy-token');
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT]);
});

it('while Chat is legacy, Event-first then Chat still costs Chat its own REST mint', async () => {
  mockFetch
    .mockResolvedValueOnce(eventLegacy('legacy-token', 'legacy'))
    .mockResolvedValueOnce(chatLegacy('chat-token'));
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-token');
  expect(await getKiloChatToken('legacy')).toBe('chat-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
});

it('a held Chat mint never gates Event: two concurrent cold mints when Chat is legacy', async () => {
  const chat = deferred();
  mockFetch.mockImplementation((path: string) =>
    path === CHAT ? chat.promise : Promise.resolve(eventLegacy('event-token', 'legacy'))
  );

  const chatPromise = getKiloChatToken('legacy');
  const eventPromise = getKiloChatEventServiceToken('legacy');
  // Event finishes from its own endpoint while the Chat flight is still held.
  expect(await eventPromise).toBe('event-token');
  chat.resolve(chatLegacy('chat-token'));
  expect(await chatPromise).toBe('chat-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('a held opted-in Chat behind a stale legacy hint does not block a cold Event mint', async () => {
  const chat = deferred();
  mockFetch.mockImplementation((path: string) =>
    path === CHAT ? chat.promise : Promise.resolve(eventLegacy('event-token', 'uts'))
  );

  // The SSR hint is stale: it still says legacy while the deployment is opted into UTS Chat.
  const chatPromise = getKiloChatToken('legacy');
  const eventPromise = getKiloChatEventServiceToken('legacy');
  expect(await eventPromise).toBe('event-token');
  chat.resolve(uts('uts-token'));
  expect(await chatPromise).toBe('uts-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('an Event-first cold start does not hold Chat back: two independent mints when Chat is legacy', async () => {
  const event = deferred();
  mockFetch.mockImplementation((path: string) =>
    path === CHAT ? Promise.resolve(chatLegacy('chat-token')) : event.promise
  );
  const eventPromise = getKiloChatEventServiceToken('legacy');
  const chatPromise = getKiloChatToken('legacy');
  event.resolve(eventLegacy('event-token', 'legacy'));
  expect(await chatPromise).toBe('chat-token');
  expect(await eventPromise).toBe('event-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
});

it('a stale legacy hint with a warmed Event token still makes Chat ask REST and propagate', async () => {
  mockFetch.mockResolvedValueOnce(eventLegacy('legacy-event', 'legacy'));
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-event');

  // The deployment flipped to UTS while the SSR hint still says legacy. Chat must not reuse the
  // warmed Event credential; it asks its own REST mint and surfaces the refusal.
  mockFetch.mockRejectedValueOnce(
    new Error('Failed to fetch kilo-chat token: 401 {"error":"uts_session_stale"}')
  );
  await expect(getKiloChatToken('legacy')).rejects.toThrow('uts_session_stale');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
});

it('with Chat opted in, Event never waits for the UTS mint and mints legacy independently', async () => {
  const chat = deferred();
  const event = deferred();
  mockFetch.mockImplementation((path: string) => (path === CHAT ? chat.promise : event.promise));

  const chatPromise = getKiloChatToken('uts');
  const eventPromise = getKiloChatEventServiceToken('uts');
  event.resolve(eventLegacy('legacy-token', 'uts'));
  expect(await eventPromise).toBe('legacy-token');
  chat.resolve(uts('uts-token'));
  expect(await chatPromise).toBe('uts-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('drops the previous mode caches when the server hint changes', async () => {
  // Minted while the server said legacy: both clients shared one legacy token.
  mockFetch.mockResolvedValue(chatLegacy('legacy-token'));
  expect(await getKiloChatToken('legacy')).toBe('legacy-token');
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-token');
  expect(mockFetch).toHaveBeenCalledTimes(1);

  // The server now says UTS: neither stale legacy token may satisfy either client.
  mockFetch.mockReset();
  mockFetch
    .mockResolvedValueOnce(uts('uts-token'))
    .mockResolvedValueOnce(eventLegacy('legacy-token-2', 'uts'));
  expect(await getKiloChatToken('uts')).toBe('uts-token');
  expect(await getKiloChatEventServiceToken('uts')).toBe('legacy-token-2');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('a stale legacy hint never shares a UTS Chat result with Event', async () => {
  mockFetch
    .mockResolvedValueOnce(uts('uts-token'))
    .mockResolvedValueOnce(eventLegacy('legacy-token', 'uts'));
  expect(await getKiloChatToken('legacy')).toBe('uts-token');
  expect(await getKiloChatEventServiceToken('uts')).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});

it('a Chat refusal before or during Event never blocks or becomes Event legacy', async () => {
  // Before: Chat is already failing; Event still gets its own legacy mint.
  mockFetch.mockRejectedValueOnce(new Error('Failed to fetch kilo-chat token: 503'));
  mockFetch.mockResolvedValueOnce(eventLegacy('legacy-token', 'uts'));
  await expect(getKiloChatToken()).rejects.toThrow('Failed to fetch kilo-chat token');
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');

  // During: a cold start with a legacy hint; Event asks its own endpoint and never waits for the
  // Chat mint that is about to reject.
  clearKiloChatToken();
  mockFetch.mockClear();
  const chat = deferred();
  mockFetch.mockImplementation((path: string) =>
    path === CHAT ? chat.promise : Promise.resolve(eventLegacy('legacy-token', 'uts'))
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

it('a resumed share restarts when the mode changes while it waited', async () => {
  const event = deferred();
  mockFetch
    .mockReturnValueOnce(event.promise)
    .mockReturnValueOnce(Promise.resolve(uts('uts-token')))
    .mockReturnValueOnce(Promise.resolve(eventLegacy('legacy-new', 'legacy')));
  const cold = getKiloChatEventServiceToken('legacy');
  const chat = getKiloChatToken('uts');

  event.resolve(eventLegacy('legacy-old', 'legacy'));
  expect(await chat).toBe('uts-token');
  expect(await cold).toBe('legacy-new');
  expect(mockFetch).toHaveBeenCalledTimes(3);
});

it('fails closed on pins without the issuer hints', async () => {
  mockFetch.mockResolvedValueOnce(tokenResponse('untagged-chat', 10 * 60 * 1000));
  expect(await getKiloChatToken()).toBe('untagged-chat');

  clearKiloChatToken();
  mockFetch.mockClear();
  mockFetch.mockResolvedValueOnce(tokenResponse('untagged-event', 60 * 60 * 1000));
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('was not a legacy token');
});

it('under a UTS hint never turns a cached Event token into the Chat token', async () => {
  // Even an Event result that labels Chat legacy is not a Chat credential: the server hint
  // says UTS, so Chat asks its own REST mint and propagates the refusal.
  mockFetch.mockResolvedValueOnce(eventLegacy('legacy-event', 'legacy'));
  expect(await getKiloChatEventServiceToken('uts')).toBe('legacy-event');

  mockFetch.mockRejectedValueOnce(
    new Error('Failed to fetch kilo-chat token: 401 {"error":"uts_session_stale"}')
  );
  await expect(getKiloChatToken('uts')).rejects.toThrow('uts_session_stale');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
  expect(await getKiloChatEventServiceToken('uts')).toBe('legacy-event');
});

it('under a UTS hint asks its own mint even when the Event result labels Chat legacy', async () => {
  mockFetch
    .mockResolvedValueOnce(eventLegacy('legacy-event', 'legacy'))
    .mockResolvedValueOnce(uts('uts-token'));
  expect(await getKiloChatEventServiceToken('uts')).toBe('legacy-event');
  expect(await getKiloChatToken('uts')).toBe('uts-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
});

it('a rejected Chat token is invalidated without dropping the Event token', async () => {
  mockFetch.mockResolvedValue(chatLegacy('legacy-token'));
  expect(await getKiloChatToken('legacy')).toBe('legacy-token');
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-token');

  invalidateKiloChatToken();
  mockFetch.mockClear();
  mockFetch.mockResolvedValueOnce(chatLegacy('legacy-token-2'));
  // Event keeps the token it already holds: no fetch while it is still fresh.
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-token');
  expect(await getKiloChatToken('legacy')).toBe('legacy-token-2');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT]);
});

it('a rejected Event token is invalidated without dropping the Chat token', async () => {
  mockFetch.mockImplementation((path: string) =>
    Promise.resolve(
      path === EVENT ? eventLegacy('legacy-token', 'legacy') : chatLegacy('chat-token')
    )
  );
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-token');
  expect(await getKiloChatToken('legacy')).toBe('chat-token');

  invalidateKiloChatEventServiceToken();
  mockFetch.mockClear();
  mockFetch.mockResolvedValueOnce(eventLegacy('legacy-token-2', 'legacy'));
  expect(await getKiloChatToken('legacy')).toBe('chat-token');
  expect(await getKiloChatEventServiceToken('legacy')).toBe('legacy-token-2');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT]);
});

it('a Chat flight started before an invalidation cannot republish into the fresh cache', async () => {
  const staleChat = deferred();
  mockFetch.mockReturnValueOnce(staleChat.promise);
  const stale = getKiloChatToken('legacy');

  invalidateKiloChatToken();
  mockFetch.mockResolvedValueOnce(chatLegacy('chat-new'));
  expect(await getKiloChatToken('legacy')).toBe('chat-new');

  staleChat.resolve(chatLegacy('chat-old'));
  expect(await stale).toBe('chat-old');
  // The invalidated flight's result never reaches the cache or a later caller.
  expect(await getKiloChatToken('legacy')).toBe('chat-new');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('an Event flight started before an invalidation cannot republish into the fresh cache', async () => {
  const staleEvent = deferred();
  mockFetch.mockReturnValueOnce(staleEvent.promise);
  const stale = getKiloChatEventServiceToken('legacy');

  invalidateKiloChatEventServiceToken();
  mockFetch.mockResolvedValueOnce(eventLegacy('event-new', 'legacy'));
  expect(await getKiloChatEventServiceToken('legacy')).toBe('event-new');

  staleEvent.resolve(eventLegacy('event-old', 'legacy'));
  expect(await stale).toBe('event-old');
  expect(await getKiloChatEventServiceToken('legacy')).toBe('event-new');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it('an older Event flight outranks a later legacy Chat mint and cannot survive invalidation', async () => {
  const oldEvent = deferred();
  mockFetch.mockImplementation((path: string) =>
    path === CHAT ? Promise.resolve(chatLegacy('chat-legacy')) : oldEvent.promise
  );

  const first = getKiloChatEventServiceToken('legacy');
  // A legacy Chat mint completes after the Event flight started.
  expect(await getKiloChatToken('legacy')).toBe('chat-legacy');

  // A second Event caller joins its own in-flight mint; it does not publish the newer Chat
  // credential around it.
  const second = getKiloChatEventServiceToken('legacy');

  // Event rejects the credential it settles on and invalidates that flight: the cross-cache
  // token was accepted under the previous Event fence, so the fresh Event mint is used instead.
  invalidateKiloChatEventServiceToken();
  mockFetch.mockImplementationOnce(() => Promise.resolve(eventLegacy('event-new', 'legacy')));
  expect(await getKiloChatEventServiceToken('legacy')).toBe('event-new');

  oldEvent.resolve(eventLegacy('event-old', 'legacy'));
  expect(await first).toBe('event-old');
  expect(await second).toBe('event-old');
  // The invalidated flight never replaces the newer current Event credential.
  expect(await getKiloChatEventServiceToken('legacy')).toBe('event-new');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT, EVENT]);
});

it('a held Chat flight interrupted by Chat invalidation does not block or seed Event', async () => {
  const sharedChat = deferred();
  mockFetch.mockImplementationOnce(() => sharedChat.promise);
  const chat = getKiloChatToken('legacy');

  mockFetch.mockResolvedValueOnce(eventLegacy('event-new', 'legacy'));
  expect(await getKiloChatEventServiceToken('legacy')).toBe('event-new');

  // Chat is invalidated while its mint is held; Event already has its own credential.
  invalidateKiloChatToken();
  sharedChat.resolve(chatLegacy('chat-stale'));
  expect(await chat).toBe('chat-stale');
  expect(await getKiloChatEventServiceToken('legacy')).toBe('event-new');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);
});
