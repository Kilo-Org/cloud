import { POST } from './route';

const mockAuth = jest.fn();
const mockMint = jest.fn();

jest.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: 'kilo-web-session=synthetic' }),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock('@/lib/kilo-chat/token', () => ({
  issueKiloChatEventServiceToken: (...args: unknown[]) => mockMint(...args),
}));

const user = { id: 'synthetic-user' };
const response = {
  token: 'synthetic-event-token',
  expiresAt: '2026-12-01T12:00:00.000Z',
  userId: 'synthetic-user',
  issuer: 'uts',
};

beforeEach(() => {
  jest.resetAllMocks();
  mockAuth.mockResolvedValue({ user, authFailedResponse: null });
});

it('serves the Event credential minted from the authenticated browser request', async () => {
  const deviceSessionId = crypto.randomUUID();
  mockAuth.mockResolvedValue({ user, deviceSessionId });
  mockMint.mockResolvedValue({ kind: 'issued', response });
  const result = await POST();
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(response);
  expect(mockMint).toHaveBeenCalledWith({
    user,
    deviceSessionId,
    cookieHeader: 'kilo-web-session=synthetic',
  });
});

it('keeps the unauthenticated answer', async () => {
  mockAuth.mockResolvedValue({ user: null, authFailedResponse: null });
  const result = await POST();
  expect(result.status).toBe(401);
  expect(mockMint).not.toHaveBeenCalled();
});

it('preserves the retry delay when the Event credential cannot be minted', async () => {
  mockMint.mockResolvedValue({
    kind: 'refused',
    status: 503,
    error: 'event_service_token_unavailable',
    retryAfterSeconds: 7,
  });
  const result = await POST();
  expect(result.status).toBe(503);
  expect(result.headers.get('retry-after')).toBe('7');
  expect(await result.json()).toEqual({ error: 'event_service_token_unavailable' });
});
