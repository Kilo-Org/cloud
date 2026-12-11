import { SignJWT } from 'jose';
import { randomUUID } from 'node:crypto';
import { KILO_CHAT_USE_SCOPE, KILO_WEB_CLIENT_ID } from '@kilocode/uts-contracts';
import { KILO_CHAT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import type { User } from '@kilocode/db/schema';
import { issueKiloChatEventServiceToken, issueKiloChatToken, type KiloChatSession } from './token';

const mockMint = jest.fn();
const mockBrowserSessionSetup = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
  existingBrowserSessionSetup: (runtime?: unknown, fetchImpl?: unknown) =>
    mockBrowserSessionSetup(runtime, fetchImpl, 'existing'),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: jest.fn(),
}));

const { readBrowserAuthority } = jest.requireMock<{ readBrowserAuthority: jest.Mock }>(
  '@kilocode/web-shared/lib/uts-bff/web-browser-authority'
);

const ISSUER = 'http://localhost:8800';
const SUBJECT = 'synthetic-user';
const SID = randomUUID();
const HANDLE = 'A'.repeat(43);
const SIGNING_KEY = new Uint8Array(32);

const user = { id: SUBJECT } as User;
const session: KiloChatSession = {
  user,
  browserSessionFamily: 'uts',
  scopedUtsBrowserSession: true,
  webSessionId: SID,
  webSessionPepper: null,
  cookieHeader: `kilo-web-session=${HANDLE}.none`,
};

const setup = {
  environment: 'development',
  issuer: ISSUER,
  appOrigin: 'http://localhost:3000',
  cookies: { session: 'kilo-web-session', transaction: 'kilo-web-tx' },
  client: { mintAccountToken: mockMint },
};

async function chatToken(
  overrides: Partial<{ scope: string; aud: string; sid: string; sub: string }> = {}
) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: ISSUER,
    aud: KILO_CHAT_AUDIENCE,
    sub: SUBJECT,
    client_id: KILO_WEB_CLIENT_ID,
    sid: SID,
    scope: KILO_CHAT_USE_SCOPE,
    iat: now,
    exp: now + 600,
    env: 'development',
    jti: randomUUID(),
    ...overrides,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(SIGNING_KEY);
}

function currentAuthority(userId = SUBJECT) {
  return {
    kind: 'current' as const,
    credential: `${HANDLE}.none`,
    authority: { user_id: userId, family: 'uts', generation: randomUUID() },
  };
}

beforeEach(() => {
  jest.resetAllMocks();
  mockBrowserSessionSetup.mockReturnValue(setup);
  readBrowserAuthority.mockResolvedValue(currentAuthority());
});

it('mints exactly the Kilo Chat scope from the live browser session', async () => {
  const token = await chatToken();
  mockMint.mockResolvedValue({ kind: 'ok', value: token });

  const result = await issueKiloChatToken(session);
  expect(result.kind).toBe('issued');
  if (result.kind !== 'issued') return;
  expect(result.response.token).toBe(token);
  expect(result.response.userId).toBe(SUBJECT);
  expect(result.response.issuer).toBe('uts');
  // The token's own expiry, not a one-hour TTL.
  expect(Date.parse(result.response.expiresAt)).toBeLessThan(Date.now() + 11 * 60 * 1000);
  expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope: KILO_CHAT_USE_SCOPE });
  expect(mockBrowserSessionSetup).toHaveBeenCalledWith(undefined, undefined, 'existing');
});

it('refuses a token carrying another scope', async () => {
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: await chatToken({ scope: 'kilo-api:profile.read' }),
  });

  expect(await issueKiloChatToken(session)).toEqual({
    kind: 'refused',
    status: 503,
    error: 'kilo_chat_token_unavailable',
    retryAfterSeconds: null,
  });
});

it('refuses a token carrying another audience or session', async () => {
  for (const overrides of [{ aud: 'gateway' }, { sid: randomUUID() }, { sub: 'another-user' }]) {
    mockMint.mockResolvedValue({ kind: 'ok', value: await chatToken(overrides) });
    const result = await issueKiloChatToken(session);
    expect(result.kind).toBe('refused');
  }
});

it('refuses a bearer subject that carries no live UTS browser session', async () => {
  const result = await issueKiloChatToken({
    user,
    webSessionId: SID,
    webSessionPepper: null,
    cookieHeader: session.cookieHeader,
  });
  expect(result).toEqual({
    kind: 'refused',
    status: 401,
    error: 'uts_session_stale',
    retryAfterSeconds: null,
  });
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
});

it('refuses a standalone authenticated session with no browser-session facts', async () => {
  // A NextAuth session resolved from its own cookie alone: authenticated, but not the scoped
  // browser authority this mint requires. It is refused, and nothing is minted in its place.
  for (const standalone of [
    { user, cookieHeader: null },
    { user, cookieHeader: 'next-auth.session-token=legacy' },
    { user, webSessionId: SID, cookieHeader: null },
  ] satisfies KiloChatSession[]) {
    expect(await issueKiloChatToken(standalone)).toEqual({
      kind: 'refused',
      status: 401,
      error: 'uts_session_stale',
      retryAfterSeconds: null,
    });
  }
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
});

it('refuses when the cookie names another account or no current generation', async () => {
  readBrowserAuthority.mockResolvedValue(currentAuthority('another-user'));
  expect((await issueKiloChatToken(session)).kind).toBe('refused');

  readBrowserAuthority.mockResolvedValue({ kind: 'unbound' });
  expect(await issueKiloChatToken(session)).toMatchObject({ status: 401 });
  expect(mockMint).not.toHaveBeenCalled();
});

it('refuses when the browser authority cannot be read', async () => {
  readBrowserAuthority.mockResolvedValue({ kind: 'unavailable' });
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 503,
    error: 'kilo_chat_token_unavailable',
  });
  expect(mockMint).not.toHaveBeenCalled();
});

it('maps an ended session and a retryable mint as terminal refusals', async () => {
  mockMint.mockResolvedValueOnce({ kind: 'invalid_session' });
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 401,
    error: 'uts_session_stale',
  });

  mockMint.mockResolvedValueOnce({
    kind: 'retryable',
    reason: 'rate_limited',
    retryAfterSeconds: 7,
  });
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 503,
    error: 'kilo_chat_token_unavailable',
    retryAfterSeconds: 7,
  });
});

it('fails closed when the deployment has no browser-session setup', async () => {
  mockBrowserSessionSetup.mockReturnValue(null);
  expect(await issueKiloChatToken(session)).toMatchObject({
    status: 503,
    error: 'kilo_chat_token_unavailable',
  });
});

it('mints only the Event subscription scope', async () => {
  const scope = 'event-service:events.subscribe';
  const token = await chatToken({ aud: 'event-service', scope });
  mockMint.mockResolvedValue({ kind: 'ok', value: token });

  expect(await issueKiloChatEventServiceToken(session)).toMatchObject({
    kind: 'issued',
    response: { token, userId: SUBJECT, issuer: 'uts' },
  });
  expect(mockMint).toHaveBeenCalledWith(HANDLE, { scope });
});

it('refuses a Chat token returned by the Event mint', async () => {
  mockMint.mockResolvedValue({ kind: 'ok', value: await chatToken() });

  expect(await issueKiloChatEventServiceToken(session)).toMatchObject({
    kind: 'refused',
    status: 503,
    error: 'event_service_token_unavailable',
  });
});

it('refuses Event issuance without the live browser session', async () => {
  expect(await issueKiloChatEventServiceToken({ user, cookieHeader: null })).toMatchObject({
    kind: 'refused',
    status: 401,
    error: 'uts_session_stale',
  });
  expect(mockMint).not.toHaveBeenCalled();
});
