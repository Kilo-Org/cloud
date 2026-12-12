import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import { queryScopedMessageResult } from './scoped-browser-read';

const mockMint = jest.fn();
const mockReadAuthority = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    issuer,
    environment: 'development',
    client: { mintAccountToken: mockMint, mintAccountTokenWithDeadline: mockMint },
  }),
  existingBrowserSessionSetup: () => ({
    issuer,
    environment: 'development',
    client: { mintAccountToken: mockMint, mintAccountTokenWithDeadline: mockMint },
  }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));

const issuer = 'http://localhost:8800';
const user = { id: 'fixture-message-result-user' } as User;
const sid = randomUUID();
const handle = 'D'.repeat(43);
const browserSession = {
  handle,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: sid,
  reservationLive: false,
  sso: null,
};
const scope = 'cloud-agent-next:message-result.read';
const input = {
  cloudAgentSessionId: `workspace_${randomUUID()}`,
  messageId: 'msg_123456789abc123456789ABCDE',
};
const ctx = {
  user,
  scopedUtsBrowserSession: true as const,
  utsBrowserSession: browserSession,
  webSessionId: sid,
  webSessionPepper: null,
  headersList: new Headers({ cookie: 'fixture-message-result-cookie' }),
};

function unavailable(): TRPCError {
  return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Message result is unavailable' });
}

async function tokenWith(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: 'cloud-agent-next',
    scope,
    env: 'development',
    client_id: 'kilo-web',
    sub: user.id,
    sid,
    iat: now,
    exp: now + 600,
    jti: randomUUID(),
    ...overrides,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
}

beforeEach(async () => {
  jest.resetAllMocks();
  mockReadAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: user.id },
    credential: `${handle}.none`,
  });
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith(), sessionDeadline: null },
  });
});

afterEach(() => jest.restoreAllMocks());

it('sends one scoped getMessageResult GET without a browser or internal credential', async () => {
  const answer = {
    cloudAgentSessionId: input.cloudAgentSessionId,
    messageId: input.messageId,
    status: 'completed',
    createdAt: 1,
  };
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const parsed = new URL(String(url));
    expect(parsed.origin).toBe('http://localhost:8794');
    expect(parsed.pathname).toBe('/trpc/getMessageResult');
    expect(JSON.parse(parsed.searchParams.get('input') ?? '')).toEqual(input);
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.has('authorization')).toBe(true);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('x-internal-api-key')).toBe(false);
    return Response.json({ result: { data: answer } });
  });
  await expect(queryScopedMessageResult(ctx, input, unavailable)).resolves.toEqual(answer);
  expect(mockMint.mock.calls).toEqual([[handle, { scope }, expect.any(AbortSignal)]]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('answers null only for the Worker\'s "Message not found", once, with no second credential', async () => {
  const notFound = (message: string) =>
    Response.json(
      { error: { message, code: -32004, data: { code: 'NOT_FOUND', httpStatus: 404 } } },
      { status: 404 }
    );
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(notFound('Message not found'))
    .mockResolvedValueOnce(notFound('Session not found'));
  await expect(queryScopedMessageResult(ctx, input, unavailable)).resolves.toBeNull();
  await expect(queryScopedMessageResult(ctx, input, unavailable)).rejects.toThrow(
    'Session not found'
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(mockMint).toHaveBeenCalledTimes(2);
});

it('preserves the Worker 503 and its safe message without retrying the web request', async () => {
  const message = 'Message result is temporarily unavailable';
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    Response.json(
      {
        error: { message, code: -32003, data: { code: 'SERVICE_UNAVAILABLE', httpStatus: 503 } },
      },
      { status: 503 }
    )
  );
  await expect(queryScopedMessageResult(ctx, input, unavailable)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message,
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(mockMint).toHaveBeenCalledTimes(1);
});

it.each([
  ['scope', { scope: 'cloud-agent-next:sessions.read' }],
  ['browser session', { sid: randomUUID() }],
  ['subject', { sub: 'some-other-user' }],
  ['organization', { org: '11111111-1111-4111-8111-111111111111' }],
])('rejects a returned bearer with a different %s before sending it', async (_kind, claims) => {
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith(claims), sessionDeadline: null },
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(queryScopedMessageResult(ctx, input, unavailable)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('does not mint for a stale binding or a caller also carrying Authorization', async () => {
  const headersList = new Headers(ctx.headersList);
  headersList.set('authorization', 'Bearer fixture');
  for (const invalid of [
    { ...ctx, headersList },
    { ...ctx, utsBrowserSession: { ...browserSession, generation: null } },
  ]) {
    await expect(queryScopedMessageResult(invalid, input, unavailable)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  }
  expect(mockMint).not.toHaveBeenCalled();
});
