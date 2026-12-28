import { POST } from './route';

const mockAuth = jest.fn();
const mockIssue = jest.fn();

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock('@/lib/kilo-chat/token', () => ({
  issueKiloChatToken: (...args: unknown[]) => mockIssue(...args),
}));

const request = new Request('https://app.example.test/api/kilo-chat/token', { method: 'POST' });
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

afterEach(() => {
  jest.restoreAllMocks();
});

it('rejects Authorization before auth even beside a valid cookie and logs no credentials', async () => {
  const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const result = await POST(
    new Request(request, {
      headers: { authorization: 'Bearer sensitive-token', cookie: 'sensitive-session' },
    })
  );
  expect(result.status).toBe(403);
  expect(await result.json()).toEqual({ error: 'bearer_not_supported' });
  expect(mockAuth).not.toHaveBeenCalled();
  expect(mockIssue).not.toHaveBeenCalled();
  expect(log.mock.calls).toEqual([
    [
      JSON.stringify({
        event: 'kilo_chat.token_refused',
        service: 'chat',
        status: 403,
        reason: 'bearer_not_supported',
      }),
    ],
  ]);
});

it.each(['uts_session_stale', 'uts_session_unscoped'])(
  'reports %s without a retry hint or session identifiers',
  async error => {
    const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockIssue.mockResolvedValue({ kind: 'refused', status: 401, error, retryAfterSeconds: null });
    const result = await POST(request);
    expect(result.status).toBe(401);
    expect(result.headers.has('retry-after')).toBe(false);
    expect(await result.json()).toEqual({ error });
    const entry = { event: 'kilo_chat.token_refused', service: 'chat', status: 401, reason: error };
    expect(log.mock.calls).toEqual([[JSON.stringify(entry)]]);
  }
);

it('adds the default retry delay to a 503 from auth without changing its body', async () => {
  const failure = Response.json({ error: 'unavailable' }, { status: 503 });
  mockAuth.mockResolvedValue({ user: null, authFailedResponse: failure });
  const result = await POST(request);
  expect(result.status).toBe(503);
  expect(result.headers.get('retry-after')).toBe('5');
  expect(await result.json()).toEqual({ error: 'unavailable' });
  expect(mockIssue).not.toHaveBeenCalled();
});

it('keeps a retryable auth failure and never logs its body', async () => {
  const log = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const failure = new Response('private failure', { status: 503, headers: { 'Retry-After': '8' } });
  mockAuth.mockResolvedValue({ user: null, authFailedResponse: failure });
  const result = await POST(request);
  expect(result.status).toBe(503);
  expect(result.headers.get('retry-after')).toBe('8');
  expect(mockIssue).not.toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toContain('private failure');
});

it('returns the minted Kilo Chat credential', async () => {
  mockIssue.mockResolvedValue({ kind: 'issued', response });
  const result = await POST(request);
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect(await result.json()).toEqual(response);
});

it('maps a refusal to its status and Retry-After', async () => {
  mockIssue.mockResolvedValue({
    kind: 'refused',
    status: 503,
    error: 'kilo_chat_token_unavailable',
    retryAfterSeconds: 7,
  });
  const result = await POST(request);
  expect(result.status).toBe(503);
  expect(result.headers.get('retry-after')).toBe('7');
  expect(await result.json()).toEqual({ error: 'kilo_chat_token_unavailable' });
});

it('keeps the unauthenticated answer', async () => {
  mockAuth.mockResolvedValue({ user: null, authFailedResponse: null });
  const result = await POST(request);
  expect(result.status).toBe(401);
  expect(mockIssue).not.toHaveBeenCalled();
});
