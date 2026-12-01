import { clearKiloChatToken, getKiloChatToken, kiloChatRefreshAt } from './token';

const NOW = 1_700_000_000_000;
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

function tokenResponse(token: string, lifetimeMs: number) {
  return Response.json({
    token,
    expiresAt: new Date(NOW + lifetimeMs).toISOString(),
    userId: 'synthetic-user',
  });
}

it('keeps the legacy five-minute buffer on a one-hour token', () => {
  expect(kiloChatRefreshAt(0, 60 * 60 * 1000)).toBe(60 * 60 * 1000 - 5 * 60 * 1000);
});

it('bounds the early refresh to a fraction of a short-lived token', () => {
  expect(kiloChatRefreshAt(0, 10 * 60 * 1000)).toBe(10 * 60 * 1000 - 100 * 1000);
});

it('reuses a ten-minute UTS token instead of refetching it on every call', async () => {
  mockFetch
    .mockResolvedValueOnce(tokenResponse('uts-token-1', 10 * 60 * 1000))
    .mockResolvedValueOnce(tokenResponse('uts-token-2', 10 * 60 * 1000));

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
    .mockResolvedValueOnce(tokenResponse('legacy-token-1', 60 * 60 * 1000))
    .mockResolvedValueOnce(tokenResponse('legacy-token-2', 60 * 60 * 1000));

  expect(await getKiloChatToken()).toBe('legacy-token-1');

  jest.setSystemTime(NOW + 54 * 60 * 1000);
  expect(await getKiloChatToken()).toBe('legacy-token-1');

  jest.setSystemTime(NOW + 56 * 60 * 1000);
  expect(await getKiloChatToken()).toBe('legacy-token-2');
});
