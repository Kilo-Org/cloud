import { POST } from './route';

const mockAuth = jest.fn();
const mockMint = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock('@/lib/kilo-chat/token', () => ({
  issueKiloChatEventServiceToken: (...args: unknown[]) => mockMint(...args),
}));

const request = new Request('https://app.example.test/api/kilo-chat/event-token', {
  method: 'POST',
});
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
  mockMint.mockResolvedValue({ kind: 'issued', response });
  const result = await POST(request);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(response);
});

it('rejects even an empty Authorization header before browser auth', async () => {
  const result = await POST(new Request(request, { headers: { authorization: '' } }));
  expect(result.status).toBe(403);
  expect(await result.json()).toEqual({ error: 'bearer_not_supported' });
  expect(mockAuth).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
});

it('keeps the unauthenticated answer', async () => {
  mockAuth.mockResolvedValue({ user: null, authFailedResponse: null });
  const result = await POST(request);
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
  const result = await POST(request);
  expect(result.status).toBe(503);
  expect(result.headers.get('retry-after')).toBe('7');
  expect(await result.json()).toEqual({ error: 'event_service_token_unavailable' });
});
