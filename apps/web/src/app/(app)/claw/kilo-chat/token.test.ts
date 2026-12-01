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

function route(responses: Record<string, () => Response>) {
  mockFetch.mockImplementation((path: string) => {
    const responder = responses[path];
    if (responder === undefined) throw new Error(`unexpected fetch ${path}`);
    return Promise.resolve(responder());
  });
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

it('still refreshes a one-hour token five minutes before expiry', async () => {
  mockFetch
    .mockReturnValueOnce(
      Promise.resolve(tokenResponse('legacy-token-1', 60 * 60 * 1000, { issuer: 'legacy' }))
    )
    .mockReturnValueOnce(
      Promise.resolve(tokenResponse('legacy-token-2', 60 * 60 * 1000, { issuer: 'legacy' }))
    );

  expect(await getKiloChatToken()).toBe('legacy-token-1');

  jest.setSystemTime(NOW + 54 * 60 * 1000);
  expect(await getKiloChatToken()).toBe('legacy-token-1');

  jest.setSystemTime(NOW + 56 * 60 * 1000);
  expect(await getKiloChatToken()).toBe('legacy-token-2');
});

it('while Chat is legacy, one mint serves both Chat and Event in either order', async () => {
  mockFetch.mockResolvedValue(tokenResponse('legacy-token', 60 * 60 * 1000, { issuer: 'legacy' }));
  expect(await getKiloChatToken()).toBe('legacy-token');
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(mockFetch.mock.calls[0]?.[0]).toBe(CHAT);

  clearKiloChatToken();
  mockFetch.mockClear();
  mockFetch.mockResolvedValue(
    tokenResponse('legacy-token', 60 * 60 * 1000, { issuer: 'legacy', chatIssuer: 'legacy' })
  );
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
  expect(await getKiloChatToken()).toBe('legacy-token');
  expect(mockFetch).toHaveBeenCalledTimes(1);
  expect(mockFetch.mock.calls[0]?.[0]).toBe(EVENT);
});

it('with Chat opted in, Chat gets UTS and Event gets the legacy token on its own route', async () => {
  route({
    [CHAT]: () => tokenResponse('uts-token', 10 * 60 * 1000, { issuer: 'uts' }),
    [EVENT]: () =>
      tokenResponse('legacy-token', 60 * 60 * 1000, { issuer: 'legacy', chatIssuer: 'uts' }),
  });

  expect(await getKiloChatToken()).toBe('uts-token');
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([CHAT, EVENT]);

  // In the other order Event still refuses to share its legacy token with Chat.
  clearKiloChatToken();
  mockFetch.mockClear();
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
  expect(await getKiloChatToken()).toBe('uts-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
});

it('a failed Chat mint never turns into Event legacy or a Chat fallback', async () => {
  route({
    [CHAT]: () => Response.json({ error: 'kilo_chat_token_unavailable' }, { status: 503 }),
    [EVENT]: () =>
      tokenResponse('legacy-token', 60 * 60 * 1000, { issuer: 'legacy', chatIssuer: 'uts' }),
  });

  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
  await expect(getKiloChatToken()).rejects.toThrow('Failed to fetch kilo-chat token');
  expect(await getKiloChatEventServiceToken()).toBe('legacy-token');
  expect(mockFetch.mock.calls.map(call => call[0])).toEqual([EVENT, CHAT]);
});

it('fails closed on pins without the issuer hints', async () => {
  mockFetch.mockResolvedValueOnce(tokenResponse('untagged-chat', 10 * 60 * 1000));
  expect(await getKiloChatToken()).toBe('untagged-chat');

  // An untagged or non-legacy Event mint is never handed to Event.
  mockFetch.mockResolvedValueOnce(tokenResponse('untagged-event', 60 * 60 * 1000));
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('was not a legacy token');

  clearKiloChatToken();
  mockFetch.mockClear();
  mockFetch
    .mockResolvedValueOnce(tokenResponse('untagged-event', 60 * 60 * 1000))
    .mockResolvedValueOnce(tokenResponse('untagged-chat-2', 10 * 60 * 1000));
  await expect(getKiloChatEventServiceToken()).rejects.toThrow('was not a legacy token');
  expect(await getKiloChatToken()).toBe('untagged-chat-2');
  expect(mockFetch).toHaveBeenCalledTimes(2);
});
