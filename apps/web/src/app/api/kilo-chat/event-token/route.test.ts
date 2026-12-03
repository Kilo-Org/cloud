import { POST } from './route';

const mockAuth = jest.fn();
const mockMint = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock('@/lib/kilo-chat/token', () => ({
  createKiloChatEventServiceTokenResponse: (...args: unknown[]) => mockMint(...args),
}));

const user = { id: 'synthetic-user' };
const response = {
  token: 'legacy-event-token',
  expiresAt: '2026-12-01T12:00:00.000Z',
  userId: 'synthetic-user',
  issuer: 'legacy',
  chatIssuer: 'uts',
};

beforeEach(() => {
  jest.resetAllMocks();
  mockAuth.mockResolvedValue({ user, authFailedResponse: null });
});

it('serves the Event legacy mint whatever the Chat issuer switch selects', async () => {
  mockMint.mockResolvedValue(response);
  const result = await POST();
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(response);
  expect(mockMint).toHaveBeenCalledWith(user);
});

it('keeps the unauthenticated answer', async () => {
  mockAuth.mockResolvedValue({ user: null, authFailedResponse: null });
  const result = await POST();
  expect(result.status).toBe(401);
  expect(mockMint).not.toHaveBeenCalled();
});
