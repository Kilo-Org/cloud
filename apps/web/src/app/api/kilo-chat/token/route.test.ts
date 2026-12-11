import { POST } from './route';

const mockAuth = jest.fn();
const mockIssue = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock('@/lib/kilo-chat/token', () => ({
  issueKiloChatToken: (...args: unknown[]) => mockIssue(...args),
}));
jest.mock('next/headers', () => ({
  headers: async () => new Headers({ cookie: 'kilo-web-session=handle.none' }),
}));

const user = { id: 'synthetic-user' };
const response = {
  token: 'chat-token',
  expiresAt: '2026-12-01T12:00:00.000Z',
  userId: 'synthetic-user',
};

beforeEach(() => {
  jest.resetAllMocks();
  mockAuth.mockResolvedValue({ user, authFailedResponse: null });
});

it('returns the shared helper result and passes the captured session facts', async () => {
  mockIssue.mockResolvedValue({ kind: 'issued', response });
  const result = await POST();
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(response);
  expect(mockIssue).toHaveBeenCalledWith({
    user,
    browserSessionFamily: undefined,
    scopedUtsBrowserSession: undefined,
    webSessionId: undefined,
    webSessionPepper: undefined,
    cookieHeader: 'kilo-web-session=handle.none',
  });
});

it('maps a refusal to its status and Retry-After', async () => {
  mockIssue.mockResolvedValue({
    kind: 'refused',
    status: 503,
    error: 'kilo_chat_token_unavailable',
    retryAfterSeconds: 7,
  });
  const result = await POST();
  expect(result.status).toBe(503);
  expect(result.headers.get('retry-after')).toBe('7');
  expect(await result.json()).toEqual({ error: 'kilo_chat_token_unavailable' });
});

it('keeps the unauthenticated answer', async () => {
  mockAuth.mockResolvedValue({ user: null, authFailedResponse: null });
  const result = await POST();
  expect(result.status).toBe(401);
  expect(mockIssue).not.toHaveBeenCalled();
});
